import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hasSessionSubagentOwner } from './deliver.js';
import { agentBusy, badRequest, ToolkitError } from './errors.js';
import { liveProjections, tryGet } from './session-registry.js';
import { windowsDesktopRuntime } from './restart-windows.js';
import { createCrashRecovery, nativeRecovery, publish, readPending, superseded } from './recovery.js';

const MAX_CHECKPOINT_BYTES = 8192;
const RETRY_DELAYS = [0, 250, 750, 1500, 3000, 5000, 10000, 20000, 30000];
const REQUEST_UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const validPid = pid => Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;

function selectionOf(agent) {
  const choice = agent?.model?.current?.();
  if (!choice?.provider || !choice.model) throw new ToolkitError('restart/model-unavailable', '无法核验当前会话的分组和模型。');
  return { provider: choice.provider, model: choice.model, reasoningEffort: choice.reasoningEffort ?? null };
}

function checkSelection(agent, expected) {
  const actual = selectionOf(agent);
  if (actual.provider !== expected.provider || actual.model !== expected.model || actual.reasoningEffort !== expected.reasoningEffort) {
    throw new ToolkitError('restart/selection-changed', '重启后会话的分组、模型或推理等级已改变，已暂停续接。');
  }
}

async function flush(sessions, session) {
  if (!(await sessions.flush(session))) throw new Error('宿主未确认会话已保存。');
}

function hasReceipt(session, requestId) {
  const matches = message => message?.source?.kind === 'user' && message.source.rpcId === requestId;
  return session.snapshotEvents().some(event =>
    (event.type === 'user/message' && matches(event.data)) ||
    (event.type === 'agent/inbox/spliced' && event.data.inserted.some(matches)));
}

export function createRestartControl(ctx, {
  runtime = windowsDesktopRuntime(), warn = console.warn, retryDelays = RETRY_DELAYS, installPollMs = 1000,
} = {}) {
  if (!runtime) return;
  const file = join(runtime.directory, 'pending.json');
  const sessions = tryGet(ctx, 'sessions');
  const agents = tryGet(ctx, 'agents');
  const preferenceFile = join(runtime.directory, 'restart-preferences.json');
  const crash = createCrashRecovery(ctx, runtime, {
    selectionOf, enabled: () => readPending(preferenceFile)?.recoverCrashes !== false, warn,
  });
  let crashRecovery;
  let preparing = false;
  let recovering;
  let admittingRequestId;
  let workChanged;
  const declined = new WeakSet();

  function preferences() {
    const saved = readPending(preferenceFile);
    return {
      available: true, preferRestart: saved?.preferRestart === true,
      recoverCrashes: saved?.recoverCrashes !== false, nativeRecovery: nativeRecovery(ctx),
    };
  }

  function setPreferences(value) {
    const { preferRestart, recoverCrashes } = value ?? {};
    if ((preferRestart === undefined && recoverCrashes === undefined) ||
        (preferRestart !== undefined && typeof preferRestart !== 'boolean')) {
      throw badRequest('请选择重启确认框的默认选项。');
    }
    if (recoverCrashes !== undefined && typeof recoverCrashes !== 'boolean') throw badRequest('请选择是否恢复崩溃时的会话。');
    const saved = preferences();
    mkdirSync(runtime.directory, { recursive: true, mode: 0o700 });
    publish(preferenceFile, {
      preferRestart: preferRestart ?? saved.preferRestart,
      recoverCrashes: recoverCrashes ?? saved.recoverCrashes,
    }, false);
    if (recoverCrashes === false) crash.dispose();
    return preferences();
  }

  const installResultFile = ticket => join(runtime.directory, 'install-' + ticket.requestId + '.json');

  function finish(ticket, failure) {
    if (readPending(file)?.requestId !== ticket.requestId) return;
    if (failure) {
      publish(join(runtime.directory, 'last-failure.json'), { ...ticket, error: failure.message }, false);
      warn(failure);
    }
    unlinkSync(file);
    if (ticket.version === 2 && REQUEST_UUID.test(ticket.requestId)) rmSync(installResultFile(ticket), { force: true });
  }

  async function waitForInstaller(ticket, signal) {
    if (ticket.version !== 2 || !REQUEST_UUID.test(ticket.requestId) || !validPid(ticket.installerPid) || !validPid(ticket.monitorPid)) {
      finish(ticket, new Error('这份安装交接记录缺少可核验的安装回执信息，无法确认安装成功。'));
      return false;
    }
    for (;;) {
      signal.throwIfAborted();
      if (readPending(file)?.requestId !== ticket.requestId) return false;
      // The monitor commits its receipt before exiting. Check liveness first
      // so an exit between the two reads cannot hide a committed receipt.
      const alive = runtime.monitorAlive(ticket.monitorPid);
      let result;
      try {
        result = readPending(installResultFile(ticket));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        finish(ticket, new Error('本次安装回执格式损坏，无法确认安装成功。'));
        return false;
      }
      if (result !== undefined) {
        if (result?.version !== 1 || result.requestId !== ticket.requestId || result.sessionId !== ticket.sessionId ||
            result.installerPid !== ticket.installerPid || result.monitorPid !== ticket.monitorPid || !Number.isInteger(result.exitCode)) {
          finish(ticket, new Error('安装回执与本次请求、进程或原会话不符，无法确认安装成功。'));
          return false;
        }
        if (result.exitCode === 0) return true;
        finish(ticket, new Error('本次安装进程报告失败，退出码 ' + result.exitCode + '。'));
        return false;
      }
      if (!alive) {
        finish(ticket, new Error('重启助手已退出且未留下本次安装回执，无法确认安装成功。'));
        return false;
      }
      await delay(installPollMs, undefined, { signal });
    }
  }

  function activity(callerId) {
    const jobs = tryGet(ctx, 'jobs');
    const activeJobs = id => (jobs?.list(id) ?? []).filter(job => job.status === 'running' || job.status === 'stopping');
    // The Host includes ownerless jobs in *every* caller's view.
    const sharedJobs = new Set(activeJobs(undefined).map(job => job.id));
    let waitForCaller = sharedJobs.size > 0;
    const peers = [];
    for (const agent of agents.list()) {
      if (agent.status !== 'running' && !agent.inbox?.nextTurn?.length && !agent.inbox?.nextStep?.length &&
          !activeJobs(agent.id).some(job => !sharedJobs.has(job.id))) continue;
      if (agent.id === callerId) waitForCaller = true;
      else peers.push({ id: agent.id, session: agent.session });
    }
    return { peers, waitForCaller };
  }

  function conflictGuard(ticket, session) {
    const approved = new Set();
    const outstanding = () => activity(ticket.sessionId).peers.filter(peer => !approved.has(peer.id));
    let published = false;
    function pauseOnConflict() {
      if (!published || ticket.awaitingChoice || !outstanding().length) return;
      if (readPending(file)?.requestId !== ticket.requestId) return;
      // The out-of-process worker also consults this flag on an independent quit.
      ticket.awaitingChoice = true;
      publish(file, ticket, false);
    }
    async function confirm(signal) {
      let peers;
      while ((peers = outstanding()).length) {
        pauseOnConflict();
        const projections = tryGet(ctx, 'sessionProjections');
        const choices = peers.map(({ id, session }) => {
          const title = session && liveProjections(projections, session, ['title'])?.values?.title;
          return { id, title: title || session?.header?.title || id };
        });
        const answer = await runtime.confirmBusy?.(choices, preferences().preferRestart, signal);
        signal?.throwIfAborted();
        if (answer !== true) {
          declined.add(session);
          throw new ToolkitError('restart/declined', '其他会话仍在活动，本次重启已取消。请等待用户再次提出重启。');
        }
        for (const peer of peers) approved.add(peer.id);
      }
      if (ticket.awaitingChoice && readPending(file)?.requestId === ticket.requestId) {
        delete ticket.awaitingChoice;
        publish(file, ticket, false);
      }
    }
    return {
      confirm, pauseOnConflict, hasConflict: () => outstanding().length > 0,
      watch() { published = true; workChanged = pauseOnConflict; pauseOnConflict(); },
      release() { published = false; if (workChanged === pauseOnConflict) workChanged = undefined; },
    };
  }

  async function restartWhenReady(agent, ticket, supervisor, guard, signal) {
    for (;;) {
      signal.throwIfAborted();
      if (readPending(file)?.requestId !== ticket.requestId) return;
      await guard.confirm(signal);
      if (!activity(ticket.sessionId).waitForCaller) {
        await flush(sessions, agent.session);
        signal.throwIfAborted();
        if (readPending(file)?.requestId !== ticket.requestId) return;
        if (!ticket.awaitingChoice && !guard.hasConflict() && !activity(ticket.sessionId).waitForCaller) {
          checkSelection(agent, ticket.selection);
          guard.release();
          supervisor.restart();
          return;
        }
      }
      await delay(200, undefined, { signal });
    }
  }

  async function request(exec, text, installerPid) {
    const agent = exec?.agent;
    const sessionId = agent?.session?.header?.id;
    if (!sessionId || agents?.get(sessionId) !== agent) throw badRequest('需要发起重启的本机会话。');
    if (hasSessionSubagentOwner(ctx, agent.session, agent)) throw agentBusy(sessionId);
    if (declined.has(agent.session)) throw new ToolkitError('restart/declined', '本次重启已取消，请等待用户再次提出重启。');
    if (typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > MAX_CHECKPOINT_BYTES) {
      throw badRequest('请先为本任务编写重启后输入原会话的完整消息，放入 text（1 至 8192 个 UTF-8 字节）。');
    }
    if (installerPid !== undefined && (!validPid(installerPid) ||
        installerPid === runtime.hostPid || installerPid === runtime.desktopPid)) {
      throw badRequest('installerPid 须为已就绪、负责重新打开桌面的独立安装进程 PID。');
    }
    let pending = readPending(file);
    // A fast model can request the next iteration while the previous
    // continuation's admission is still flushing.
    if (recovering && pending?.sessionId === sessionId && pending.requestId === admittingRequestId) {
      await recovering;
      pending = readPending(file);
    }
    if (!preparing && pending?.origin === runtime.boot && pending.sessionId === sessionId &&
        pending.text === text && pending.installerPid === installerPid) return pending.requestId;
    if (preparing || pending) throw new ToolkitError('restart/pending', '此桌面已有待处理的重启。');
    const controller = tryGet(ctx, 'sessionController');
    if (!controller?.resolveAgent || !controller.prompt || !sessions?.flush || !agents.list || !tryGet(ctx, 'llm')?.resolveCallConfig) {
      throw new ToolkitError('restart/unavailable', '当前宿主缺少续接所需的会话服务。');
    }
    let supervisor;
    const ticket = {
      version: installerPid === undefined ? 1 : 2, origin: runtime.boot, desktopPid: runtime.desktopPid, requestId: randomUUID(),
      afterSeq: agent.session.snapshotEvents().at(-1)?.seq,
      sessionId, text, selection: selectionOf(agent), ...(installerPid === undefined ? {} : { installerPid }),
    };
    const guard = conflictGuard(ticket, agent.session);
    preparing = true;
    try {
      exec.signal?.throwIfAborted();
      await guard.confirm(exec.signal);
      await flush(sessions, agent.session);
      mkdirSync(runtime.directory, { recursive: true, mode: 0o700 });
      supervisor = await runtime.start(runtime.directory, ticket.requestId);
      if (installerPid !== undefined) {
        if (!validPid(supervisor.monitorPid)) throw new Error('重启助手未确认支持安装回执，无法安排本次离线安装重启。');
        ticket.monitorPid = supervisor.monitorPid;
      }
      await guard.confirm(exec.signal);
      exec.signal?.throwIfAborted();
      checkSelection(agent, ticket.selection);
      publish(file, ticket, true);
      guard.watch();
      await supervisor.arm();
      await guard.confirm(exec.signal);
      exec.signal?.throwIfAborted();
      const stop = new AbortController();
      supervisor.done.then(() => stop.abort(), error => {
        stop.abort();
        finish(ticket, error);
      }).finally(() => guard.release()).catch(warn);
      restartWhenReady(agent, ticket, supervisor, guard, stop.signal).catch(error => {
        if (stop.signal.aborted) return;
        supervisor.cancel();
        finish(ticket, error);
      }).finally(() => guard.release()).catch(warn);
      return ticket.requestId;
    } catch (error) {
      guard.release();
      supervisor?.cancel();
      finish(ticket, error);
      throw error;
    } finally {
      preparing = false;
    }
  }

  async function recoverPlanned(ticket, signal) {
    if (!ticket || ticket.origin === runtime.boot) return;
    // An installer receipt also proves the original Desktop and Host exited,
    // even when Windows recycles the Desktop PID for an independent opener.
    if (ticket.version !== 2 && ticket.desktopPid === runtime.desktopPid && runtime.launchRequestId !== ticket.requestId) return;
    if (ticket.awaitingChoice) {
      finish(ticket, new Error('桌面退出时仍在等待重启确认，本次续接已取消。'));
      return;
    }
    if (![1, 2].includes(ticket.version) || !ticket.sessionId || !ticket.requestId || !ticket.selection || typeof ticket.text !== 'string') {
      throw new Error('无法读取 DSH 重启交接记录。');
    }
    if ((ticket.version === 2 || ticket.installerPid !== undefined) && !await waitForInstaller(ticket, signal)) return;
    admittingRequestId = ticket.requestId;
    const failure = await admit(ticket, signal, () => readPending(file)?.requestId === ticket.requestId);
    finish(ticket, failure);
  }

  async function admit(ticket, signal, current, automatic = false) {
    let lastError;
    for (const ms of retryDelays) {
      if (ms) await delay(ms, undefined, { signal });
      signal.throwIfAborted();
      if (!current()) return;
      try {
        const controller = tryGet(ctx, 'sessionController');
        const result = await controller.resolveAgent(ticket.sessionId);
        signal.throwIfAborted();
        if (!current()) return;
        if (result.error) throw result.error;
        const { agent } = result;
        if (agent?.session?.header?.id !== ticket.sessionId) throw new ToolkitError('restart/wrong-session', '宿主返回的会话身份不符。');
        if (!hasReceipt(agent.session, ticket.requestId)) {
          if (superseded(ctx, agent, ticket, automatic)) return new Error('会话已继续、由官方续跑接管或不再符合恢复条件，已跳过重复投递。');
          const expected = ticket.selection;
          checkSelection(agent, expected);
          // Same adapter validation used by the Host's selectModel command.
          // A provider may register after the Session controller at startup.
          await tryGet(ctx, 'llm').resolveCallConfig({
            provider: expected.provider, model: expected.model,
            ...(expected.reasoningEffort === null ? {} : { reasoningEffort: expected.reasoningEffort }),
          }, signal);
          checkSelection(agent, expected);
          signal.throwIfAborted();
          if (!current()) return;
          if (!hasReceipt(agent.session, ticket.requestId)) {
            if (superseded(ctx, agent, ticket, automatic)) return new Error('核验模型时会话状态已改变，已跳过重复投递。');
            const send = () => controller.prompt({
              sessionId: ticket.sessionId, requestId: ticket.requestId, mode: 'queue',
              content: [{ type: 'text', text: ticket.text }],
            }, signal);
            const reply = await (automatic ? crash.send(ticket.sessionId, send) : send());
            if (reply?.accepted !== true) throw new Error('宿主未确认接受续接请求。');
          }
          if (!hasReceipt(agent.session, ticket.requestId)) throw new Error('正在等待续接消息写入原会话。');
        }
        await flush(sessions, agent.session);
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (['restart/selection-changed', 'restart/wrong-session', 'session/not-found'].includes(error.code)) {
          return error;
        }
        lastError = error;
      }
    }
    // Keep the same business requestId across a later plugin/Host activation.
    throw lastError;
  }

  return {
    request,
    runtimeIdentity: { desktopPid: runtime.desktopPid, hostPid: runtime.hostPid, executable: runtime.executable },
    preferences, setPreferences,
    observe: crash.observe,
    dispose: crash.dispose,
    activityChanged() { workChanged?.(); },
    newInput(session) { declined.delete(session); },
    async recover(signal) {
      const ticket = readPending(file);
      recovering ??= recoverPlanned(ticket, signal).finally(() => { recovering = undefined; admittingRequestId = undefined; });
      crashRecovery ??= crash.recover(ticket?.sessionId, signal, async (marker, current) => {
        const failure = await admit(marker, signal, () => current() && readPending(file)?.sessionId !== marker.sessionId, true);
        if (failure?.code) warn(failure);
      }).finally(() => { crashRecovery = undefined; });
      await Promise.all([recovering, crashRecovery]);
    },
  };
}

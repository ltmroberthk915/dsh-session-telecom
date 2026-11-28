import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hasSessionSubagentOwner } from './deliver.js';
import { agentBusy, badRequest, ToolkitError } from './errors.js';
import { tryGet } from './session-registry.js';
import { windowsDesktopRuntime } from './restart-windows.js';

const MAX_CHECKPOINT_BYTES = 8192;
const DEFAULT_CHECKPOINT = '继续本会话尚未完成的任务，从需要重启的步骤之后接着做。';
const RETRY_DELAYS = [0, 250, 750, 1500, 3000, 5000, 10000, 20000, 30000];

// Publish a complete, flushed record. A second plugin registration or tool
// call cannot replace another request's pending checkpoint.
function publish(file, value, exclusive) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
    if (exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function readPending(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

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
  runtime = windowsDesktopRuntime(), warn = console.warn, retryDelays = RETRY_DELAYS,
} = {}) {
  if (!runtime) return;
  const file = join(runtime.directory, 'pending.json');
  const sessions = tryGet(ctx, 'sessions');
  const agents = tryGet(ctx, 'agents');
  let preparing = false;
  let recovering;
  let workChanged;
  const declined = new WeakSet();
  const preferenceFile = join(runtime.directory, 'restart-preferences.json');

  function preferences() {
    return { available: true, preferRestart: readPending(preferenceFile)?.preferRestart === true };
  }

  function setPreferences(value) {
    if (typeof value?.preferRestart !== 'boolean') throw badRequest('请选择重启确认框的默认选项。');
    mkdirSync(runtime.directory, { recursive: true, mode: 0o700 });
    publish(preferenceFile, { preferRestart: value.preferRestart }, false);
    return preferences();
  }

  function finish(ticket, failure) {
    if (readPending(file)?.requestId !== ticket.requestId) return;
    if (failure) {
      publish(join(runtime.directory, 'last-failure.json'), { ...ticket, error: failure.message }, false);
      warn(failure);
    }
    unlinkSync(file);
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
          const title = session && projections?.cachedSnapshot?.(session, ['title'])?.values?.title;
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

  async function request(exec, checkpoint) {
    const agent = exec?.agent;
    const sessionId = agent?.session?.header?.id;
    if (!sessionId || agents?.get(sessionId) !== agent) throw badRequest('需要发起重启的本机会话。');
    if (hasSessionSubagentOwner(ctx, agent.session, agent)) throw agentBusy(sessionId);
    if (declined.has(agent.session)) throw new ToolkitError('restart/declined', '本次重启已取消，请等待用户再次提出重启。');
    const text = checkpoint === undefined ? DEFAULT_CHECKPOINT : typeof checkpoint === 'string' && checkpoint.trim();
    if (!text || Buffer.byteLength(text) > MAX_CHECKPOINT_BYTES) throw badRequest('续接文字须为 1 至 8192 字节。');
    let pending = readPending(file);
    // A fast model can request the next iteration while the previous
    // continuation's admission is still flushing.
    if (recovering && pending?.sessionId === sessionId && pending.origin !== runtime.boot) {
      await recovering;
      pending = readPending(file);
    }
    if (!preparing && pending?.origin === runtime.boot && pending.sessionId === sessionId && pending.text === text) return pending.requestId;
    if (preparing || pending) throw new ToolkitError('restart/pending', '此桌面已有待处理的重启。');
    const controller = tryGet(ctx, 'sessionController');
    if (!controller?.resolveAgent || !controller.prompt || !sessions?.flush || !agents.list || !tryGet(ctx, 'llm')?.resolveCallConfig) {
      throw new ToolkitError('restart/unavailable', '当前宿主缺少续接所需的会话服务。');
    }
    let supervisor;
    const ticket = {
      version: 1, origin: runtime.boot, desktopPid: runtime.desktopPid, requestId: randomUUID(),
      sessionId, text, selection: selectionOf(agent),
    };
    const guard = conflictGuard(ticket, agent.session);
    preparing = true;
    try {
      exec.signal?.throwIfAborted();
      await guard.confirm(exec.signal);
      await flush(sessions, agent.session);
      mkdirSync(runtime.directory, { recursive: true, mode: 0o700 });
      supervisor = await runtime.start(runtime.directory, ticket.requestId);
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

  async function recover(signal) {
    const ticket = readPending(file);
    if (!ticket || ticket.origin === runtime.boot) return;
    // The shell can replace only its Host. Wait for a different Desktop. The
    // helper's launch ID also distinguishes a genuine relaunch reusing a PID.
    if (ticket.desktopPid === runtime.desktopPid && runtime.launchRequestId !== ticket.requestId) return;
    if (ticket.awaitingChoice) {
      finish(ticket, new Error('桌面退出时仍在等待重启确认，本次续接已取消。'));
      return;
    }
    if (ticket.version !== 1 || !ticket.sessionId || !ticket.requestId || !ticket.selection || typeof ticket.text !== 'string') {
      throw new Error('无法读取 DSH 重启交接记录。');
    }
    let lastError;
    for (const ms of retryDelays) {
      if (ms) await delay(ms, undefined, { signal });
      signal.throwIfAborted();
      if (readPending(file)?.requestId !== ticket.requestId) return;
      try {
        const controller = tryGet(ctx, 'sessionController');
        const result = await controller.resolveAgent(ticket.sessionId);
        if (result.error) throw result.error;
        const { agent } = result;
        if (agent?.session?.header?.id !== ticket.sessionId) throw new ToolkitError('restart/wrong-session', '宿主返回的会话身份不符。');
        if (!hasReceipt(agent.session, ticket.requestId)) {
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
          const reply = await controller.prompt({
            sessionId: ticket.sessionId, requestId: ticket.requestId, mode: 'queue',
            content: [{ type: 'text', text: '[DSH 自动续接] 桌面已重启。请按本会话原有指令继续任务。\n' + ticket.text }],
          }, signal);
          if (reply?.accepted !== true) throw new Error('宿主未确认接受续接请求。');
          if (!hasReceipt(agent.session, ticket.requestId)) throw new Error('正在等待续接消息写入原会话。');
        }
        await flush(sessions, agent.session);
        finish(ticket);
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (['restart/selection-changed', 'restart/wrong-session', 'session/not-found'].includes(error.code)) {
          finish(ticket, error);
          return;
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
    activityChanged() { workChanged?.(); },
    newInput(session) { declined.delete(session); },
    recover(signal) {
      return recovering ??= recover(signal).finally(() => { recovering = undefined; });
    },
  };
}

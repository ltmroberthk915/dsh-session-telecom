import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRestartControl } from '../lib/restart.js';
import { createRestartTool } from '../lib/tool.js';
import { windowsDesktopRuntime } from '../lib/restart-windows.js';
import { restartHooks, restartGuidance } from '../lib/restart-triggers.js';

const signal = () => new AbortController().signal;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'telecom-restart-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const events = [], prompts = [], warnings = [], commands = [], jobs = [];
  const choice = { provider: 'original-group', model: 'fixture', reasoningEffort: 'max' };
  const session = { header: { id: 'initiator' }, snapshotEvents: () => events };
  const agent = { id: session.header.id, session, model: { current: () => choice }, status: 'running' };
  const peer = { id: 'other', status: 'idle' };
  const done = Promise.withResolvers();
  const supervisor = {
    monitorPid: 456,
    arm: () => commands.push('arm'), restart: () => commands.push('go'),
    cancel: () => commands.push('cancel'), done: done.promise,
  };
  const ctx = {
    agents: { get: id => id === agent.id ? agent : undefined, list: () => [agent, peer] },
    sessions: { flush: async () => true },
    llm: { resolveCallConfig: async route => route },
    jobs: { list: () => jobs },
    sessionController: {
      resolveAgent: async id => { assert.equal(id, agent.id); return { agent }; },
      prompt: async (request, cancellation) => {
        cancellation.throwIfAborted();
        prompts.push(request);
        events.push({ type: 'agent/inbox/spliced', data: { inserted: [{ source: { kind: 'user', rpcId: request.requestId } }] } });
        return { accepted: true };
      },
    },
  };
  const runtime = { directory, boot: 'old', start: async () => supervisor, monitorAlive: pid => pid === supervisor.monitorPid };
  const control = (boot, opts = {}) => createRestartControl(ctx, {
    runtime: { ...runtime, boot, desktopPid: boot === 'old' ? 1 : 2, ...opts },
    warn: error => warnings.push(error), retryDelays: [0, 1], installPollMs: 5,
  });
  const old = control('old');
  const exec = { agent, signal: signal() };
  t.after(() => done.resolve());
  return { ctx, old, control, exec, agent, peer, choice, events, prompts, warnings, commands, jobs, done,
    file: join(directory, 'pending.json'), failure: join(directory, 'last-failure.json') };
}

function trackedTurn(t) {
  const f = fixture(t);
  const emit = (type, data) => {
    const event = { seq: f.events.length, type, data };
    f.events.push(event);
    f.old.observe(f.agent.session, event);
  };
  const open = () => emit('turn/start', { turn: 1 });
  const end = reason => emit('turn/end', { turn: 1, reason });
  const markers = () => {
    const dir = join(dirname(f.file), 'interrupted');
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  f.agent.status = 'idle';
  return { ...f, emit, open, end, markers };
}

test('crash recovery is scoped to the exact unfinished turn and deduplicates lost flushes', async t => {
  const f = trackedTurn(t);
  f.open();
  assert.equal(f.markers().length, 1);
  await f.old.recover(signal());
  assert.equal(f.prompts.length, 0);
  f.events.push({ seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } });
  f.ctx.sessions.flush = async () => false;
  const next = f.control('new');
  await Promise.all([next.recover(signal()), next.recover(signal())]);
  assert.equal(f.markers().length, 1);
  f.ctx.sessions.flush = async () => true;
  await f.control('next').recover(signal());
  assert.equal(f.prompts.length, 1);
  assert.equal(f.prompts[0].sessionId, f.agent.id);
  assert.match(f.prompts[0].content[0].text, /中断/);
  assert.equal(f.markers().length, 0);
});

test('clean disposal, completed and cancelled work never become crash recoveries', async t => {
  for (const reason of [
    { kind: 'completed' }, { kind: 'failed' }, { kind: 'blocked' }, { kind: 'aborted', reason: { kind: 'user' } },
  ]) {
    const f = trackedTurn(t);
    f.open();
    f.end(reason);
    assert.equal(f.markers().length, 0);
    await f.control('new').recover(signal());
    assert.equal(f.prompts.length, 0);
  }
  const f = trackedTurn(t);
  f.agent.session.header.origin = 'subagent';
  f.open();
  assert.equal(f.markers().length, 0);
  delete f.agent.session.header.origin;
  f.open();
  f.old.dispose();
  assert.equal(f.markers().length, 0);
});

test('native service and selected bundle each suppress local crash admission, even during startup', async t => {
  for (const native of [
    { sessionAutoResume: {} },
    { profileContext: { startedBundles: ['@deepseek-ai/dsh-session-auto-resume'] } },
    { loader: { entries: () => [{ options: { name: '@deepseek-ai/dsh-session-auto-resume' } }] } },
  ]) {
    const f = trackedTurn(t);
    f.open();
    Object.assign(f.ctx, native);
    f.ctx.sessionController.resolveAgent = async () => assert.fail('do not load sessions on behalf of the official plugin');
    await f.control('new').recover(signal());
    assert.equal(f.prompts.length, 0);
    assert.equal(f.markers().length, 0);
    f.open();
    assert.equal(f.markers().length, 0);
    assert.equal(f.warnings.length, 0);
  }
});

test('crash setting persists separately from restart confirmation and retires active markers when turned off', t => {
  const f = trackedTurn(t);
  assert.equal(f.old.preferences().recoverCrashes, true);
  f.old.setPreferences({ preferRestart: true });
  f.open();
  assert.equal(f.markers().length, 1);
  f.old.setPreferences({ recoverCrashes: false });
  assert.equal(f.markers().length, 0);
  f.open();
  assert.equal(f.markers().length, 0);
  const restart = f.control('new');
  assert.deepEqual(restart.preferences(), { available: true, preferRestart: true, recoverCrashes: false, nativeRecovery: false });
  assert.throws(() => restart.setPreferences({ recoverCrashes: 'off' }), /是否恢复/);
  f.ctx.sessionAutoResume = {};
  assert.equal(restart.preferences().nativeRecovery, true);
});

test('a second crash in an automatic followup does not start a recovery loop', async t => {
  const f = trackedTurn(t);
  f.open();
  const next = f.control('new');
  await next.recover(signal());
  const start = { seq: 3, type: 'turn/start', data: { turn: 2 } };
  f.events.push(start);
  next.observe(f.agent.session, start);
  assert.equal(f.markers().length, 0);
  await f.control('second-crash').recover(signal());
  assert.equal(f.prompts.length, 1);
  next.observe(f.agent.session, { seq: 6, type: 'turn/start', data: { turn: 3 } });
  assert.equal(f.markers().length, 1, 'later independent work remains protected');
});

test('recheck ownership, current turn, cancellation and model after provider discovery', async t => {
  for (const change of [
    f => { f.ctx.sessionAutoResume = {}; },
    f => { f.agent.status = 'running'; },
    f => { f.agent.inbox = { nextTurn: [{}] }; },
    f => { f.choice.model = 'new-model'; },
    f => { f.ctx.workspaceRegistry = { archivedSessionIds: [f.agent.id] }; },
    f => { f.events.push({ seq: 1, type: 'turn/start', data: { turn: 2 } }); },
    f => { f.events.push({ seq: 1, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }); },
  ]) {
    const f = trackedTurn(t);
    f.open();
    f.ctx.llm.resolveCallConfig = async () => change(f);
    await f.control('new').recover(signal());
    assert.equal(f.prompts.length, 0);
    assert.equal(f.markers().length, 0);
  }
});

test('a reserved handoff wins over the crash marker and an unsuccessful install cannot fall back to it', async t => {
  for (const failed of [false, true]) {
    const f = trackedTurn(t);
    f.open();
    await f.old.request(f.exec, '保留指定原文', failed ? 802 : undefined);
    await f.control('next', { monitorAlive: () => false }).recover(signal());
    await f.control('again').recover(signal());
    assert.deepEqual(f.prompts.map(p => p.content[0].text), failed ? [] : ['保留指定原文']);
    assert.equal(f.markers().length, 0);
  }
});

test('a native inbox admission after checkpoint supersedes a planned message, historical admissions do not', async t => {
  for (const race of [false, true]) {
    const f = trackedTurn(t);
    f.ctx.sessionAutoResume = {};
    const message = { source: { kind: 'session-auto-resume' } };
    f.emit('user/message', message);
    f.open();
    await f.old.request(f.exec, '计划续跑');
    f.end({ kind: 'completed' });
    if (race) f.ctx.llm.resolveCallConfig = async () => f.emit('agent/inbox/spliced', { inserted: [message] });
    await f.control('new').recover(signal());
    assert.equal(f.prompts.length, race ? 0 : 1);
    if (race) assert.equal(JSON.parse(readFileSync(f.failure)).text, '计划续跑');
  }
});

test('relaunch waits for the tool turn, shared jobs and persistence, then resumes only the initiator once', async t => {
  const f = fixture(t);
  const tool = createRestartTool(spec => spec, f.old);
  const args = { text: '  检查新版本。\r\n第二步：运行 "smoke" 并回报结果。 🐟\n' };
  const receipt = await tool.execute(args, f.exec);
  assert.equal(receipt.armed, true);
  assert.equal(JSON.parse(readFileSync(f.file)).text, args.text);
  assert.equal((await tool.execute(args, f.exec)).requestId, receipt.requestId);
  assert.deepEqual(f.commands, ['arm']);
  await f.control('old').recover(signal()); // hot reload during the same turn
  await f.control('host-only-reload', { desktopPid: 1 }).recover(signal());
  assert.deepEqual(f.prompts, []);
  f.agent.status = 'idle';
  f.jobs.push({ status: 'stopping' });
  await delay(275);
  assert.deepEqual(f.commands, ['arm']);
  f.jobs.pop();
  for (let i = 0; i < 20 && f.commands.length === 1; i++) await delay(50);
  assert.deepEqual(f.commands, ['arm', 'go']);
  const next = f.control('new');
  await Promise.all([next.recover(signal()), next.recover(signal())]);
  await f.control('later').recover(signal());
  assert.equal(f.prompts.length, 1);
  assert.deepEqual([f.prompts[0].sessionId, f.prompts[0].requestId, f.prompts[0].mode], ['initiator', receipt.requestId, 'queue']);
  assert.deepEqual(f.prompts[0].content, [{ type: 'text', text: args.text }]);
  assert.ok(!existsSync(f.file));
});

test('empty or oversized wake messages leave the session running and never start the helper', async t => {
  const f = fixture(t);
  const tool = createRestartTool(spec => spec, f.old);
  let concluded = 0;
  f.exec.concludeTurn = () => concluded++;
  for (const text of [undefined, '', '   \r\n', null, 3, '中'.repeat(2731)]) {
    const reply = await tool.execute({ text }, f.exec);
    assert.equal(reply.armed, false);
    assert.match(reply.error, /text/);
  }
  assert.deepEqual(f.commands, []);
  assert.equal(concluded, 0);
  assert.equal(existsSync(f.file), false);
  assert.equal((await tool.execute({ text: 'x'.repeat(8192) }, f.exec)).armed, true);
  assert.equal(concluded, 1);
});

function writeInstallResult(f, exitCode, overrides = {}) {
  const { requestId, sessionId, installerPid, monitorPid } = JSON.parse(readFileSync(f.file));
  const file = join(dirname(f.file), 'install-' + requestId + '.json');
  writeFileSync(file, JSON.stringify({ version: 1, requestId, sessionId, installerPid, monitorPid, exitCode, ...overrides }));
  return file;
}

test('an independent opener waits through an install, then resumes the original session exactly once', async t => {
  const f = fixture(t);
  for (const pid of [0, -2, 1, 1.1, '123']) await assert.rejects(f.old.request(f.exec, '查验安装', pid), /installerPid/);
  const text = '  查验安装。\r\n原文 🐟\n';
  const id = await f.old.request(f.exec, text, 123);
  const ticket = JSON.parse(readFileSync(f.file));
  assert.deepEqual([ticket.version, ticket.installerPid, ticket.monitorPid], [2, 123, 456]);
  assert.equal(await f.old.request(f.exec, text, 123), id);
  await assert.rejects(f.old.request(f.exec, '查验安装'), { code: 'restart/pending' });
  let resolutions = 0;
  f.ctx.sessionController.resolveAgent = async () => { resolutions++; return {agent: f.agent}; };
  const next = f.control('independent-opener', { desktopPid: 1 }); // Windows may recycle the PID.
  const recovering = next.recover(signal());
  await delay(35);
  assert.equal(resolutions, 0);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(JSON.parse(readFileSync(f.file)), ticket);
  await assert.rejects(next.request(f.exec, '另一个请求'), { code: 'restart/pending' });
  const resultFile = writeInstallResult(f, 0);
  await recovering;
  await f.control('normal-reopen').recover(signal());
  assert.deepEqual(f.prompts.map(p => [p.sessionId, p.requestId, p.content[0].text]), [[f.agent.id, id, text]]);
  assert.equal(existsSync(f.file) || existsSync(resultFile), false);
});

test('failed, unconfirmed or unrelated install results preserve the message without sending on later boots', async t => {
  const cases = [
    ['exit 37', f => writeInstallResult(f, 37), /37/],
    ['no monitor receipt', () => {}, /未留下/],
    ['wrong request', f => writeInstallResult(f, 0, { requestId: 'another' }), /不符/],
    ['wrong session', f => writeInstallResult(f, 0, { sessionId: 'other' }), /不符/],
    ['wrong installer', f => writeInstallResult(f, 0, { installerPid: 77 }), /不符/],
    ['wrong monitor', f => writeInstallResult(f, 0, { monitorPid: 78 }), /不符/],
    ['no exit code', f => writeInstallResult(f, null), /不符/],
    ['malformed', f => writeFileSync(writeInstallResult(f, 0), '{'), /损坏/],
    ['old ticket', f => { const record = JSON.parse(readFileSync(f.file)); record.version = 1; delete record.monitorPid; writeFileSync(f.file, JSON.stringify(record)); }, /缺少/],
  ];
  for (const [name, prepare, reason] of cases) await t.test(name, async t => {
    const f = fixture(t), text = '保留我的交接记录。';
    const id = await f.old.request(f.exec, text, 123);
    prepare(f);
    await f.control('early', { monitorAlive: () => false }).recover(signal());
    await f.control('again').recover(signal());
    assert.deepEqual(f.prompts, []);
    assert.equal(existsSync(f.file), false);
    const archived = JSON.parse(readFileSync(f.failure));
    assert.deepEqual([archived.requestId, archived.sessionId, archived.text], [id, f.agent.id, text]);
    assert.match(archived.error, reason);
  });
});

test('disposing the early host or losing the admission ACK keeps the same offline delivery across boots', async t => {
  const f = fixture(t);
  const id = await f.old.request(f.exec, '核验并继续', 123);
  const unrelated = join(dirname(f.file), 'install-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json');
  writeFileSync(unrelated, JSON.stringify({exitCode: 0}));
  const stop = new AbortController();
  const waiting = f.control('early').recover(stop.signal);
  await delay(15);
  stop.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.equal(JSON.parse(readFileSync(f.file)).requestId, id);
  assert.deepEqual(f.prompts, []);
  const resultFile = writeInstallResult(f, 0);
  const prompt = f.ctx.sessionController.prompt;
  f.ctx.sessionController.prompt = async (...args) => { await prompt(...args); throw Error('lost ACK'); };
  f.ctx.sessions.flush = async () => false;
  await assert.rejects(f.control('after-install', { monitorAlive: () => false }).recover(signal()), /保存/);
  assert.ok(existsSync(f.file) && existsSync(resultFile));
  f.ctx.sessions.flush = async () => true;
  await f.control('next-boot', { monitorAlive: () => false }).recover(signal());
  assert.deepEqual(f.prompts.map(p => p.requestId), [id]);
  assert.ok(!existsSync(f.file) && !existsSync(resultFile) && existsSync(unrelated));
});

test('an old supervisor cannot arm a new offline request', async t => {
  const f = fixture(t);
  const c = f.control('old', { start: async () => ({ cancel: () => f.commands.push('cancel') }) });
  await assert.rejects(c.request(f.exec, 'verify install', 123), /安装回执/);
  assert.deepEqual(f.commands, ['cancel']);
  assert.equal(existsSync(f.file), false);
});

test('a genuine desktop relaunch can reuse a PID and the same session can request another iteration', async t => {
  const f = fixture(t);
  const first = await f.old.request(f.exec, 'first check');
  const next = f.control('new', { desktopPid: 1, launchRequestId: first });
  const recovering = next.recover(signal());
  const second = await next.request(f.exec, 'second check');
  await recovering;
  assert.notEqual(second, first);
  await f.control('third').recover(signal());
  assert.deepEqual(f.prompts.map(p => p.requestId), [first, second]);
  assert.ok(f.prompts.every(p => p.sessionId === f.agent.id));
});

test('accepted input with a lost ACK is read from the original inbox and flushed before clearing', async t => {
  const f = fixture(t);
  await f.old.request(f.exec, 'verify');
  const prompt = f.ctx.sessionController.prompt;
  f.ctx.sessionController.prompt = async (...args) => { await prompt(...args); throw Error('lost ACK'); };
  f.ctx.sessions.flush = async () => { throw Error('write interrupted'); };
  await assert.rejects(f.control('new').recover(signal()), /write interrupted/);
  assert.ok(existsSync(f.file));
  f.ctx.sessions.flush = async () => true;
  await f.control('after-crash').recover(signal());
  assert.equal(f.prompts.length, 1);
  assert.ok(!existsSync(f.file));
});

test('a durable receipt that appears during model validation only needs a flush', async t => {
  const f = trackedTurn(t);
  f.open();
  const rpcId = await f.old.request(f.exec, 'verify');
  f.end({ kind: 'completed' });
  f.ctx.llm.resolveCallConfig = async () => {
    f.emit('user/message', { source: { kind: 'user', rpcId } });
    f.emit('turn/start', { turn: 2 });
  };
  let flushes = 0;
  f.ctx.sessions.flush = async () => { flushes++; return true; };
  await f.control('new').recover(signal());
  assert.equal(f.prompts.length, 0);
  assert.equal(flushes, 1);
  assert.ok(!existsSync(f.file) && !existsSync(f.failure));
});

test('an ambiguous admission with no durable input reuses exactly the same request ID', async t => {
  const f = fixture(t);
  const id = await f.old.request(f.exec, 'verify');
  const prompt = f.ctx.sessionController.prompt;
  const attempts = [];
  f.ctx.sessionController.prompt = async (...args) => {
    attempts.push(args[0].requestId);
    if (attempts.length === 1) return {};
    return prompt(...args);
  };
  await f.control('new').recover(signal());
  assert.deepEqual(attempts, [id, id]);
  assert.equal(f.prompts.length, 1);
});

test('startup waits for the original provider, rechecking the choice after an asynchronous catalog lookup', async t => {
  const f = fixture(t);
  await f.old.request(f.exec, 'verify');
  let lookups = 0;
  f.ctx.llm.resolveCallConfig = async route => {
    assert.deepEqual(route, f.choice);
    if (++lookups === 1) throw Error('provider still starting');
    f.choice.reasoningEffort = 'low';
  };
  await f.control('new').recover(signal());
  assert.equal(lookups, 2);
  assert.deepEqual(f.prompts, []);
  assert.match(JSON.parse(readFileSync(f.failure)).error, /推理等级/);
});

test('overlapping tool calls cannot claim readiness before the external helper acknowledges ARM', async t => {
  const f = fixture(t);
  const acknowledgement = Promise.withResolvers();
  const arming = Promise.withResolvers();
  const helper = {
    arm() { arming.resolve(); return acknowledgement.promise; },
    cancel() { f.commands.push('cancel'); }, done: f.done.promise,
  };
  const control = f.control('old', { start: async () => helper });
  const first = control.request(f.exec, 'verify');
  await arming.promise;
  await assert.rejects(control.request(f.exec, 'verify'), { code: 'restart/pending' });
  acknowledgement.reject(Error('no ARM received'));
  await assert.rejects(first, /no ARM received/);
  assert.deepEqual(f.commands, ['cancel']);
  assert.ok(!existsSync(f.file));
});

test('changed session identity or model selection cannot receive the continuation', async t => {
  for (const key of ['provider', 'model', 'reasoningEffort', 'session']) {
    await t.test(key, async t => {
      const f = fixture(t);
      await f.old.request(f.exec, 'verify');
      if (key === 'session') f.agent.session.header.id = 'somebody-else';
      else f.choice[key] = 'different';
      await f.control('new').recover(signal());
      assert.deepEqual(f.prompts, []);
      assert.equal(JSON.parse(readFileSync(f.failure)).sessionId, 'initiator');
    });
  }
});

test('missing callers, child sessions and a helper that never arms cannot schedule a restart', async t => {
  const f = fixture(t);
  await assert.rejects(f.old.request({ sessionId: 'spoofed' }, 'verify'), /本机会话/);
  f.agent.session.header.origin = 'subagent';
  await assert.rejects(f.old.request(f.exec, 'verify'), { code: 'session/agent-busy' });
  delete f.agent.session.header.origin;
  const control = f.control('old', { start: async () => { throw Error('helper unavailable'); } });
  await assert.rejects(control.request(f.exec, 'verify'), /helper unavailable/);
  assert.ok(!existsSync(f.file));
  await f.control('new').recover(signal());
  assert.deepEqual(f.prompts, []);
});

test('failed or cancelled preparation leaves the slot available and a pending request cannot be replaced', async t => {
  const f = fixture(t);
  f.choice.provider = '';
  await assert.rejects(f.old.request(f.exec, 'one'), /核验/);
  f.choice.provider = 'restored';
  const cancelled = { ...f.exec, signal: AbortSignal.abort() };
  await assert.rejects(f.old.request(cancelled, 'one'), { name: 'AbortError' });
  const first = await f.old.request(f.exec, 'one');
  await assert.rejects(f.old.request(f.exec, 'two'), { code: 'restart/pending' });
  assert.equal(JSON.parse(readFileSync(f.file)).requestId, first);
  f.done.reject(Error('old desktop refused shutdown'));
  await delay(0);
  assert.ok(!existsSync(f.file));
  assert.match(JSON.parse(readFileSync(f.failure)).error, /refused/);
});

test('web, CLI, and unrelated Electron processes do not expose Desktop restart', () => {
  for (const proc of [
    { platform: 'linux', argv: [] },
    { platform: 'win32', versions: {}, argv: [] },
    { platform: 'win32', versions: { electron: '1' }, connected: true, env: { ELECTRON_RUN_AS_NODE: '1' }, argv: ['node', '/web.js', '', tmpdir()] },
  ]) assert.equal(windowsDesktopRuntime(proc), undefined);
});

test('active peers require an explicit answer even when the saved default favors restart', async t => {
  const f = fixture(t);
  const choices = [];
  const control = f.control('old', { confirmBusy: (peers, preferRestart) => { choices.push({ peers, preferRestart }); return false; } });
  f.peer.status = 'running';
  assert.equal(control.preferences().preferRestart, false);
  await assert.rejects(control.request(f.exec, 'verify installation'), { code: 'restart/declined' });
  assert.deepEqual(choices, [{ peers: [{ id: 'other', title: 'other' }], preferRestart: false }]);
  assert.deepEqual(f.commands, []);
  assert.equal(existsSync(f.file), false);
  control.setPreferences({ preferRestart: true });
  assert.equal(f.control('new').preferences().preferRestart, true);
  assert.throws(() => control.setPreferences({ preferRestart: 'yes' }), /默认选项/);
  await assert.rejects(control.request(f.exec, 'verify installation'), { code: 'restart/declined' });
  assert.equal(choices.length, 1, 'a model retry cannot redisplay a declined request');
  control.newInput(f.agent.session);
  await assert.rejects(control.request(f.exec, 'verify installation'), { code: 'restart/declined' });
  assert.equal(choices.at(-1).preferRestart, true);
  assert.equal(existsSync(f.file), false);
});

test('closing, timing out or losing the dialog cannot start or queue a later restart', async t => {
  for (const answer of [undefined, false, 'RESTART', Error('no desktop')]) {
    await t.test(String(answer), async t => {
      const f = fixture(t);
      f.peer.inbox = { nextTurn: [{}] };
      const control = f.control('old', { confirmBusy: () => { if (answer instanceof Error) throw answer; return answer; } });
      await assert.rejects(control.request(f.exec, 'verify installation'));
      f.peer.inbox = {};
      assert.deepEqual(f.commands, []);
      assert.equal(existsSync(f.file), false);
      await f.control('new').recover(signal());
      assert.deepEqual(f.prompts, []);
    });
  }
});

test('one-time approval permits exactly the named active peers and still waits for the caller', async t => {
  const f = fixture(t);
  f.peer.session = { header: { id: f.peer.id } };
  f.ctx.sessionProjections = { getProjections(session, keys) {
    assert.equal(session, f.peer.session);
    assert.deepEqual(keys, ['title']);
    return { values: { title: 'Build docs' } };
  } };
  f.ctx.jobs.list = id => id === f.peer.id ? [{ id: 'owned-job', status: 'stopping' }] : [];
  const seen = [];
  const control = f.control('old', { confirmBusy: peers => { seen.push(peers); return true; } });
  await control.request(f.exec, 'verify installation');
  assert.deepEqual(seen, [[{ id: 'other', title: 'Build docs' }]]);
  assert.deepEqual(f.commands, ['arm']);
  f.agent.status = 'idle';
  for (let i = 0; i < 20 && !f.commands.includes('go'); i++) await delay(25);
  assert.deepEqual(f.commands, ['arm', 'go']);
  assert.equal(seen.length, 1);
});

test('a peer appearing at the final flush suspends passive relaunch until the user decides', async t => {
  const f = fixture(t);
  const asked = Promise.withResolvers(), answer = Promise.withResolvers();
  const control = f.control('old', { confirmBusy(peers) { asked.resolve(peers); return answer.promise; } });
  await control.request(f.exec, 'verify installation');
  f.ctx.sessions.flush = async () => {
    f.peer.inbox = { nextStep: [{}] };
    control.activityChanged();
    return true;
  };
  f.agent.status = 'idle';
  await asked.promise;
  assert.equal(JSON.parse(readFileSync(f.file)).awaitingChoice, true);
  assert.deepEqual(f.commands, ['arm']);
  answer.resolve(false);
  for (let i = 0; i < 20 && existsSync(f.file); i++) await delay(10);
  assert.deepEqual(f.commands, ['arm', 'cancel']);
  await f.control('new').recover(signal());
  assert.deepEqual(f.prompts, []);
});

test('peers that join the confirmation require a second decision and the caller cannot race it', async t => {
  const f = fixture(t);
  const agents = [f.agent, f.peer];
  f.ctx.agents.list = () => agents;
  f.peer.status = 'running';
  const seen = [];
  const control = f.control('old', { confirmBusy(peers) {
    seen.push(peers.map(p => p.id));
    if (seen.length === 1) { agents.push({ id: 'second', status: 'running' }); return true; }
    return false;
  } });
  await assert.rejects(control.request(f.exec, 'verify installation'), { code: 'restart/declined' });
  assert.deepEqual(seen, [['other'], ['second']]);
  assert.deepEqual(f.commands, []);
});

test('a changed model choice while awaiting consent cancels before arming the external helper', async t => {
  const f = fixture(t);
  f.peer.status = 'running';
  const control = f.control('old', { confirmBusy: () => { f.choice.provider = 'new-group'; return true; } });
  await assert.rejects(control.request(f.exec, 'verify installation'), { code: 'restart/selection-changed' });
  assert.deepEqual(f.commands, ['cancel']);
  assert.equal(existsSync(f.file), false);
});

test('shell and structured restart signals return the task to the model to write its own wake message', async () => {
  const executable = 'X:/Programs/DeepSeek Harness/DeepSeek Harness.exe';
  const runtime = { desktopPid: 222, hostPid: 333, executable };
  const shell = command => ({ name: 'bash', agent: {}, arguments: { command } });
  const pair = 'Stop-Process -Id 222 -Force; Start-Process "' + executable + '"';
  const hooks = restartHooks(runtime);
  const invoke = command => hooks.execute(shell(command), () => 'pass');
  for (const command of [pair, 'taskkill /F /PID 333', 'build; ' + pair, 'kill -9 222',
    'pwsh -NoProfile -Command "Stop-Process -Id 333"', 'Get-Process -Name "DeepSeek Harness" | Stop-Process']) {
    await assert.rejects(invoke(command), /session_telecom_restart/);
  }
  for (const command of ["echo '" + pair + "'", '# ' + pair, 'Stop-Process -Id 999', 'Start-Process "' + executable + '"']) {
    assert.equal(await invoke(command), 'pass');
  }
  assert.equal(restartGuidance.order, 'TOOL_SESSION_QUERY');
  assert.match(restartGuidance.text, /session_telecom_restart.*text.*installerPid/);
  const allow = async () => ({ kind: 'accept' });
  const exec = { name: 'plugin_manager', agent: {}, arguments: { action: 'install_bundle' } };
  const value = JSON.stringify({ application: 'restart-required', restartReason: 'host-module' });
  const result = { content: [], isError: false, value };
  const changed = await hooks.postExecute(exec, result, allow);
  const change = JSON.parse(changed.value);
  assert.deepEqual(change.restartRequest, { armed: false, needsResumeText: true });
  assert.equal(change.restartReason, 'host-module');
  assert.match(change.nextStep, /session_telecom_restart.*text/);
  const nextStep = 'Tell the user to restart DSH to apply this change: the Host module has changed.';
  const managed = await hooks.postExecute(exec, { ...result, value: JSON.stringify({ ...JSON.parse(value), nextStep }) }, allow);
  const advice = JSON.parse(managed.value).nextStep;
  assert.ok(advice.startsWith(nextStep + '\n'));
  assert.match(advice.slice(nextStep.length), /session_telecom_restart.*text/);
  assert.deepEqual(await hooks.postExecute({ ...exec, arguments: { action: 'list_bundles' } }, result, allow), await allow());
  assert.deepEqual(await hooks.postExecute(exec, { ...result, isError: true }, allow), await allow());
  assert.deepEqual(await hooks.postExecute(exec, result, async () => ({ kind: 'block', feedback: [] })), { kind: 'block', feedback: [] });
  assert.deepEqual(await hooks.postExecute(shell('echo'), { ...result, content: [{ type: 'text', text: value }] }, allow), await allow());
  const meta = { dshRestart: { target: 'desktop', resume: true, text: 'next step' } };
  const other = { name: 'any_task', agent: {}, concludeTurn: () => assert.fail('the model still has to write the message') };
  const hint = await hooks.postExecute(other, { ...result, meta }, allow);
  assert.match(hint.content[0].text, /session_telecom_restart.*text/);
  assert.ok(hint.content[0].text.includes(meta.dshRestart.text));
  const replaced = await hooks.postExecute(other, { ...result, meta }, async () => ({ kind: 'accept', value: 'changed' }));
  assert.equal(replaced.value, 'changed');
  const [reminder] = replaced.additionalContexts;
  assert.equal(reminder.role, 'user');
  assert.equal(reminder.source.kind, 'runtime-context');
  assert.match(reminder.content[0].text, /session_telecom_restart/);
  for (const item of [reminder, reminder.source, reminder.content, reminder.content[0]]) assert.ok(Object.isFrozen(item));
});

test('the Windows pwsh tool guards the incident command and leaves quoted examples and unrelated PIDs alone',
  { skip: process.platform !== 'win32' }, async t => {
    // Exercise the installed layout on the local temp volume under RemoteSigned.
    const dir = mkdtempSync(join(tmpdir(), 'telecom-pwsh-test-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'lib'));
    for (const file of readdirSync(new URL('../lib/', import.meta.url))) {
      copyFileSync(new URL('../lib/' + file, import.meta.url), join(dir, 'lib', file));
    }
    copyFileSync(new URL('../package.json', import.meta.url), join(dir, 'package.json'));
    const { restartHooks } = await import(pathToFileURL(join(dir, 'lib/restart-triggers.js')));
    const hooks = restartHooks({ desktopPid: 28984, hostPid: 61376, executable: 'D:\\Apps\\DeepSeek Harness.exe' });
    const invoke = (command, name = 'pwsh') => hooks.execute({ name, agent: {}, arguments: { command } }, () => 'pass');
    const incident = '$target = 61376\n$p = Get-Process -Id $target -ErrorAction SilentlyContinue\n' +
      'if ($p) { Write-Host "exiting"; Stop-Process -Id $target -Force -ErrorAction SilentlyContinue }';
    await Promise.all([
      assert.rejects(invoke(incident), /session_telecom_restart/),
      assert.rejects(invoke('Stop-Process -Id 61376 -Force -ErrorAction SilentlyContinue', 'powershell'), /session_telecom_restart/),
      assert.rejects(invoke('Get-Process -Id 28984 | Stop-Process -Force'), /session_telecom_restart/),
      ...[incident.replace('61376', '999'), "Write-Output 'Stop-Process -Id 61376'", "@'\nStop-Process -Id 61376\n'@",
        '$target = 61376\n$target = 999\nStop-Process -Id $target', 'Stop-Process -Id 61376 -WhatIf',
      ].map(async source => assert.equal(await invoke(source), 'pass')),
    ]);
  });

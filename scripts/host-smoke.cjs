// Run with the real DSH runtime in an isolated, npm-installed test profile.
// Electron distributions: ELECTRON_RUN_AS_NODE=1 <Electron> --expose-internals this-file.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');

async function main() {
  const runtime = process.env.DSH_TEST_RUNTIME;
  const profileDir = process.env.DSH_TEST_PROFILE;
  const testHome = process.env.DSH_TEST_HOME;
  assert.ok(runtime && profileDir && testHome, 'Set DSH_TEST_RUNTIME, DSH_TEST_PROFILE and DSH_TEST_HOME');
  assert.notEqual(path.resolve(testHome).toLowerCase(), path.join(require('node:os').homedir(), '.dsh').toLowerCase(), 'Never test in the user home');
  const relative = path.relative(path.resolve(testHome, 'profiles'), path.resolve(profileDir));
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'Use a profile inside the isolated home');
  process.env.DSH_HOME = testHome;
  process.env.DSH_TELEMETRY_DISABLED = '1';
  const load = pkg => import(pathToFileURL(path.join(runtime, 'node_modules', '@deepseek-ai', pkg, 'lib', 'index.js')).href);
  const boot = await load('dsh-app-boot');
  const { runProfile } = await import(pathToFileURL(path.join(runtime, 'node_modules/@deepseek-ai/dsh/lib/profile-boot.js')).href);
  const installAnchor = path.join(runtime, 'node_modules/@deepseek-ai/dsh/package.json');
  const profile = boot.loadProfileDirectory('dsh', profileDir, installAnchor);
  assert.deepEqual(profile.skippedBundles, [], 'Every profile bundle must load');
  const { ctx, shutdown } = await runProfile({ environment: boot.loadLayeredEnv('dsh'), profile: 'probe', resolvedProfile: { profile, installAnchor }, patchFiles: [], args: ['--no-open', '--port', '0'] });
  try {
    const core = await load('dsh-tools');
    if (core.TOOL_RUNTIME_SCHEDULER !== undefined) {
      assert.equal(typeof ctx.tools[core.TOOL_RUNTIME_SCHEDULER]?.prepare, 'function', 'Tool registry and agent loop must share the same module instance');
    } else {
      assert.equal(typeof ctx.tools.setRoot, 'function', 'The host tool registry must be present');
    }
    for (let retry = 0; retry < 100 && !ctx.tools.get('session_telecom'); retry++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(ctx.tools.get('session_telecom'), 'Model tool must be registered');
    assert.equal(ctx.tools.get('inbox_check'), undefined, 'No mandatory inbox tool from the colliding package');
    const { LlmAdapter, createUserMessage } = await load('dsh-llm');
    const provider = 'telecom-regression', model = 'fixture';
    const targetId = `telecom-regression-${randomUUID()}`;
    const relay = `offline handoff ${randomUUID()}`;
    const plans = new Map();
    class Fixture extends LlmAdapter {
      async listModels() { return [{ id: model, name: model, provider }]; }
      async *stream(options) {
        // Context notices and session snapshots can follow the actual prompt.
        const prompt = options.messages.filter(message => message.role === 'user')
          .flatMap(message => message.content).findLast(block => plans.has(block.text));
        const args = plans.get(prompt?.text)?.shift();
        const block = args
          ? { type: 'tool-call', id: `probe-${randomUUID()}`, name: args.wait ? 'telecom_test_wait' : 'session_telecom', arguments: JSON.stringify(args.wait ? {} : args) }
          : { type: 'text', text: 'test reply ok' };
        yield { type: 'block-end', index: 0, block };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    ctx.llm.registerAdapter([provider], new Fixture());
    // Cold activation must also stay on the offline adapter.
    const selection = ctx.get('agentDefaultModel')?.currentSelection();
    assert.equal(selection?.provider, provider, 'Set agent-default-model to telecom-regression / fixture in the test profile');
    assert.equal(selection.model, model);
    const reports = [];
    for (let n = 0; n < 2; n++) {
      const sessionId = n ? `telecom-regression-${randomUUID()}` : targetId;
      const cwd = path.join(testHome, n ? 'sender' : 'recipient');
      fs.mkdirSync(cwd, { recursive: true });
      const input = `start ${sessionId}`;
      const actions = [{ action: 'list', query: targetId }];
      if (n) actions.push(
        { action: 'read', sessionId: targetId, mode: 'summary' },
        { action: 'send', targetSessionId: targetId, text: relay, expectReply: true },
      );
      plans.set(input, actions.slice());
      const events = [];
      let coldAfterRead = false;
      let resultIndex = 0;
      const release = ctx.on('session/event', (session, event) => {
        if (session.id !== sessionId) return;
        events.push(event);
        if (event.type === 'tool/result' && actions[resultIndex++]?.action === 'read') {
          coldAfterRead = ctx.agents.get(targetId) === undefined;
        }
      });
      const handle = await ctx.agents.create({ sessionId, meta: { cwd }, agentOptions: { provider, model } });
      try {
        if (n) assert.equal(ctx.agents.get(targetId), undefined, 'recipient should be cold');
        handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: input }] }));
        await handle.agent.whenIdle();
        const calls = events.filter(event => event.type === 'tool/call');
        const results = events.filter(event => event.type === 'tool/result');
        const end = events.findLast(event => event.type === 'turn/end');
        assert.equal(calls.length, actions.length, JSON.stringify(events.map(e => ({ type: e.type, ...(e.type === 'turn/end' ? { data: e.data } : {}) }))));
        for (const call of calls) assert.equal(call.data.name, 'session_telecom');
        assert.equal(results.length, actions.length);
        for (const result of results) assert.equal(result.data.message.isError, false, JSON.stringify(result));
        const texts = results.map(result => result.data.message.content[0].text);
        assert.ok(texts[0].includes(targetId), texts[0]);
        if (n) {
          assert.ok(coldAfterRead, 'the cross-project read must leave the recipient cold');
          assert.match(texts[1], /session-(query|persistence)/);
          assert.match(texts[1], /test reply ok/);
          assert.match(texts[2], /messageId=/);
          const recipient = ctx.agents.get(targetId);
          assert.ok(recipient, 'send should resume the recipient');
          await recipient.whenIdle();
          const history = recipient.session.snapshotEvents();
          assert.equal(history.findLast(e => e.type === 'turn/end')?.data.reason.kind, 'completed');
          const received = history.filter(e => e.type === 'user/message' &&
            e.data.content?.some(block => block.text?.includes(relay)));
          assert.equal(received.length, 1, 'deliver exactly once');
          assert.ok(received[0].data.content[0].text.includes(`targetSessionId=${JSON.stringify(sessionId)}`), 'include the correct return route');
        }
        assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end));
        assert.ok(events.some(event => event.type === 'assistant/message' && event.data.message?.content?.some(block => block.text === 'test reply ok')), 'Final assistant reply must be durable');
        reports.push({ sessionId, tool: calls[0].data.name, actions: actions.map(a => a.action), resultIsError: false, turnEnd: end.data.reason.kind });
      } finally { release(); await handle.dispose(); }
    }
    // Hold a real recipient in a cancellable tool. Queue must not interrupt it.
    const waiting = Promise.withResolvers();
    let interrupted = false;
    const remove = ctx.tools.register(core.defineTool({
      name: 'telecom_test_wait', host: 'independent', description: 'Offline waiting fixture', parameters: {},
      output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
      async execute(_, exec) {
        waiting.resolve();
        await new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('Wake timed out')), 8000);
          exec.signal.addEventListener('abort', () => {
            interrupted = true;
            clearTimeout(timer);
            reject(exec.signal.reason);
          }, { once: true });
        });
      },
    }));
    const session = dir => ctx.agents.create({
      sessionId: 'fixture-' + randomUUID(), meta: { cwd: path.join(testHome, dir) }, agentOptions: { provider, model },
    });
    const receiver = await session('recipient');
    const sender = await session('sender');
    const target = receiver.agent;
    try {
      const start = 'block ' + randomUUID();
      plans.set(start, [{ wait: true }]);
      target.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: start }] }));
      await Promise.race([waiting.promise, target.whenIdle().then(() => { throw new Error('Fixture ended before waiting'); })]);
      const send = args => ctx.tools.get('session_telecom').execute(
        { action: 'send', targetSessionId: target.id, ...args },
        { agent: sender.agent, signal: new AbortController().signal },
      );
      const queued = await send({ text: 'after current turn', mode: 'queue' });
      assert.equal(queued.ok, true, JSON.stringify(queued));
      assert.equal(queued.persisted, true);
      assert.equal(interrupted, false);
      assert.equal(target.inbox.nextTurn[0].source.rpcId, queued.requestId);
      const urgent = await send({ text: 'handle urgently', wake: 'tool' });
      assert.equal(urgent.ok, true, JSON.stringify(urgent));
      assert.equal(urgent.wakeFired, true, JSON.stringify(urgent));
      assert.ok(interrupted);
      await target.whenIdle();
      const events = target.session.snapshotEvents();
      const sent = events.filter(e => e.type === 'user/message' && e.data.source?.rpcId).map(e => e.data.source.rpcId);
      assert.deepEqual(sent, [urgent.requestId, queued.requestId]);
      const firstEnd = events.findIndex(e => e.type === 'turn/end');
      assert.equal(events[firstEnd].data.reason.kind, 'completed');
      assert.ok(events.findIndex(e => e.type === 'user/message' && e.data.source?.rpcId === queued.requestId) > firstEnd);
      console.log('BUSY_HOST_PASS: queue durable, steer woke the blocked tool, turn completed, both consumed once');
    } finally { await sender.dispose(); await receiver.dispose(); remove(); }
    const report = { passed: true, runtime, package: 'dsh-session-telecom', sessions: reports, busyQueueAndWake: true, externalModelCalls: 0 };
    console.log('HOST_SMOKE_PASSED', JSON.stringify(report));
    if (process.env.DSH_TEST_REPORT) fs.writeFileSync(process.env.DSH_TEST_REPORT, JSON.stringify(report, null, 2));
  } finally { await shutdown.shutdown(0); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });

// Loaded only by recovery-smoke.mjs inside a disposable Desktop Host.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const { DSH_HOME: home, DSH_TEST_RUNTIME: runtime, TELECOM_CASE: scenario, TELECOM_PHASE: phase } = process.env;
assert.ok(process.connected && basename(home).startsWith('telecom-recovery-'));
assert.equal(process.cwd(), join(home, 'profiles', 'desktop'));
const { LlmAdapter, createUserMessage } = await import(pathToFileURL(join(runtime, 'node_modules', '@deepseek-ai', 'dsh-llm', 'lib', 'index.js')));
const provider = 'telecom-regression', model = 'fixture';
const state = join(process.cwd(), 'state', 'dsh-session-telecom');
const interrupted = join(state, 'interrupted');
const pending = join(state, 'pending.json');
const expected = join(home, 'expected.json');
const handoff = '验证安装结果\n继续原任务。';
const markers = () => existsSync(interrupted) ? readdirSync(interrupted).filter(f => f.endsWith('.json')) : [];
const working = Promise.withResolvers();
let calls = 0;

class Fixture extends LlmAdapter {
  async listModels() { return [{ id: model, name: model, provider }]; }
  async *stream() {
    calls++;
    if (phase === 'interrupt' && scenario !== 'planned') {
      working.resolve();
      await new Promise(() => {});
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'offline test' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

export const name = 'telecom-recovery-probe';
export const inject = ['llm', 'agents', 'sessions', 'tools', 'systemPrompt', 'sessionController', 'agentDefaultModel'];
export function apply(ctx) {
  ctx.llm.registerAdapter([provider], new Fixture());
  setTimeout(() => check(ctx).then(detail => {
    process.send({ type: 'telecom-test', ok: true, detail }, () => {
      // Emulate a crash without running Cordis disposal in this isolated process.
      if (phase === 'interrupt') process.exit(0);
    });
  }).catch(error => process.send({ type: 'telecom-test', error: error.stack })), 1300);
}

async function check(ctx) {
  assert.ok(ctx.tools.get('session_telecom'));
  assert.ok(ctx.tools.get('session_telecom_restart'), 'restart tool must register even when prompt ordering changes');
  const prompt = await ctx.systemPrompt.assemble();
  const guidance = prompt.sections.filter(s => s.name === 'tool:session-telecom-restart');
  assert.equal(guidance.length, 1, 'one restart section in the host prompt');
  assert.ok(Number.isFinite(guidance[0].order));
  assert.match(guidance[0].text, /session_telecom_restart/);
  const official = ctx.get('sessionAutoResume');
  assert.equal(!!official, scenario !== 'standalone');
  if (phase === 'interrupt') {
    assert.equal(ctx.agentDefaultModel.currentSelection().provider, provider);
    const sessionId = randomUUID();
    const { agent } = await ctx.agents.create({ sessionId, meta: { cwd: home }, agentOptions: { provider, model } });
    agent.model.select({ provider, model });
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] }));
    if (scenario === 'planned') await agent.whenIdle();
    else await working.promise;
    assert.ok(await ctx.sessions.flush(agent.session));
    await delay(400);
    assert.equal(markers().length, official ? 0 : 1, 'only the owner should mark a running turn');
    writeFileSync(expected, JSON.stringify({ sessionId }));
    if (official) {
      // Also exercise a collision between a planned handoff and an unexpected exit.
      mkdirSync(state, { recursive: true });
      const start = agent.session.snapshotEvents().findLast(e => e.type === 'turn/start');
      writeFileSync(pending, JSON.stringify({
        version: 1, sessionId, origin: 'previous-host', requestId: randomUUID(), afterSeq: start.seq, text: handoff,
        selection: { provider, model, reasoningEffort: null },
      }));
    }
    return { calls, markedByTelecom: markers().length };
  }
  const { sessionId } = JSON.parse(readFileSync(expected, 'utf8'));
  if (phase === 'reopen' || scenario === 'off') {
    assert.equal(calls, 0);
    assert.equal(markers().length, 0);
    assert.ok(!existsSync(pending));
    if (scenario === 'off') {
      const failure = JSON.parse(readFileSync(join(state, 'last-failure.json'), 'utf8'));
      assert.equal(failure.sessionId, sessionId);
      assert.equal(failure.text, handoff, 'preserve the handoff without overriding official off');
    }
    return { calls };
  }
  if (scenario === 'ask') {
    assert.equal(calls, 0, 'honour the official confirmation');
    official.decide({ resume: [sessionId], dismiss: [] });
  }
  for (let i = 0; i < 55 && !calls; i++) await delay(100);
  const agent = ctx.agents.get(sessionId);
  assert.ok(agent, 'session was not restored');
  await agent.whenIdle();
  await delay(350);
  const events = agent.session.snapshotEvents();
  const input = events.filter(e => e.type === 'user/message' && ['user', 'session-auto-resume'].includes(e.data.source?.kind));
  assert.equal(calls, 1, 'exactly one model call');
  assert.equal(input.length, 2, 'one opening message and one continuation');
  assert.equal(events.filter(e => e.type === 'turn/start').length, 2);
  assert.equal(events.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed');
  assert.equal(input[1].data.source.kind, ['native', 'ask'].includes(scenario) ? 'session-auto-resume' : 'user');
  if (scenario === 'planned') assert.equal(input[1].data.content[0].text, handoff);
  assert.equal(markers().length, 0);
  assert.ok(!existsSync(pending));
  return { calls, source: input[1].data.source.kind };
}

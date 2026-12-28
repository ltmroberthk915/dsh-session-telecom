import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerSessionTelecomTool } from '../lib/tool.js';

const flush = () => new Promise(resolve => setImmediate(resolve));
function context() {
  const registrations = [];
  const cleanups = [];
  const warnings = [];
  let removed = 0;
  const tools = { register(tool) { registrations.push(tool); return () => removed++; } };
  const ctx = {
    get: key => key === 'tools' ? tools : undefined,
    effect: fn => { const release = fn(); cleanups.push(release); },
    inject: (_names, fn) => fn(ctx),
  };
  return { ctx, registrations, warnings, get removed() { return removed; }, stop: () => cleanups.forEach(fn => fn()), warn: error => warnings.push(error) };
}
test('helper import is lazy and missing host API does not throw from registration', async () => {
  const c = context();
  assert.equal(registerSessionTelecomTool(c.ctx, { ctx: c.ctx }, undefined, {
    loadTools: async () => { throw new Error('host API unavailable'); }, onWarn: c.warn,
  }), true);
  await flush();
  assert.equal(c.registrations.length, 0);
  assert.match(c.warnings[0].message, /host API unavailable/);
  c.stop();
});
test('disposing while the helper loads prevents late registration', async () => {
  const c = context();
  const deferred = Promise.withResolvers();
  registerSessionTelecomTool(c.ctx, { ctx: c.ctx }, undefined, { loadTools: () => deferred.promise, onWarn: c.warn });
  c.stop();
  deferred.resolve({ defineTool: options => options });
  await flush();
  assert.equal(c.registrations.length, 0);
  assert.equal(c.warnings.length, 0);
});
test('available helper registers the new tool and disposal removes it', async () => {
  const c = context();
  registerSessionTelecomTool(c.ctx, { ctx: c.ctx }, undefined, { loadTools: async () => ({ defineTool: options => options }), onWarn: c.warn });
  await flush();
  assert.equal(c.registrations.length, 1);
  assert.equal(c.registrations[0].name, 'session_telecom');
  c.stop();
  assert.equal(c.removed, 1);
});
test('incompatible host helper disables only the model tool', async () => {
  const c = context();
  registerSessionTelecomTool(c.ctx, { ctx: c.ctx }, undefined, { loadTools: async () => ({}), onWarn: c.warn });
  await flush();
  assert.equal(c.registrations.length, 0);
  assert.match(c.warnings[0].message, /defineTool/);
});

test('both tools are removed exactly once, including partial installation failures', () => {
  const c = context();
  registerSessionTelecomTool(c.ctx, { ctx: c.ctx, restart: {} }, spec => spec, { onWarn: c.warn });
  assert.deepEqual(c.registrations.map(tool => tool.name), ['session_telecom', 'session_telecom_restart']);
  c.stop();
  c.stop();
  assert.equal(c.removed, 2);
  assert.deepEqual(c.warnings, []);

  const failed = context();
  registerSessionTelecomTool(failed.ctx, { ctx: failed.ctx, restart: {} }, spec => {
    if (spec.name === 'session_telecom_restart') throw new Error('invalid restart schema');
    return spec;
  }, { onWarn: failed.warn });
  assert.match(failed.warnings[0].message, /invalid restart schema/);
  assert.equal(failed.registrations[0].name, 'session_telecom');
  assert.equal(failed.removed, 0);
  failed.stop();
  assert.equal(failed.removed, 1);
});

test('registered tool uses configured delivery and never substitutes a guessed caller', async () => {
  const c = context();
  const wake = {};
  const signal = new AbortController().signal;
  const toolkit = {
    ctx: c.ctx, wake,
    async deliver(scope, payload, options) {
      assert.equal(scope, c.ctx);
      assert.equal(payload.senderSessionId, null);
      assert.equal(payload.senderPrefix, false);
      assert.equal(options.signal, signal);
      assert.equal(options.wakeRegistry, wake);
      return { delivered: true, live: true, messageId: 'only-route' };
    },
    sendMessage() { assert.fail('no UI caller fallback'); },
  };
  registerSessionTelecomTool(c.ctx, toolkit, spec => spec, { senderPrefix: false });
  const receipt = await c.registrations[0].execute({ action: 'send', targetSessionId: 'target', text: 'test' }, { signal });
  assert.equal(receipt.messageId, 'only-route');
  c.stop();
});

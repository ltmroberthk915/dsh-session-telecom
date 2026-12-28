// Exercise the real 0.4 compiler and output validator without starting a Host.
// Point DSH_KERNEL_ROOT at the corresponding node_modules (Electron for app.asar).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createSessionTelecomTool, createRestartTool, registerSessionTelecomTool } from '../lib/tool.js';

const root = process.env.DSH_KERNEL_ROOT ?? join(homedir(), '.dsh', 'profiles', 'node_modules');
const dir = join(root, '@deepseek-ai', 'dsh-tools');
const manifest = join(dir, 'package.json');
const version = existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8')).version;
const supported = version === '0.4.0-rc.1';
if (process.env.DSH_KERNEL_ROOT) assert.equal(version, '0.4.0-rc.1', 'DSH_KERNEL_ROOT 必须指向 0.4.0-rc.1 的 node_modules');
const { defineTool, validateJsonSchemaValue, projectToolSchema } = supported
  ? await import(pathToFileURL(join(dir, 'lib', 'index.js')).href) : {};
const hostTest = (name, fn) => test(name, { skip: supported ? false : 'Set DSH_KERNEL_ROOT to DSH 0.4.0-rc.1 node_modules' }, fn);

function fixtureTool() {
  const session = {
    header: { id: 's-read', cwd: 'fixture-workspace' },
    snapshotEvents: () => [{ type: 'assistant/message', seq: 0, time: 1, data: { message: { content: [{ type: 'text', text: 'handoff fixture' }] } } }],
  };
  return createSessionTelecomTool({
    toolkit: { ctx: { sessions: { get: id => id === session.header.id ? session : undefined } } },
    defineTool,
    createRegistry: () => ({
      list: async () => ({
        sessions: [{ id: 's-self', title: '本会话', updatedAt: 2, live: true, tokens: 4500, billableTokens: 1000, cacheHitRate: 0.75, contextLoad: 0.2 }],
        costTotals: { tokens: 4500, billableTokens: 1000, cacheHitRate: 0.75, sessionsWithUsage: 1 },
      }),
    }),
    deliver: async () => ({
      delivered: true, live: false, wake: 'tool', wakeArmed: true, wakeFired: false,
      persisted: false, messageId: 'msg', requestId: 'req', senderSessionId: 's-self',
    }),
  });
}

async function check(tool, args, exec = {}) {
  const value = await tool.execute(args, exec);
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value), []);
  assert.equal(JSON.stringify(value).includes('null'), false);
  const content = tool.output.render(args, value);
  // Host post-execute consumers call content.some() before any finalization.
  assert.ok(Array.isArray(content));
  assert.ok(content.length && content.every(block => block.type === 'text' && typeof block.text === 'string'));
  return { value, text: content.map(block => block.text).join('') };
}

hostTest('0.4 defineTool validates every structured result and renders text blocks directly', async () => {
  const tool = fixtureTool();
  assert.equal(tool.name, 'session_telecom');
  assert.equal(tool.finalizeContent, undefined);
  const list = await check(tool, {}, { agent: { session: { header: { id: 's-self' } } } });
  assert.equal(list.value.sessions[0].isSelf, true);
  assert.match(list.text, /s-self/);
  for (const action of ['read', 'peek']) {
    const read = await check(tool, { action, sessionId: 's-read' });
    assert.equal(read.value.ok, true);
    assert.match(read.text, /handoff fixture/);
  }
  const sent = await check(tool, { action: 'send', targetSessionId: 's-read', text: '测试', wake: 'tool' });
  assert.equal(sent.value.delivered, true);
  assert.match(sent.text, /messageId=msg/);
  const error = await check(tool, { action: 'send' });
  assert.equal(error.value.error.code, 'bad-request');
  await assert.rejects(() => tool.execute({ action: 'nope' }, {}), { code: 'INVALID_ARGS' });
});

hostTest('0.4 keeps the projected tool descriptions and parameter schemas compact', () => {
  const tools = [fixtureTool(), createRestartTool(defineTool, {})];
  const projection = tools.map(tool => projectToolSchema(tool, true));
  assert.deepEqual(projection.map(tool => tool.name), ['session_telecom', 'session_telecom_restart']);
  assert.ok(JSON.stringify(projection).length < 1600);
  assert.ok(JSON.stringify(tools[0].output.schema).length < 2100);
  assert.deepEqual(projection[1].parameters.required, ['text']);
  assert.equal(projection[1].parameters.properties.installerPid.type, 'integer');
});

hostTest('0.4 restart checks required handoff text and forwards installerPid before concluding', async () => {
  let concluded = 0;
  const exec = { concludeTurn: () => concluded++ };
  const tool = createRestartTool(defineTool, {
    request: async (caller, text, pid) => {
      assert.equal(caller, exec);
      assert.equal(text, '验证新版本');
      assert.equal(pid, 7123);
      return 'restart-request';
    },
  });
  await assert.rejects(() => tool.execute({ installerPid: 7123 }, exec), { code: 'INVALID_ARGS' });
  assert.equal(concluded, 0);
  const { value, text } = await check(tool, { text: '验证新版本', installerPid: 7123 }, exec);
  assert.deepEqual(value, { armed: true, requestId: 'restart-request' });
  assert.match(text, /安装成功/);
  assert.equal(concluded, 1);
});

hostTest('注册路径透传成本上限', async () => {
  let captured;
  const ctx = {
    inject: (_names, callback) => callback({
      effect: fn => fn(),
      tools: { register(tool) { captured = tool; return () => {}; } },
    }),
  };
  assert.equal(registerSessionTelecomTool(ctx, { ctx: {} }, defineTool, { maxTextBytes: 128, listLimit: 3 }), true);
  assert.equal(captured.name, 'session_telecom');
  assert.match(captured.parameters.properties.limit.description, /默认 3/);
  const { value } = await check(captured, { action: 'send', targetSessionId: 's-x', text: 'x'.repeat(200) });
  assert.equal(value.ok, false);
  assert.match(value.error.message, /exceeds 128 bytes/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSessionTelecomTool } from '../lib/tool.js';
import { createSessionRegistry } from '../lib/session-registry.js';
import { ToolkitError } from '../lib/errors.js';

// Schema compilation and validation use the real host in host-tool-schema.test.mjs.
function fakeDefineTool(options) {
  return { ...options, render: options.output.render };
}

function renderText(tool, args, value) {
  const blocks = tool.render(args, value);
  if (!Array.isArray(blocks)) throw new Error(`output.render 必须返回块数组，实际是 ${typeof blocks}`);
  return blocks.map((block) => (typeof block?.text === 'string' ? block.text : '')).join('');
}

/** 造一个 ctx：会话清单走 createSessionRegistry 的真实代码路径。 */
function makeCtx({ sessions = [], titles = {}, listMetadata = {}, usage = {}, pressure = {} } = {}) {
  const liveById = new Map(sessions.map((session) => [session.id, session]));
  return {
    sessions: {
      list: () => [...liveById.values()],
      get: (id) => liveById.get(id),
      flush: async () => {},
    },
    agents: { get: () => undefined, resume: async () => { throw new Error('不该走到 resume'); } },
    sessionQuery: {
      async listSessions() {
        return sessions.map((session) => ({ header: session.header, live: true, persisted: true }));
      },
    },
    sessionProjections: {
      getProjections(session, keys) {
        const values = {};
        if (keys === undefined || keys.includes('title')) values.title = titles[session.id] ?? null;
        if (keys === undefined || keys.includes('sessionListMetadata')) {
          values.sessionListMetadata = listMetadata[session.id] ?? { blank: false, lastPromptAt: 1 };
        }
        if (usage[session.id] !== undefined) values.tokenUsage = usage[session.id];
        if (pressure[session.id] !== undefined) values.contextPressure = pressure[session.id];
        return { asOfSeq: session.seq, values };
      },
    },
    get(name) { return this[name]; },
  };
}

function makeSession(id, { cwd = 'D:\\BuyKey\\ws', createdAt = 1 } = {}) {
  return { id, header: { version: 4, id, createdAt, cwd }, seq: 2 };
}

/** 造工具：ctx 决定清单来源，deliver 决定投递行为。 */
function makeTool({ ctx, deliver, maxTextBytes, listLimit, senderPrefix } = {}) {
  const toolkit = { ctx: ctx ?? makeCtx() };
  return createSessionTelecomTool({
    toolkit,
    defineTool: fakeDefineTool,
    createRegistry: createSessionRegistry,
    deliver: deliver ?? (async () => ({ delivered: true, live: true })),
    ...(maxTextBytes === undefined ? {} : { maxTextBytes }),
    ...(listLimit === undefined ? {} : { listLimit }),
    ...(senderPrefix === undefined ? {} : { senderPrefix }),
  });
}

/** 工具执行上下文：只给 exec.agent（真实调用者）。 */
function execFor(sessionId) {
  return sessionId === undefined ? {} : { agent: { session: { header: { id: sessionId } } } };
}

test('工具定义：名字、参数枚举、render 都在', async () => {
  const tool = makeTool();
  assert.equal(tool.name, 'session_telecom');
  assert.deepEqual(tool.parameters.action.enum, ['list', 'send', 'read', 'peek']);
  assert.equal(typeof tool.render, 'function');
  assert.match(tool.description, /其他 DSH 会话|会话通信/);
  // 反"消息风暴"纪律必须在描述里：对端不必回执、不必翻日志核对身份
  assert.match(tool.description, /不要把回执再投回去|消息风暴/);
});

test('list：返回会话清单 + 花费汇总，isSelf 按 exec.agent 标出', async () => {
  const ctx = makeCtx({
    sessions: [makeSession('s-self', { createdAt: 10 }), makeSession('s-other', { createdAt: 20 })],
    titles: { 's-self': '本会话', 's-other': '别的会话' },
    usage: {
      's-other': {
        totals: { uncachedInputTokens: 1000, outputTokens: 500, cacheReadTokens: 3000, cacheWriteTokens: 0 },
        last: null,
      },
    },
    pressure: { 's-other': { pressureTokens: 90000, contextWindow: 100000, surfaceTokens: 1 } },
  });
  const tool = makeTool({ ctx });
  const value = await tool.execute({ action: 'list' }, execFor('s-self'));

  assert.equal(value.ok, true);
  assert.equal(value.action, 'list');
  const ids = value.sessions.map((row) => row.id);
  assert.deepEqual(ids, ['s-other', 's-self'], '按 updatedAt 倒序');
  const self = value.sessions.find((row) => row.id === 's-self');
  const other = value.sessions.find((row) => row.id === 's-other');
  assert.equal(self.isSelf, true);
  assert.equal(other.isSelf, false);
  assert.equal(other.tokens, '4.5k', '4500 → 4.5k');
  assert.equal(other.cacheHitRate, 0.75);
  assert.equal(other.contextLoad, 0.9);
  assert.equal(value.totals.tokens, '4.5k');
  assert.equal(value.totals.sessionsWithUsage, 1);

  const rendered = renderText(tool, { action: 'list' }, value);
  assert.match(rendered, /s-other/);
  assert.match(rendered, /缓存75%/);
  assert.match(rendered, /合计计费估算 1\.5k tok/);
  assert.match(rendered, /缓存命中率不含缓存写入/);
});

test('list：query 过滤（标题或 id）与 limit 生效', async () => {
  const ctx = makeCtx({
    sessions: [makeSession('s-a', { createdAt: 30 }), makeSession('s-b', { createdAt: 20 }), makeSession('s-c', { createdAt: 10 })],
    titles: { 's-a': '银行题库', 's-b': '笔记', 's-c': '银行笔试' },
  });
  const tool = makeTool({ ctx });
  const filtered = await tool.execute({ action: 'list', query: '银行' }, execFor('s-a'));
  assert.deepEqual(filtered.sessions.map((row) => row.id), ['s-a', 's-c']);
  const limited = await tool.execute({ action: 'list', limit: 1 }, execFor('s-a'));
  assert.deepEqual(limited.sessions.map((row) => row.id), ['s-a']);
  const byId = await tool.execute({ action: 'list', query: 's-b' }, execFor('s-a'));
  assert.deepEqual(byId.sessions.map((row) => row.id), ['s-b']);
});

test('send：发信方取自 exec.agent，投递参数逐字透传（含 mode 归一）', async () => {
  const seen = [];
  const tool = makeTool({
    deliver: async (ctx, payload) => {
      seen.push(payload);
      return { delivered: true, live: false };
    },
  });
  const value = await tool.execute(
    { action: 'send', targetSessionId: 's-target', text: '  你好  ', mode: 'steer' },
    execFor('s-caller'),
  );
  assert.equal(value.ok, true);
  assert.equal(value.delivered, true);
  assert.equal(value.resumed, true, 'live=false → resumed=true（目标原本是冷的）');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].senderSessionId, 's-caller', '发信方必须是真实调用者');
  assert.equal(seen[0].targetSessionId, 's-target');
  // 署名由**投递层**统一加，所以工具这一层交出去的是原始正文（去掉首尾空白），
  // 并且把署名开关透传给投递层 —— 避免两层各加一行署名。
  assert.equal(seen[0].text, '你好', '文本要去掉首尾空白，署名不在这一层加');
  assert.equal(seen[0].mode, 'steer');
  assert.equal(seen[0].senderPrefix, undefined, '默认不覆写开关（投递层默认开）');
  assert.match(renderText(tool, { action: 'send' }, value), /已投递给/, '回执要短：一行、不重复目标 id');

  // 不传 mode：默认就是直接投递（steer），对齐内核 send_message 的交互规则。
  await tool.execute({ action: 'send', targetSessionId: 's-target', text: '默认' }, execFor('s-caller'));
  assert.equal(seen[1].mode, 'steer', '不传 mode 时默认 steer（不是 queue）');

  // wake 透传：工具层负责把决定交给投递层，默认不传 = 不打断。
  await tool.execute({ action: 'send', targetSessionId: 's-target', text: '急件', wake: 'tool' }, execFor('s-caller'));
  assert.equal(seen[2].wake, 'tool', 'wake 必须透传到投递层');
});

test('send：署名开关在工具层透传给投递层（senderPrefix:false）', async () => {
  const seen = [];
  const tool = makeTool({
    senderPrefix: false,
    deliver: async (ctx, payload) => {
      seen.push(payload);
      return { delivered: true, live: true };
    },
  });
  await tool.execute({ action: 'send', targetSessionId: 's-t', text: '你好' }, execFor('s-caller'));
  assert.equal(seen[0].senderPrefix, false, '配了就要透传，否则外面关了也不生效');
});

test('send：拿不到 exec.agent 时不带发信方（绝不猜一个）', async () => {
  const seen = [];
  const tool = makeTool({
    deliver: async (ctx, payload) => {
      seen.push(payload);
      return { delivered: true, live: true };
    },
  });
  const value = await tool.execute({ action: 'send', targetSessionId: 's-t', text: 'hi' }, {});
  assert.equal(value.ok, true);
  assert.equal(seen[0].senderSessionId, null);
  assert.equal('senderSessionId' in value, false, '工具输出里也不出现伪造身份');
});

test('成本上限可注入：maxTextBytes / listLimit 真的生效（不用改代码）', async () => {
  // 1) 收紧文本上限 → 原本能过的长度现在被拒，且错误里报的是**配置后的**数字
  const strict = makeTool({ maxTextBytes: 64 });
  const tooLong = await strict.execute({ action: 'send', targetSessionId: 's-x', text: 'x'.repeat(80) }, execFor('s-me'));
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error.message, /exceeds 64 bytes/, '报错要给出实际生效的上限');

  // 关掉署名后 60 字节正文应当刚好过
  const justRight = makeTool({ maxTextBytes: 64, senderPrefix: false, deliver: async () => ({ delivered: true, live: true }) });
  const ok = await justRight.execute({ action: 'send', targetSessionId: 's-x', text: 'x'.repeat(60) }, execFor('s-me'));
  assert.equal(ok.ok, true);

  // 2) 收紧清单条数 → 默认返回条数变少（参数描述里也应反映新默认值）
  const sessions = [makeSession('s-1', { createdAt: 30 }), makeSession('s-2', { createdAt: 20 }), makeSession('s-3', { createdAt: 10 })];
  const ctx = makeCtx({
    sessions,
    listMetadata: {
      's-1': { blank: false, lastPromptAt: 30 },
      's-2': { blank: false, lastPromptAt: 20 },
      's-3': { blank: false, lastPromptAt: 10 },
    },
  });
  const limited = makeTool({ ctx, listLimit: 2 });
  const listed = await limited.execute({ action: 'list' }, execFor('s-1'));
  assert.equal(listed.sessions.length, 2, 'listLimit=2 时默认只回 2 条');
  assert.match(limited.parameters.limit.description, /默认 2/, '参数描述要反映配置后的默认值');

  // 3) 无显式配置时使用精简默认值
  const normal = makeTool({ ctx });
  assert.equal((await normal.execute({ action: 'list' }, execFor('s-1'))).sessions.length, 3);
  assert.match(normal.parameters.limit.description, /默认 8/);
});

test('send：参数校验（缺目标 / 缺文本 / 超长）都是结构化错误，不是异常', async () => {
  const tool = makeTool();
  const missingTarget = await tool.execute({ action: 'send', text: 'hi' }, execFor('s-me'));
  assert.equal(missingTarget.ok, false);
  assert.equal(missingTarget.error.code, 'bad-request');
  assert.match(missingTarget.error.message, /targetSessionId is required/);

  const missingText = await tool.execute({ action: 'send', targetSessionId: 's-x' }, execFor('s-me'));
  assert.equal(missingText.ok, false);
  assert.equal(missingText.error.code, 'bad-request');

  const tooLong = await tool.execute(
    { action: 'send', targetSessionId: 's-x', text: 'x'.repeat(33 * 1024) },
    execFor('s-me'),
  );
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error.message, /exceeds/);
});

test('send：投递失败（目标不存在）→ ok:false + 原始 code，且不抛', async () => {
  const tool = makeTool({
    deliver: async () => {
      throw new ToolkitError('session/not-found', 'session "s-ghost" not found', { sessionId: 's-ghost' });
    },
  });
  const value = await tool.execute({ action: 'send', targetSessionId: 's-ghost', text: 'hi' }, execFor('s-me'));
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'session/not-found');
  assert.match(renderText(tool, { action: 'send' }, value), /session\/not-found/);
});

test('send：仅取目标标题，不为回执再枚举所有会话', async () => {
  const ctx = makeCtx({
    sessions: [makeSession('s-caller', { createdAt: 5 }), makeSession('s-target', { createdAt: 9 })],
    titles: { 's-target': '收件会话' },
  });
  let lists = 0;
  ctx.sessionQuery.listSessions = async () => { lists++; return []; };
  const tool = makeTool({ ctx, deliver: async () => ({ delivered: true, live: true }) });
  const value = await tool.execute({ action: 'send', targetSessionId: 's-target', text: 'hi' }, execFor('s-caller'));
  assert.equal(lists, 0);
  assert.equal(value.targetTitle, '收件会话');
  assert.match(renderText(tool, { action: 'send' }, value), /收件会话/);
});

test('default list is short, keeps exact IDs and usage, and filters before applying the limit', async () => {
  const cwd = 'E:\\跨项目\\很长的目录名';
  const sessions = Array.from({ length: 20 }, (_, i) => makeSession(`id-${i}`, { cwd, createdAt: 20 - i }));
  const title = '🧪'.repeat(70);
  const preview = '交接'.repeat(50);
  for (const session of sessions) {
    session.snapshotEvents = () => [{ type: 'assistant/message', time: 1, data: { message: { content: [{ type: 'text', text: preview }] } } }];
  }
  const titles = Object.fromEntries(sessions.map(session => [session.id, title]));
  const tool = makeTool({ ctx: makeCtx({ sessions, titles }) });
  const value = await tool.execute({}, execFor('id-0'));
  assert.equal(value.sessions.length, 8);
  assert.equal(value.sessions[0].title, title);
  assert.equal(value.sessions[0].lastAssistantPreview, preview);
  const text = renderText(tool, {}, value);
  assert.equal(text.split(cwd).length, 2);
  assert.doesNotMatch(text, /[\uD800-\uDFFF]/u);
  assert.ok(text.length < 1550);
  assert.match(text, /交接/);
  assert.doesNotMatch(text, /id-8/);
  assert.equal((await tool.execute({ limit: 20 }, {})).sessions.length, 20);
  assert.equal((await tool.execute({ query: 'ID-19' }, {})).sessions[0].id, 'id-19');
  const missing = { query: 'never-here' };
  assert.match(renderText(tool, missing, await tool.execute(missing, {})), /停止查找.*委派/);
});

test('send forwards queue and tool wake requests but never sends a read-mode request', async () => {
  const calls = [];
  const tool = makeTool({ deliver: async (_ctx, payload) => {
    calls.push(payload);
    return { delivered: true, live: true, wake: payload.wake, wakeFired: payload.wake === 'tool' };
  } });
  const args = { action: 'send', targetSessionId: 'other', text: '回信' };
  await tool.execute({ ...args, mode: 'queue' }, execFor('caller'));
  assert.equal(calls[0].mode, 'queue');
  const reply = await tool.execute({ ...args, wake: 'tool', expectReply: true }, execFor('caller'));
  assert.match(renderText(tool, args, reply), /请求取消/);
  assert.equal(calls[1].expectReply, true);
  assert.equal((await tool.execute({ ...args, mode: 'raw' }, execFor('caller'))).error.code, 'bad-request');
  assert.equal(calls.length, 2);
});

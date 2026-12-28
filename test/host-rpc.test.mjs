// Offline Desktop/Web RPC contract and delivery tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  apply,
  createSessionTelecom,
  createSessionRegistry,
  deliverToSession,
  detectProfile,
  envSelfSessionId,
  inject,
  name,
  SESSION_TELECOM_ENDPOINTS,
  SESSION_TELECOM_ERROR_CODES,
  SESSION_TELECOM_RPC_CHANNEL,
} from '../lib/index.js';
import { SESSION_TELECOM_SEND_MODES } from '../lib/api.js';
import { attributionLine } from '../lib/deliver.js';
import { endpointFromPath, sessionTelecomFetchHandler, toDisposer } from '../lib/web-rpc.js';
import { toWireError } from '../lib/errors.js';

const CHANNEL = SESSION_TELECOM_RPC_CHANNEL;
const ENDPOINTS = SESSION_TELECOM_ENDPOINTS;
const CHANNEL_URL = `http://127.0.0.1:19387${CHANNEL}`;

/**
 * 建 toolkit 的统一入口：**默认 `env: {}`**。
 * 插件在宿主里要读 process.env 兜底（DSH_PROFILE / DSH_SESSION_ID），
 * 但测试进程本身就跑在一个 DSH 会话里（DSH_PROFILE=desktop、DSH_SESSION_ID=session-…），
 * 不隔离的话断言会随"在哪个会话里跑测试"漂移。
 */
function makeToolkit(ctx, options = {}) {
  return createSessionTelecom(ctx, { env: {}, ...options });
}

function makeFakeSession({ id, createdAt, cwd = 'D:\\BuyKey\\ws', seq = 1, origin, parentSession }) {
  const header = { version: 4, id, createdAt, isSeeded: false };
  if (typeof cwd === 'string') header.cwd = cwd;
  if (origin !== undefined) header.origin = origin;
  if (parentSession !== undefined) header.parentSession = parentSession;
  return {
    id,
    header,
    seq,
    log: [],
    flushCount: 0,
    append(type, data, options) {
      const event = { seq: this.log.length, time: Date.now(), type, data, ...(options === undefined ? {} : { options }) };
      this.log.push(event);
      this.seq = this.log.length;
      return event;
    },
    snapshotEvents(fromSeq = 0) {
      return this.log.slice(fromSeq);
    },
  };
}

function makeFakeAgent(session, { status = 'idle' } = {}) {
  const calls = [];
  return {
    id: session.id, session, status, calls, inbox: { nextStep: [], nextTurn: [] },
    steer: m => calls.push(['steer', m]), followup: m => calls.push(['followup', m]),
  };
}

function makeCtx({
  sessions = [],
  agents = [],
  records,
  workspaces = [],
  archived = [],
  titles = {},
  listMetadata = {},
  usage = {},
  pressure = {},
  /** 只用于"发信方存在性"判定的额外会话 id（不必是 live 会话）。 */
  knownSenderIds = [],
  desktop = false,
  webServer,
  connection,
  autoFlush = true,
  sessionController,
} = {}) {
  const liveById = new Map(sessions.map((session) => [session.id, session]));
  const agentById = new Map(agents.map((agent) => [agent.id, agent]));
  const sessionQuery = {
    listCalls: 0,
    async listSessions() {
      sessionQuery.listCalls++;
      return (records ?? sessions.map((session) => ({ header: session.header, live: true, persisted: true })))
        // live 由 sessions 表真实决定，不信 records 里写死的值（stub 的自洽性）
        .map((record) => ({ header: record.header, live: liveById.has(record.header?.id), persisted: record.persisted }));
    },
    async observeSession(id) {
      const session = liveById.get(id);
      if (!session) throw new Error('no session');
      return { header: session.header, events: session.snapshotEvents() };
    },
  };

  const ctx = {
    sessionController,
    sessionPersistence: {
      async stat(id) {
        if (knownSenderIds.includes(id)) return { header: { id } };
        return records?.find(record => record.header.id === id);
      },
    },
    sessions: {
      list: () => [...liveById.values()],
      get: (id) => liveById.get(id),
      async flush(session) {
        session.flushCount++;
        return autoFlush;
      },
      register(id, session) {
        liveById.set(id, session);
        return session;
      },
    },
    agents: {
      get: (id) => agentById.get(id),
      register(agent) {
        agentById.set(agent.id, agent);
        return agent;
      },
      async resume(options) {
        ctx.agents.resumeCalls.push(options);
        throw new Error('direct resume is forbidden');
      },
      resumeCalls: [],
    },
    sessionQuery,
    sessionProjections: {
      getProjections(session, keys) {
        const values = {};
        if (keys === undefined || keys.includes('title')) values.title = titles[session.id] ?? null;
        if (keys === undefined || keys.includes('sessionListMetadata')) {
          // 与真实投影一致：init 状态就是 blank:true（api-session-controller:1840），
          // 只有出现过 turn/start 才会翻成 false。没给 metadata 的会话＝从没跑过。
          values.sessionListMetadata = listMetadata[session.id] ?? { blank: true, lastPromptAt: null };
        }
        // token-meter 的两个投影（dsh-token-meter/lib/types/usage-projection.js:87 / :121）：
        // 只在调用方真的喂了数据时出现，模拟"token-meter 未装载"的场景。
        if (usage[session.id] !== undefined) values.tokenUsage = usage[session.id];
        if (pressure[session.id] !== undefined) values.contextPressure = pressure[session.id];
        return { asOfSeq: session.seq, values };
      },
    },
    get(name) {
      if (name === 'sessionQuery') return sessionQuery;
      if (name === 'profileContext') return desktop ? { name: 'desktop' } : undefined;
      return ctx[name];
    },
    logger: () => ({ info() {}, warn() {}, error() {} }),
    effects: [],
    disposers: [],
    effect(callback) {
      ctx.effects.push(callback);
      const disposer = callback();
      ctx.disposers.push(typeof disposer === 'function' ? disposer : () => {});
      return () => {};
    },
  };
  if (webServer !== undefined) ctx.webServer = webServer;
  if (connection !== undefined) ctx.connection = connection;
  ctx.workspaceRegistry = {
    list: () => workspaces,
    archivedSessionIds: archived,
  };
  return ctx;
}

/** 假 sessionController：只记录 prompt 入参，可按需抛错。 */
function makeFakeSessionController({ onPrompt } = {}) {
  const controller = {
    calls: [],
    async prompt(request, signal) {
      controller.calls.push({ request, signal });
      if (typeof onPrompt === 'function') return onPrompt(request, signal);
      return { accepted: true };
    },
  };
  return controller;
}

/** 让 sessionController.prompt 抛一个带内核 code 的 RemoteError 形状错误。 */
function controllerThrowing(code, message) {
  return makeFakeSessionController({
    onPrompt() {
      const error = new Error(message ?? `kernel rejected: ${code}`);
      error.code = code;
      error.details = { reason: 'from-kernel' };
      throw error;
    },
  });
}

/** 直接调 fetch handler，省掉 node:http 桥。body 为 undefined 时不带请求体。 */
function post(handler, endpoint, body, { headers = {}, url } = {}) {
  const target = url ?? `${CHANNEL_URL}/${endpoint}`;
  const init = { method: 'POST', headers: { 'content-type': 'application/json', host: '127.0.0.1:19387', ...headers } };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  return handler.fetch(new Request(target, init));
}

async function envelope(response) {
  assert.equal(response.status, 200, `期望 200，实际 ${response.status}`);
  return response.json();
}

function request(method, url, headers = {}) {
  return new Request(url, { method, headers: { host: '127.0.0.1:19387', ...headers } });
}

// ---------------------------------------------------------------- 契约形状

test('host 插件三件套 + 通道常量', () => {
  assert.equal(name, 'dsh-session-telecom');
  assert.ok(Array.isArray(inject));
  assert.ok(inject.every((item) => typeof item === 'string'));
  assert.ok(inject.includes('agents'));
  assert.ok(inject.includes('sessions'));
  assert.ok(inject.includes('webServer'));
  assert.equal(typeof apply, 'function');
  assert.equal(CHANNEL, '/dsh-session-telecom');
  // 通道名必须满足客户端 assertTarget 的 CHANNEL_PATTERN = /^\/[A-Za-z0-9._~-]+$/
  // （单段、不含 `/`）。写多段会在浏览器侧直接抛 invalid RPC target，请求发不出去。
  assert.match(CHANNEL, /^\/[A-Za-z0-9._~-]+$/, '通道只能是单段路径');
  assert.deepEqual(Object.values(ENDPOINTS).sort(), ['restart/preferences', 'restart/set-preferences', 'self/info', 'sessions/list', 'sessions/read', 'sessions/send']);
});

test('endpointFromPath 只认本通道下的合法段', () => {
  assert.equal(endpointFromPath(CHANNEL, `${CHANNEL}/sessions/list`), 'sessions/list');
  assert.equal(endpointFromPath(CHANNEL, `${CHANNEL}/sessions/send`), 'sessions/send');
  assert.equal(endpointFromPath(CHANNEL, CHANNEL), undefined);
  assert.equal(endpointFromPath(CHANNEL, '/api/other/sessions/list'), undefined);
  assert.equal(endpointFromPath(CHANNEL, `${CHANNEL}/../secret`), undefined);
  assert.equal(endpointFromPath(CHANNEL, `${CHANNEL}/a//b`), undefined);
});

test('契约：错误码保留宿主拒绝原因，仅支持 steer 和 queue', () => {
  // 客户端按 code 分支：这两个是内核 RPC 层的所有权/写锁拒绝码，必须原样透传。
  assert.equal(SESSION_TELECOM_ERROR_CODES.agentBusy, 'session/agent-busy');
  assert.equal(SESSION_TELECOM_ERROR_CODES.writerHeld, 'session/writer-held');
  assert.equal(SESSION_TELECOM_ERROR_CODES.sessionNotFound, 'session/not-found');
  assert.equal(SESSION_TELECOM_ERROR_CODES.badRequest, 'bad-request');
  assert.equal(SESSION_TELECOM_ERROR_CODES.internal, 'gateway/internal');
  assert.ok(Object.isFrozen(SESSION_TELECOM_ERROR_CODES));
  assert.deepEqual(SESSION_TELECOM_SEND_MODES, ['steer', 'queue']);
  assert.ok(Object.isFrozen(SESSION_TELECOM_SEND_MODES));
});

test('a sender needs a verified identity, including when replies are requested', async () => {
  const controller = makeFakeSessionController();
  const ctx = makeCtx({ sessionController: controller, knownSenderIds: ['saved'] });
  const toolkit = makeToolkit(ctx);
  const req = { targetSessionId: 'recipient', text: 'hello' };
  for (const senderSessionId of [undefined, null, '', 'missing', 'saved']) {
    const result = await toolkit.sendMessage({ ...req, senderSessionId });
    const sender = senderSessionId === 'saved' ? 'saved' : null;
    assert.equal(result.senderSessionId, sender);
    assert.equal(result.sourceKind, 'user');
    assert.equal(result.senderApplied, false);
    assert.equal('senderDropped' in result, senderSessionId === 'missing');
    if (result.senderDropped) assert.deepEqual(result.senderDropped, { requested: 'missing', reason: 'unknown-session' });
    assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    assert.equal(controller.calls.at(-1).request.content[0].text, attributionLine(sender) + req.text);
  }
  const reply = await toolkit.sendMessage({ ...req, senderSessionId: 'saved', expectReply: true });
  assert.equal(reply.senderSessionId, 'saved');
  assert.match(controller.calls.at(-1).request.content[0].text, /targetSessionId="saved"/);
  for (const stat of [() => undefined, () => ({ header: { id: 'wrong' } }), () => { throw new Error('offline'); }]) {
    ctx.sessionPersistence.stat = stat;
    await assert.rejects(toolkit.sendMessage({ ...req, senderSessionId: 'missing', expectReply: true }), { code: 'bad-request' });
  }
  assert.equal(controller.calls.length, 6);
});

test('sender lookup races with cancellation and target archiving do not send', async () => {
  const request = { targetSessionId: 'recipient', senderSessionId: 'saved', text: 'hi' };
  const controller = makeFakeSessionController();
  const ctx = makeCtx({ sessionController: controller });
  const abort = new AbortController();
  ctx.sessionPersistence.stat = () => { abort.abort(); };
  await assert.rejects(deliverToSession(ctx, request, { signal: abort.signal }), { code: 'cancelled' });
  ctx.sessionPersistence.stat = () => { ctx.workspaceRegistry.archivedSessionIds.push('recipient'); };
  await assert.rejects(deliverToSession(ctx, request), { code: 'session/archived' });
  assert.deepEqual(controller.calls, []);
});

test('trusted RPC caller takes precedence over payload and the tool never borrows a UI identity', async () => {
  const controller = makeFakeSessionController();
  const ctx = makeCtx({ sessionController: controller, knownSenderIds: ['ui', 'caller', 'payload'] });
  const toolkit = makeToolkit(ctx, { selfSessionId: 'ui' });
  const req = { targetSessionId: 'recipient', text: 'hello' };
  await toolkit.rpc(ENDPOINTS.send, { ...req, senderSessionId: 'payload' }, { senderSessionId: 'caller' });
  await toolkit.sendMessage(req);
  await toolkit.deliver(ctx, req);
  assert.deepEqual(controller.calls.map(c => c.request.content[0].text),
    ['caller', 'ui', null].map(id => attributionLine(id) + req.text));
});

test('toWireError 对任意抛出物都给出 {code,message,details}，且 details 永远可序列化', () => {
  assert.deepEqual(toWireError(new Error('boom')), {
    code: 'gateway/internal',
    message: 'boom',
    details: { name: 'Error' },
  });
  const coded = new Error('nope');
  coded.code = 'session/not-found';
  assert.equal(toWireError(coded).code, 'session/not-found');
  assert.deepEqual(toWireError('plain string'), { code: 'gateway/internal', message: 'plain string', details: {} });

  const circular = {};
  circular.self = circular;
  const withCircular = Object.assign(new Error('x'), { details: circular });
  const wire = toWireError(withCircular);
  assert.equal(wire.code, 'gateway/internal');
  assert.doesNotThrow(() => JSON.stringify(wire));
  assert.deepEqual(wire.details, { name: 'Error' }, '坏的 details 丢掉，但 name 兜底仍要在');
});

// ---------------------------------------------------------------- sessions/list

test('0.4 会话清单读取在线和冷缓存投影，旧格式只取标题，不打开冷日志', async () => {
  const live = makeFakeSession({ id: 'live', cwd: 'A' });
  const records = [live.header, { id: 'cold', cwd: 'B' }, { id: 'old', cwd: 'C' }]
    .map(header => ({ header }));
  const ctx = makeCtx({ sessions: [live], records });
  const calls = [];
  ctx.sessionProjections = {
    getProjections(session, keys) {
      calls.push([session.id, keys]);
      return { values: { title: 'Live', sessionListMetadata: { blank: false, lastPromptAt: 25 },
        tokenUsage: { uncachedInputTokens: 4, cacheReadTokens: 6, outputTokens: 2 } } };
    },
    getProjectionsFromCache(header, keys, options) {
      calls.push([header.id, keys, options]);
      if (header.id === 'old' && !options) return undefined;
      return { values: { title: header.id, contextPressure: { pressureTokens: 2, contextWindow: 4 } } };
    },
  };
  ctx.get('sessionQuery').observeSession = () => { calls.push('unexpected read'); };
  const { sessions } = await makeToolkit(ctx).listSessions();
  const byId = Object.fromEntries(sessions.map(row => [row.id, row]));
  assert.equal(byId.live.title, 'Live');
  assert.equal(byId.live.tokens, 12);
  assert.equal(byId.live.cacheHitRate, 0.6);
  assert.equal(byId.cold.contextLoad, 0.5);
  assert.equal(byId.old.title, 'old');
  const keys = ['title', 'sessionListMetadata', 'tokenUsage', 'contextPressure'];
  assert.deepEqual(calls, [['live', keys], ['cold', keys, undefined], ['old', keys, undefined],
    ['old', ['title'], { acceptLowerFormatVersion: true }]]);
});

test('归档目标可只读查看，发送不会触发 prompt 或恢复代理', async () => {
  const controller = makeFakeSessionController();
  const target = makeFakeSession({ id: 'archived' });
  const ctx = makeCtx({ sessions: [target], archived: ['archived'], sessionController: controller });
  const toolkit = makeToolkit(ctx);
  assert.equal((await toolkit.readSession({ sessionId: 'archived' })).sessionId, 'archived');
  for (const delivery of ['auto', 'prompt']) {
    const result = await toolkit.dispatch(ENDPOINTS.send, { delivery, targetSessionId: 'archived', text: 'test' });
    assert.equal(result.error.code, 'session/archived');
  }
  assert.equal(controller.calls.length, 0);
  assert.equal(ctx.agents.get('archived'), undefined);
});

test('sessions/list：排除 blank、按 updatedAt 倒序、标 live/running/isSelf/archived/workspaceId', async () => {
  const blankSession = makeFakeSession({ id: 's-blank', createdAt: 5 });
  const older = makeFakeSession({ id: 's-older', createdAt: 100, cwd: 'D:\\BuyKey\\ws' });
  const newer = makeFakeSession({ id: 's-newer', createdAt: 200, cwd: 'D:\\BuyKey\\other' });
  const cold = makeFakeSession({ id: 's-cold', createdAt: 300, cwd: 'D:\\BuyKey\\ws' });
  const detached = makeFakeSession({ id: 's-detached', createdAt: 1, cwd: null });

  const ctx = makeCtx({
    sessions: [blankSession, older, newer],
    agents: [
      makeFakeAgent(blankSession),
      makeFakeAgent(older, { status: 'running' }),
      makeFakeAgent(newer, { status: 'idle' }),
    ],
    workspaces: [
      { id: 'ws-a', path: 'D:\\BuyKey\\ws' },
      { id: 'ws-b', path: 'D:\\BuyKey\\other' },
    ],
    archived: ['s-older'],
    titles: { 's-older': '旧会话', 's-newer': '新会话' },
    listMetadata: {
      's-blank': { blank: true, lastPromptAt: null },
      's-older': { blank: false, lastPromptAt: 50 },
      's-newer': { blank: false, lastPromptAt: 400 },
    },
    records: [
      { header: blankSession.header, live: true, persisted: true },
      { header: older.header, live: true, persisted: true },
      { header: newer.header, live: true, persisted: true },
      { header: cold.header, live: false, persisted: true },
      { header: detached.header, live: false, persisted: true },
    ],
  });
  const toolkit = makeToolkit(ctx, { selfSessionId: 's-newer' });
  const result = await toolkit.dispatch(ENDPOINTS.list, {});
  assert.equal(result.ok, true);

  const ids = result.value.sessions.map((row) => row.id);
  assert.ok(!ids.includes('s-blank'), 'blank 行必须被排除');
  assert.ok(!ids.includes('s-detached'), '没有 cwd 的**冷**行必须被排除（对齐内核 list）');
  assert.deepEqual(ids, ['s-newer', 's-cold', 's-older'], '必须按 updatedAt 倒序');
  assert.equal(result.value.selfSessionId, 's-newer');

  assert.deepEqual(result.value.sessions[0], {
    id: 's-newer',
    title: '新会话',
    updatedAt: 400,
    cwd: newer.header.cwd,
    lastEventAt: 0,
    lastAssistantAt: 0,
    lastUserAt: 0,
    lastAssistantPreview: '',
    workspaceId: 'ws-b',
    archived: false,
    blank: false,
    live: true,
    running: false,
    isSelf: true,
    // 花费字段是**恒定存在的增量字段**：token-meter 没数据时全为 null（客户端据此隐藏列）。
    tokens: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cacheHitRate: null,
    billableTokens: null,
    contextTokens: null,
    contextWindow: null,
    contextLoad: null,
  });

  const coldRow = result.value.sessions[1];
  assert.equal(coldRow.live, false, '不在 ctx.sessions 里的行 live=false');
  assert.equal(coldRow.running, false);
  assert.equal(coldRow.workspaceId, 'ws-a');
  assert.equal(coldRow.title, '', '没有 title 投影时给空串而不是 null');
  assert.equal(coldRow.updatedAt, 300);

  const olderRow = result.value.sessions[2];
  assert.equal(olderRow.archived, true);
  assert.equal(olderRow.running, true);
  assert.equal(olderRow.updatedAt, 100, 'lastPromptAt 比 createdAt 小时取 createdAt');
});

test('花费投影：tokenUsage / contextPressure → tokens/billableTokens/cacheHitRate/contextLoad', async () => {
  const rich = makeFakeSession({ id: 's-cost-rich', createdAt: 60 });
  const bare = makeFakeSession({ id: 's-cost-bare', createdAt: 50 });
  const ctx = makeCtx({
    sessions: [rich, bare],
    agents: [makeFakeAgent(rich), makeFakeAgent(bare)],
    listMetadata: {
      's-cost-rich': { blank: false, lastPromptAt: 60 },
      's-cost-bare': { blank: false, lastPromptAt: 50 },
    },
    // 照内核 schema：tokenUsage = { totals: {uncachedInput,output,cacheRead,cacheWrite}, last }
    usage: {
      's-cost-rich': {
        totals: { uncachedInputTokens: 1000, outputTokens: 400, cacheReadTokens: 3000, cacheWriteTokens: 100 },
        last: null,
      },
    },
    // contextPressure：压力优先于预测值
    pressure: {
      's-cost-rich': { pressureTokens: 50000, projectedTokens: 60000, contextWindow: 200000, surfaceTokens: 1, claim: undefined },
    },
  });
  const result = await makeToolkit(ctx).dispatch(ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  const row = result.value.sessions.find((item) => item.id === 's-cost-rich');
  assert.equal(row.tokens, 4500, '全部输入(1000+3000+100) + 输出(400)');
  assert.equal(row.inputTokens, 4100);
  assert.equal(row.outputTokens, 400);
  assert.equal(row.billableTokens, 1400, '只有非缓存输入 + 输出按全价计费');
  assert.equal(row.cacheHitRate, 0.75, '3000 cacheRead / (1000 uncached + 3000 cacheRead)');
  assert.equal(row.contextTokens, 50000, 'pressureTokens 优先于 projectedTokens');
  assert.equal(row.contextWindow, 200000);
  assert.equal(row.contextLoad, 0.25);

  // token-meter 缺席的会话：字段恒定存在但全为 null（客户端据此隐藏花费列）
  const missing = result.value.sessions.find((item) => item.id === 's-cost-bare');
  assert.equal(missing.tokens, null);
  assert.equal(missing.cacheHitRate, null);
  assert.equal(missing.contextLoad, null);

  // 汇总只统计"有花费数据"的行，缓存命中率按总量重算（不是各行平均）
  assert.equal(result.value.costTotals.tokens, 4500);
  assert.equal(result.value.costTotals.billableTokens, 1400);
  assert.equal(result.value.costTotals.cacheHitRate, 0.75);
  assert.equal(result.value.costTotals.sessionsWithUsage, 1);
});

test('花费投影：脏数据（负数 / NaN / 字符串）不会污染清单，也不抛', async () => {
  const dirty = makeFakeSession({ id: 's-cost-dirty', createdAt: 40 });
  const ctx = makeCtx({
    sessions: [dirty],
    agents: [makeFakeAgent(dirty)],
    listMetadata: { 's-cost-dirty': { blank: false, lastPromptAt: 40 } },
    usage: {
      's-cost-dirty': {
        totals: { uncachedInputTokens: -5, outputTokens: Number.NaN, cacheReadTokens: '很多', cacheWriteTokens: 7 },
        last: null,
      },
    },
    pressure: { 's-cost-dirty': { pressureTokens: -1, projectedTokens: 123, contextWindow: 0 } },
  });
  const result = await makeToolkit(ctx).dispatch(ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  const row = result.value.sessions[0];
  assert.equal(row.tokens, 7, '非法值全被丢弃，只剩 cacheWrite=7（tokens 只统计输入+输出，不含上下文压力）');
  assert.equal(row.billableTokens, 0);
  assert.equal(row.cacheHitRate, null, '分母为 0 时不给比率，而不是 NaN');
  assert.equal(row.contextTokens, 123, 'pressureTokens 非法时退回 projectedTokens');
  assert.equal(row.contextWindow, null, 'contextWindow=0 视为未知');
  assert.equal(row.contextLoad, null);
});

test('署名：attributionLine 认得出就写 id，认不出就写"未知会话"（不编造也不沉默）', () => {
  assert.equal(attributionLine('session-abc'), '[由 session-abc 发送]\n');
  assert.equal(attributionLine(null), '[由 未知会话 发送]\n');
  assert.equal(attributionLine(''), '[由 未知会话 发送]\n');
});

test('optional attribution prefix only changes the text submitted to the controller', async () => {
  const controller = makeFakeSessionController();
  const ctx = makeCtx({ sessionController: controller, knownSenderIds: ['sender'] });
  const req = { targetSessionId: 'recipient', text: 'hi', senderSessionId: 'sender' };
  await makeToolkit(ctx).sendMessage(req);
  await makeToolkit(ctx).sendMessage({ ...req, senderPrefix: false });
  await makeToolkit(ctx, { senderPrefix: false }).sendMessage(req);
  assert.deepEqual(controller.calls.map(c => c.request.content[0].text), ['[由 sender 发送]\nhi', 'hi', 'hi']);
});

test('sessions/list：没有 cwd 但 live 的行要留下（内核只丢冷行）', async () => {
  const liveNoCwd = makeFakeSession({ id: 's-live-nocwd', createdAt: 8, cwd: null });
  const ctx = makeCtx({
    sessions: [liveNoCwd],
    agents: [makeFakeAgent(liveNoCwd)],
    listMetadata: { 's-live-nocwd': { blank: false, lastPromptAt: null } },
  });
  const result = await makeToolkit(ctx).dispatch(ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.sessions.map((row) => row.id), ['s-live-nocwd']);
  assert.equal(result.value.sessions[0].workspaceId, null);
});

test('sessions/list 的边界：sessionQuery 抛错时退回 live 列表；无 sessions 服务回空', async () => {
  const session = makeFakeSession({ id: 's-live', createdAt: 7 });
  const ctx = makeCtx({
    sessions: [session],
    agents: [makeFakeAgent(session)],
    listMetadata: { 's-live': { blank: false, lastPromptAt: null } },
  });
  ctx.sessionQuery.listSessions = async () => {
    throw new Error('persistence exploded');
  };
  const result = await makeToolkit(ctx).dispatch(ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.sessions.map((row) => row.id), ['s-live'], '降级后仍要给出 live 行');
  assert.equal(result.value.selfSessionId, null, '认不出当前会话就老实给 null');

  const bare = createSessionRegistry({}, {});
  // 没有 sessions 时：空清单 + 没有花费数据（`costTotals` 是恒定字段，token-meter 缺席时全 null）
  assert.deepEqual(await bare.list(), {
    sessions: [],
    selfSessionId: null,
    costTotals: {
      tokens: null,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      cacheHitRate: null,
      billableTokens: null,
      contextTokens: null,
      contextWindow: null,
      contextLoad: null,
    },
  });
});

test('sessions/list 遇到坏记录不会整条通道炸掉', async () => {
  const good = makeFakeSession({ id: 's-good', createdAt: 9 });
  const ctx = makeCtx({
    sessions: [good],
    agents: [makeFakeAgent(good)],
    listMetadata: { 's-good': { blank: false, lastPromptAt: null } },
    records: [
      { header: null, live: false, persisted: true },
      { header: { id: '' }, live: false, persisted: true },
      { header: good.header, live: true, persisted: true },
    ],
  });
  const result = await makeToolkit(ctx).dispatch(ENDPOINTS.list, {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.sessions.map((row) => row.id), ['s-good']);
});

// ---------------------------------------------------------------- sessions/send
test('missing or incomplete controller fails closed for both live and cold targets', async () => {
  const session = makeFakeSession({ id: 'live' });
  const agent = makeFakeAgent(session);
  for (const sessionController of [undefined, {}, { prompt: 1 }]) {
    const ctx = makeCtx({ sessions: [session], agents: [agent], sessionController });
    for (const delivery of [undefined, 'prompt', 'auto']) {
      const toolkit = makeToolkit(ctx, { delivery });
      for (const targetSessionId of ['live', 'cold']) {
        const result = await toolkit.dispatch(ENDPOINTS.send, { targetSessionId, text: 'hi' });
        assert.equal(result.ok, false);
        assert.equal(result.error.code, 'gateway/internal');
        assert.match(result.error.message, /sessionController\.prompt is unavailable/);
        assert.equal(toolkit.selfInfo().promptPath, false);
      }
    }
    assert.deepEqual(agent.calls, []);
    assert.deepEqual(ctx.agents.resumeCalls, []);
  }
});

test('removed direct delivery cannot be silently redirected through an RPC override or model tool', async () => {
  const controller = makeFakeSessionController();
  const ctx = makeCtx({ sessionController: controller });
  const request = { targetSessionId: 'recipient', text: 'never send' };
  for (const delivery of ['agents', ' typo ', null, false, {}]) {
    const disabled = makeToolkit(ctx, { delivery });
    assert.equal(disabled.selfInfo().promptPath, false);
    await assert.rejects(disabled.sendMessage({ ...request, delivery: 'prompt' }), { code: 'bad-request' });
    await assert.rejects(disabled.deliver(ctx, request), { code: 'bad-request' });
    await assert.rejects(makeToolkit(ctx).sendMessage({ ...request, delivery }), { code: 'bad-request' });
  }
  assert.deepEqual(controller.calls, []);
  assert.deepEqual(ctx.agents.resumeCalls, []);
});

test('an accepted prompt survives failure to save or read the receipt', async () => {
  for (const failed of ['flush', 'snapshotEvents', 'get']) {
    const session = makeFakeSession({ id: 'accepted' });
    const controller = makeFakeSessionController();
    const ctx = makeCtx({ sessions: [session], sessionController: controller });
    const target = failed === 'snapshotEvents' ? session : ctx.sessions;
    target[failed] = () => { throw new Error('disk unavailable'); };
    const result = await deliverToSession(ctx, { targetSessionId: session.id, text: 'hello' });
    assert.equal(result.delivered, true);
    assert.equal(result.persisted, false);
    assert.equal(result.persistence, 'controller-accepted');
    assert.equal(result.messageId, result.requestId);
    assert.match(result.flushError, /disk unavailable/);
    assert.equal(controller.calls.length, 1);
  }
});

test('new requests only scan newly appended events, retries can find an earlier receipt', async () => {
  const session = makeFakeSession({ id: 'target' });
  session.append('turn/start', {});
  const seen = [];
  const read = session.snapshotEvents.bind(session);
  session.snapshotEvents = offset => { seen.push(offset); return read(offset); };
  const controller = makeFakeSessionController({ onPrompt({ requestId }) {
    if (controller.calls.length === 1) {
      session.append('agent/inbox/spliced', { inserted: [{ id: 'stable', source: { kind: 'user', rpcId: requestId } }] });
    }
    return { accepted: true };
  } });
  const ctx = makeCtx({ sessionController: controller, sessions: [session], agents: [makeFakeAgent(session)] });
  const input = { targetSessionId: session.id, text: 'once' };
  const first = await deliverToSession(ctx, input);
  const retry = await deliverToSession(ctx, { ...input, requestId: first.requestId });
  assert.deepEqual(seen, [1, 0]);
  assert.equal(first.messageId, 'stable');
  assert.equal(retry.messageId, first.messageId);
  assert.equal(retry.seq, first.seq);
  assert.equal(session.log.length, 2);
});

test('host session receipt excludes inherited history and accepts only this request', async () => {
  const session = makeFakeSession({ id: 'child' });
  const msg = id => ({ id, source: { kind: 'user', rpcId: 'unique' } });
  session.append('user/message', msg('parent'));
  session.inheritedEventCount = session.seq;
  const controller = makeFakeSessionController({ onPrompt() {
    session.append('user/message', { id: 'other', source: { kind: 'user', rpcId: 'different' } });
    session.append('user/message', msg('own'));
    return { accepted: true };
  } });
  const ctx = makeCtx({ sessions: [session], sessionController: controller });
  const receipt = await deliverToSession(ctx, { targetSessionId: session.id, requestId: 'unique', text: 'hi' });
  assert.equal(receipt.messageId, 'own');
  assert.equal(receipt.messageIdSource, 'session-log');
  assert.equal(receipt.seq, 2);
  assert.equal(receipt.persisted, true);
  assert.equal(session.flushCount, 1);
});

test('steer is default, queue is explicit, and malformed requests never reach the host', async () => {
  const controller = makeFakeSessionController();
  const ctx = makeCtx({ sessionController: controller });
  const toolkit = makeToolkit(ctx);
  const req = { targetSessionId: 'recipient', text: 'hi' };
  for (const mode of [undefined, 'steer', 'queue']) {
    for (const delivery of ['auto', 'prompt']) {
      const response = await toolkit.sendMessage({ ...req, mode, delivery });
      assert.equal(response.mode, mode ?? 'steer');
      assert.equal(controller.calls.at(-1).request.mode, mode ?? 'steer');
      assert.equal(response.delivery, 'session-controller');
    }
  }
  for (const override of [{ mode: 'skip' }, { mode: 'queue', wake: 'tool' }, { mode: null }, { requestId: ' ' },
    { requestId: [] }, { requestId: null }, { text: '' }, { text: ' \n\t' }, { text: 42 }, { text: undefined },
    { targetSessionId: undefined }, { targetSessionId: ' ' }]) {
    await assert.rejects(toolkit.sendMessage({ ...req, ...override }), { code: 'bad-request' });
  }
  assert.equal(controller.calls.length, 6);
});

test('the host restores a cold recipient before confirmation, without a parallel agents.resume', async () => {
  const session = makeFakeSession({ id: 'saved' });
  const agent = makeFakeAgent(session, { status: 'running' });
  const controller = makeFakeSessionController({ onPrompt(req) {
    assert.deepEqual(Object.keys(req).sort(), ['content', 'mode', 'requestId', 'sessionId']);
    assert.equal(req.sessionId, session.id);
    ctx.sessions.register(session.id, session);
    ctx.agents.register(agent);
    session.append('agent/inbox/spliced', { inserted: [{ id: 'restored', source: { kind: 'user', rpcId: req.requestId } }] });
    return { accepted: true };
  } });
  const ctx = makeCtx({ sessionController: controller });
  const result = await makeToolkit(ctx).sendMessage({ targetSessionId: 'saved', text: 'resume', mode: 'queue' });
  assert.equal(result.live, false);
  assert.equal(result.liveNow, true);
  assert.equal(result.resumed, true);
  assert.equal(result.status, 'running');
  assert.equal(result.messageId, 'restored');
  assert.equal(controller.calls.length, 1);
  assert.deepEqual(ctx.agents.resumeCalls, []);
  assert.deepEqual(agent.calls, []);
});

/** 假的唤醒登记表：只记录 deliver 传下来的身份，返回可控结果。 */
function makeFakeWakeRegistry(outcome = { armed: true, fired: true }) {
  const calls = [];
  return {
    calls,
    request(input) {
      calls.push(input);
      return outcome;
    },
  };
}

test('sessions/send：默认 wake=none，不碰唤醒登记表（不打断目标的工具）', async () => {
  const target = makeFakeSession({ id: 's-wake-none', createdAt: 13 });
  const agent = makeFakeAgent(target, { status: 'running' });
  const wakeRegistry = makeFakeWakeRegistry();
  const ctx = makeCtx({ sessions: [target], agents: [agent], sessionController: makeFakeSessionController() });
  const result = await makeToolkit(ctx, { wakeRegistry }).dispatch(ENDPOINTS.send, { targetSessionId: 's-wake-none', text: 'hi' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.wake, 'none');
  assert.equal(result.value.wakeArmed, false);
  assert.equal(result.value.wakeFired, false);
  assert.deepEqual(wakeRegistry.calls, [], 'wake=none 时绝不许登记打断');
});

test('sessions/send：wake=tool 在 prompt 路径按 requestId 登记（内核 source.rpcId 是同一把钥匙）', async () => {
  const target = makeFakeSession({ id: 's-wake-prompt', createdAt: 15 });
  const agent = makeFakeAgent(target, { status: 'running' });
  const controller = makeFakeSessionController();
  const wakeRegistry = makeFakeWakeRegistry({ armed: true, fired: false });
  const ctx = makeCtx({ sessions: [target], agents: [agent], sessionController: controller });
  const result = await makeToolkit(ctx, { wakeRegistry }).dispatch(ENDPOINTS.send, {
    targetSessionId: 's-wake-prompt',
    text: '急件',
    senderSessionId: 's-sender',
    wake: 'tool',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.delivery, 'session-controller');
  assert.equal(result.value.wake, 'tool');
  assert.equal(result.value.wakeArmed, true);
  assert.equal(result.value.wakeFired, false, '当前没有在跑的工具 → 只登记不打断');
  assert.equal(wakeRegistry.calls.length, 1);
  assert.equal(wakeRegistry.calls[0].requestId, result.value.requestId, 'prompt 路径按 requestId 认消息');
  assert.equal(wakeRegistry.calls[0].messageId, undefined);
});

test('sessions/send：未知 wake 值回退 none（不打断），登记表不登记', async () => {
  const target = makeFakeSession({ id: 's-wake-weird', createdAt: 16 });
  const agent = makeFakeAgent(target, { status: 'running' });
  const wakeRegistry = makeFakeWakeRegistry();
  const ctx = makeCtx({ sessions: [target], agents: [agent], sessionController: makeFakeSessionController() });
  const result = await makeToolkit(ctx, { wakeRegistry }).dispatch(ENDPOINTS.send, {
    targetSessionId: 's-wake-weird',
    text: 'hi',
    wake: 'interrupt-everything',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.wake, 'none');
  assert.deepEqual(wakeRegistry.calls, []);
});

test('sessions/send：登记表坏掉（request 抛错）不能推翻已接受的投递', async () => {
  const target = makeFakeSession({ id: 's-wake-broken', createdAt: 17 });
  const agent = makeFakeAgent(target, { status: 'running' });
  const wakeRegistry = {
    calls: 0,
    request() {
      wakeRegistry.calls += 1;
      throw new Error('registry exploded');
    },
  };
  const ctx = makeCtx({ sessions: [target], agents: [agent], sessionController: makeFakeSessionController() });
  const result = await makeToolkit(ctx, { wakeRegistry }).dispatch(ENDPOINTS.send, {
    targetSessionId: 's-wake-broken',
    text: 'hi',
    wake: 'tool',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.delivered, true);
  assert.equal(result.value.wakeArmed, false);
  assert.equal(wakeRegistry.calls, 1);
});
test('0.4 已写入 inbox 的消息按 rpcId 取真实 ID，仅在宿主确认保存后标记持久化', async () => {
  for (const autoFlush of [true, false]) {
    const target = makeFakeSession({ id: 'inbox-target', createdAt: 1 });
    const sessionController = makeFakeSessionController({
      onPrompt({ requestId }) {
        target.append('agent/inbox/spliced', { inserted: [
          { id: 'other', source: { kind: 'user', rpcId: 'another' } },
          { id: 'actual', source: { kind: 'user', rpcId: requestId } },
        ] });
        return { accepted: true };
      },
    });
    const ctx = makeCtx({ sessions: [target], sessionController, autoFlush });
    const result = await deliverToSession(ctx, { targetSessionId: target.id, text: 'hello' });
    assert.equal(result.persisted, autoFlush);
    assert.equal(result.messageId, autoFlush ? 'actual' : result.requestId);
    assert.equal(result.delivered, true);
  }
});

test('未确认接受的请求不重发，也不触发工具唤醒', async () => {
  const sessionController = makeFakeSessionController({ onPrompt: () => ({}) });
  await assert.rejects(deliverToSession(makeCtx({ sessionController }),
    { targetSessionId: 'other', text: 'test', wake: 'tool' },
    { wakeRegistry: { request: () => assert.fail('unexpected wake') } }), /did not confirm/);
  assert.equal(sessionController.calls.length, 1);
});

test('唯一发信入口为 sessionController.prompt（不碰 agents 的 inbox）', async () => {
  const target = makeFakeSession({ id: 's-live', createdAt: 30 });
  const agent = makeFakeAgent(target, { status: 'running' });
  const controller = makeFakeSessionController({
    // 内核 prompt 的回读路径需要 session 在场：这里模拟内核"已接受"
    onPrompt() {
      return { accepted: true };
    },
  });
  const ctx = makeCtx({ sessions: [target], agents: [agent], sessionController: controller, knownSenderIds: ['s-sender'] });

  const result = await makeToolkit(ctx).dispatch(ENDPOINTS.send, {
    targetSessionId: 's-live',
    text: '  走内核  ',
    senderSessionId: 's-sender',
    // 不传 mode：默认就是直接投递（steer），与 send_message 同规则
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.delivered, true);
  assert.equal(result.value.delivery, 'session-controller');
  assert.equal(result.value.mode, 'steer');
  assert.equal(result.value.targetSessionId, 's-live');
  assert.equal(result.value.live, true);
  assert.equal(result.value.resumed, false);

  assert.equal(controller.calls.length, 1);
  const { request, signal } = controller.calls[0];
  // 内核 SessionPromptRequest 形状：api-session-controller/lib/typert.host.js:2237
  assert.deepEqual(request, {
    requestId: request.requestId,
    sessionId: 's-live',
    mode: 'steer',
    content: [{ type: 'text', text: '[由 s-sender 发送]\n走内核' }],
  });
  assert.equal(typeof request.requestId, 'string');
  assert.ok(request.requestId.length > 0);
  assert.match(request.requestId, /^toolkit-/);
  assert.equal(typeof signal?.throwIfAborted, 'function', '内核 prompt 第一行就是 signal.throwIfAborted()');
  assert.equal(signal.aborted, false);

  // 投递只能由控制器执行一次。
  assert.deepEqual(agent.calls, []);
  assert.equal(agent.inbox.nextStep.length, 0);
  assert.deepEqual(ctx.agents.resumeCalls, []);

  // 回执形状仍满足冻结契约
  for (const key of ['delivered', 'targetSessionId', 'mode', 'live', 'messageId']) {
    assert.ok(key in result.value, `回执必须含 ${key}`);
  }
  assert.equal(typeof result.value.messageId, 'string');
});

test('内核三态错误码（agent-busy / writer-held / not-found）逐字透传，且不回退自研路径', async () => {
  for (const [code, assertion] of [
    ['session/agent-busy', (result) => {
      assert.equal(result.error.code, 'session/agent-busy');
      assert.equal(result.error.details.reason, 'from-kernel', 'RemoteError.details 要带过 wire');
    }],
    ['session/writer-held', (result) => {
      assert.equal(result.error.code, 'session/writer-held');
    }],
    ['session/not-found', (result) => {
      assert.equal(result.error.code, 'session/not-found');
      assert.match(result.error.message, /s-owned/);
    }],
  ]) {
    const target = makeFakeSession({ id: 's-owned', createdAt: 32 });
    const agent = makeFakeAgent(target);
    const ctx = makeCtx({
      sessions: [target],
      agents: [agent],
      sessionController: controllerThrowing(code),
    });
    const result = await makeToolkit(ctx).dispatch(ENDPOINTS.send, { targetSessionId: 's-owned', text: 'hi' });
    assert.equal(result.ok, false, `${code} 必须失败`);
    assertion(result);
    // 拒绝后不能直接操作代理。
    assert.deepEqual(agent.calls, [], `${code} 之后不许再走自研路径投递`);
    assert.equal(target.flushCount, 0);
  }
});

test('prompt 抛 AbortError → cancelled（不是 gateway/internal）', async () => {
  const controller = makeFakeSessionController({
    onPrompt() {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    },
  });
  const target = makeFakeSession({ id: 's-abort', createdAt: 33 });
  const ctx = makeCtx({ sessions: [target], agents: [makeFakeAgent(target)], sessionController: controller });
  const result = await makeToolkit(ctx).dispatch(ENDPOINTS.send, { targetSessionId: 's-abort', text: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'cancelled');
});

test('requestId 幂等键 —— 调用方给了就照用，没给就每次现生成', async () => {
  const target = makeFakeSession({ id: 's-idem', createdAt: 34 });
  const controller = makeFakeSessionController();
  const ctx = makeCtx({ sessions: [target], agents: [makeFakeAgent(target)], sessionController: controller });
  const toolkit = makeToolkit(ctx);

  await toolkit.dispatch(ENDPOINTS.send, { targetSessionId: 's-idem', text: 'first', requestId: 'rpc-fixed' });
  await toolkit.dispatch(ENDPOINTS.send, { targetSessionId: 's-idem', text: 'first', requestId: 'rpc-fixed' });
  await toolkit.dispatch(ENDPOINTS.send, { targetSessionId: 's-idem', text: 'second' });
  await toolkit.dispatch(ENDPOINTS.send, { targetSessionId: 's-idem', text: 'third' });

  const ids = controller.calls.map((call) => call.request.requestId);
  assert.deepEqual(ids.slice(0, 2), ['rpc-fixed', 'rpc-fixed'], '重试必须落在同一个幂等键上');
  assert.notEqual(ids[2], ids[3], '没给 requestId 时每次都要新生成');
  assert.equal(new Set(ids).size, 3);
});

test('self/info：会话 id / profile / 版本号 / 生效投递策略', async () => {
  const web = await makeToolkit(makeCtx({})).dispatch(ENDPOINTS.self, {});
  assert.equal(web.ok, true);
  assert.deepEqual(Object.keys(web.value).sort(), ['delivery', 'pluginVersion', 'profile', 'promptPath', 'sessionId']);
  assert.equal(web.value.sessionId, null);
  assert.equal(web.value.profile, 'web');
  assert.match(web.value.pluginVersion, /^\d+\.\d+\.\d+/);
  assert.equal(web.value.delivery, 'prompt');
  assert.equal(web.value.promptPath, false);

  const desktopCtx = makeCtx({ desktop: true });
  const desktop = await makeToolkit(desktopCtx, { selfSessionId: 's-me' }).dispatch(ENDPOINTS.self, {});
  assert.equal(desktop.value.profile, 'desktop');
  assert.equal(desktop.value.sessionId, 's-me');
});

test('self/info rechecks the controller as host services load and unload', async () => {
  const ctx = makeCtx({});
  const toolkit = makeToolkit(ctx);
  assert.equal(toolkit.selfInfo().promptPath, false);
  ctx.sessionController = makeFakeSessionController();
  assert.equal(toolkit.selfInfo().promptPath, true);
  delete ctx.sessionController;
  assert.equal(toolkit.selfInfo().promptPath, false);
});

test('环境解耦：profile 判定优先级 ctx > env，env 缺失时默认 web', () => {
  // 宿主的显式 profile 优先于环境变量。
  assert.equal(detectProfile(makeCtx({ desktop: true }), { DSH_PROFILE: 'web' }), 'desktop');
  assert.equal(detectProfile({ profileContext: { name: 'web' } }, { DSH_PROFILE: 'desktop' }), 'web');
  assert.equal(detectProfile(makeCtx({}), { DSH_PROFILE: 'desktop' }), 'desktop');
  assert.equal(detectProfile(makeCtx({}), { DSH_PROFILE: 'web' }), 'web');
  assert.equal(detectProfile(makeCtx({}), {}), 'web');
  assert.equal(detectProfile(makeCtx({}), { DSH_PROFILE: 'nonsense' }), 'web');
  // 不传 env = 读 process.env（真实宿主行为）；本测试不假设它的值，只要求与 process.env 一致
  const real = process.env.DSH_PROFILE;
  const expected = real === 'desktop' || real === 'web' ? real : 'web';
  assert.equal(detectProfile({}), expected, '不传 env 时读 process.env，但绝不炸');
  // 服务的 get 抛错也不能让判定整条挂掉
  assert.equal(detectProfile({ get() { throw new Error('no service'); } }, { DSH_PROFILE: 'desktop' }), 'desktop');
});

test('环境解耦：selfSessionId 按 DSH_SESSION_ID 兜底（不保证存在，缺了就 null）', async () => {
  assert.equal(envSelfSessionId({ DSH_SESSION_ID: 'session-abc' }), 'session-abc');
  assert.equal(envSelfSessionId({ DSH_SESSION_ID: '  ' }), null);
  assert.equal(envSelfSessionId({}), null);
  assert.equal(envSelfSessionId(undefined), null, '传 undefined 表示读 process.env，读不到就 null');

  const fromEnv = await makeToolkit(makeCtx({}), { env: { DSH_SESSION_ID: 'session-env-1' } })
    .dispatch(ENDPOINTS.self, {});
  assert.equal(fromEnv.value.sessionId, 'session-env-1', 'DSH_SESSION_ID 比返回 null 有用得多');

  const explicit = await makeToolkit(makeCtx({}), { selfSessionId: 's-explicit', env: { DSH_SESSION_ID: 'session-env-1' } })
    .dispatch(ENDPOINTS.self, {});
  assert.equal(explicit.value.sessionId, 's-explicit', '显式传入必须压过环境兜底');

  const isolated = await makeToolkit(makeCtx({}), { env: {} }).dispatch(ENDPOINTS.self, {});
  assert.equal(isolated.value.sessionId, null, 'env:{} 明确表示"不读环境"，测试因此确定');
});

test('未知 endpoint → ok:false bad-request（不是 500，也不是静默成功）', async () => {
  const toolkit = makeToolkit(makeCtx({}));
  const result = await toolkit.dispatch('sessions/explode', {});
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'bad-request');
  assert.match(result.error.message, /unknown endpoint/);
});

// ---------------------------------------------------------------- wire 层

test('wire 信封：request → server-response{ok:true,value}，字段与契约逐字一致', async () => {
  const target = makeFakeSession({ id: 's-wire', createdAt: 11 });
  const agent = makeFakeAgent(target);
  const ctx = makeCtx({
    sessionController: makeFakeSessionController(),
    sessions: [target],
    agents: [agent],
    listMetadata: { 's-wire': { blank: false, lastPromptAt: null } },
  });
  const toolkit = makeToolkit(ctx, { selfSessionId: 's-me' });
  const handler = sessionTelecomFetchHandler(CHANNEL, toolkit.rpcHandler, console, toWireError);

  const listEnvelope = await envelope(await post(handler, ENDPOINTS.list, {
    type: 'client-request',
    rpcId: 'rpc-1',
    method: ENDPOINTS.list,
    payload: {},
  }));
  assert.equal(listEnvelope.type, 'server-response');
  assert.equal(listEnvelope.rpcId, 'rpc-1');
  assert.equal(listEnvelope.result.ok, true);
  assert.deepEqual(Object.keys(listEnvelope.result.value).sort(), ['costTotals', 'selfSessionId', 'sessions']);
  assert.deepEqual(Object.keys(listEnvelope.result.value.sessions[0]).sort(), [
    'archived', 'billableTokens', 'blank', 'cacheHitRate', 'cacheReadTokens', 'cacheWriteTokens',
    'contextLoad', 'contextTokens', 'contextWindow', 'cwd', 'id', 'inputTokens', 'isSelf',
    'lastAssistantAt', 'lastAssistantPreview', 'lastEventAt', 'lastUserAt', 'live',
    'outputTokens', 'running', 'title', 'tokens', 'updatedAt', 'workspaceId',
  ]);

  const viaRpc = await toolkit.rpc(ENDPOINTS.send, { targetSessionId: 's-wire', text: 'hi' }, { rpcId: 'rpc-2' });
  assert.equal(viaRpc.type, 'server-response');
  assert.equal(viaRpc.rpcId, 'rpc-2');
  assert.equal(viaRpc.result.ok, true);
  assert.equal(viaRpc.result.value.delivered, true);
  for (const key of ['delivered', 'targetSessionId', 'mode', 'live', 'messageId']) {
    assert.ok(key in viaRpc.result.value, `回执必须含 ${key}`);
  }

  const direct = await toolkit.rpcHandler(ENDPOINTS.self, {}, undefined);
  assert.equal(direct.ok, true);
  assert.equal(direct.value.sessionId, 's-me');
  assert.equal(direct.value.delivery, 'prompt');
  assert.equal(direct.value.promptPath, true);
});

test('wire 层：404 / 415 / 400 / rpcId 不匹配，绝不 500', async () => {
  const toolkit = makeToolkit(makeCtx({}));
  const handler = sessionTelecomFetchHandler(CHANNEL, toolkit.rpcHandler, console, toWireError);

  // 通道下「合法段但没这个 endpoint」→ 信封化的 bad-request（不是 404：
  // 客户端要能拿到 code，而不是一个裸 404 让 UI 无从判断）
  const unknownEndpoint = await envelope(await post(handler, 'unknown/thing', { rpcId: 'r', method: 'unknown/thing', payload: {} }));
  assert.equal(unknownEndpoint.rpcId, 'r');
  assert.equal(unknownEndpoint.result.ok, false);
  assert.equal(unknownEndpoint.result.error.code, 'bad-request');

  // 真正的 404：路径不在本通道下 / 段非法 / 非 POST
  const wrongPath = await post(handler, 'x', { rpcId: 'r', method: 'x', payload: {} }, { url: `${CHANNEL_URL}-other/x` });
  assert.equal(wrongPath.status, 404);
  const badSegment = await post(handler, 'a//b', { rpcId: 'r', method: 'a//b', payload: {} });
  assert.equal(badSegment.status, 404);

  const wrongMethod = await handler.fetch(request('GET', `${CHANNEL_URL}/${ENDPOINTS.list}`));
  assert.equal(wrongMethod.status, 404);

  const wrongType = await post(handler, ENDPOINTS.list, '{}', { headers: { 'content-type': 'text/plain' } });
  assert.equal(wrongType.status, 415);

  const notJson = await post(handler, ENDPOINTS.list, 'not json at all');
  assert.equal(notJson.status, 400);

  const noRpcId = await envelope(await post(handler, ENDPOINTS.list, { method: ENDPOINTS.list }));
  assert.equal(noRpcId.rpcId, 'invalid-request');
  assert.equal(noRpcId.result.ok, false);
  assert.equal(noRpcId.result.error.code, 'bad-request');

  const mismatch = await envelope(await post(handler, ENDPOINTS.list, {
    rpcId: 'rpc-x',
    method: ENDPOINTS.send,
    payload: {},
  }));
  assert.equal(mismatch.rpcId, 'rpc-x');
  assert.equal(mismatch.result.ok, false);
  assert.equal(mismatch.result.error.code, 'bad-request');
});

test('wire 层：handler 抛错 → 200 + {ok:false,gateway/internal}，任何情况都不出现 500', async () => {
  const handler = sessionTelecomFetchHandler(CHANNEL, async () => {
    throw new Error('kaboom');
  }, { error() {} }, toWireError);

  const response = await post(handler, ENDPOINTS.list, { rpcId: 'rpc-500', method: ENDPOINTS.list, payload: {} });
  assert.equal(response.status, 200, '契约硬性要求：不许 500');
  const body = await response.json();
  assert.equal(body.rpcId, 'rpc-500');
  assert.equal(body.result.ok, false);
  assert.equal(body.result.error.code, 'gateway/internal');
  assert.match(body.result.error.message, /kaboom/);
  assert.equal(typeof body.result.error.details, 'object');

  for (const thrown of ['plain', undefined, null, 42]) {
    const weird = sessionTelecomFetchHandler(CHANNEL, async () => {
      throw thrown;
    }, undefined, toWireError);
    const res = await post(weird, ENDPOINTS.self, { rpcId: 'r', method: ENDPOINTS.self, payload: {} });
    assert.equal(res.status, 200);
    const parsed = await res.json();
    assert.equal(parsed.result.ok, false);
    assert.equal(parsed.result.error.code, 'gateway/internal');
  }

  const rawHandler = sessionTelecomFetchHandler(CHANNEL, async () => ({ hello: 'world' }));
  const rawBody = await (await post(rawHandler, ENDPOINTS.self, { rpcId: 'r2', method: ENDPOINTS.self, payload: {} })).json();
  assert.deepEqual(rawBody.result, { ok: true, value: { hello: 'world' } });
});

test('wire 层：endpoint 内部真实抛错（不是 handler 抛）也必须转成结构化错误', async () => {
  const ctx = makeCtx({});
  ctx.sessionQuery.listSessions = async () => {
    throw new Error('persistence down');
  };
  ctx.sessions.list = () => {
    throw new Error('store down');
  };
  const toolkit = makeToolkit(ctx);
  const handler = sessionTelecomFetchHandler(CHANNEL, toolkit.rpcHandler, console, toWireError);
  const body = await envelope(await post(handler, ENDPOINTS.list, { rpcId: 'r3', method: ENDPOINTS.list, payload: {} }));
  assert.equal(body.result.ok, false, '未捕获异常必须变成 ok:false');
  assert.equal(body.result.error.code, 'gateway/internal');
});

test('0.4 WebServer requires a live owner Peer, including when the legacy checker still exists', async () => {
  for (const connection of [{}, { requestRejection: () => undefined }]) {
    let route;
    let calls = 0;
    const { mountSessionTelecomWebRoute } = await import('../lib/web-rpc.js');
    mountSessionTelecomWebRoute({
      webServer: { register(value) { route = value; } }, connection,
    }, { handler: () => { calls++; return { ok: true, value: 'owner' }; } });
    assert.equal(route.auth, 'required');
    const signal = new AbortController().signal;
    const body = { type: 'client-request', method: ENDPOINTS.self, rpcId: 'owner-test', payload: {} };
    for (const peer of [undefined, {}, { principal: { kind: 'guest' }, signal },
      { principal: { kind: 'owner' }, signal: AbortSignal.abort() }]) {
      assert.equal((await bridgeRoundTrip(route, body, peer)).status, 403);
    }
    assert.equal(calls, 0);
    const response = await bridgeRoundTrip(route, body, { principal: { kind: 'owner' }, signal });
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).result.value, 'owner');
    assert.equal(calls, 1);
  }
});

test('apply：把通道挂到 webServer（prefix 路由）并在 ctx.effect 里清理', async () => {
  const target = makeFakeSession({ id: 's-apply', createdAt: 1 });
  const agent = makeFakeAgent(target, { status: 'idle' });
  const routes = [];
  let disposed = 0;
  const controller = makeFakeSessionController();
  const ctx = makeCtx({
    sessions: [target],
    agents: [agent],
    sessionController: controller,
    webServer: {
      register(route) {
        routes.push(route);
        return () => {
          disposed++;
        };
      },
    },
  });

  const toolkit = apply(ctx, { env: {} });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].kind, 'prefix');
  assert.equal(routes[0].path, CHANNEL);
  assert.equal(ctx.effects.length, 1, '必须注册一个清理 effect');
  assert.equal(toolkit.profile, 'web');

  // 挂载后的 handler 真的能跑通（假 node:http req/res + 真 bridge）
  const res = await bridgeRoundTrip(routes[0], {
    rpcId: 'rpc-mount',
    method: ENDPOINTS.send,
    payload: { targetSessionId: 's-apply', text: '经路由投递' },
  }, { principal: { kind: 'owner' }, signal: new AbortController().signal });
  assert.equal(res.status, 200);
  const body = JSON.parse(res.body);
  assert.equal(body.rpcId, 'rpc-mount');
  assert.equal(body.result.ok, true);
  assert.equal(body.result.value.delivered, true);
  assert.equal(controller.calls.length, 1);
  assert.equal(controller.calls[0].request.mode, 'steer');
  assert.deepEqual(agent.calls, []);

  // 清理（cordis 语义：effect 注册的 setup 返回 disposer，由 fiber 调用）
  assert.equal(disposed, 0);
  ctx.disposers[0]();
  assert.equal(disposed, 1);
});

test('no alternative rpc.handle entry when the authenticated WebServer route is unavailable', () => {
  for (const webServer of [undefined, { register() { throw new Error('route unavailable'); } }]) {
    const calls = [];
    const ctx = makeCtx({ webServer, connection: { rpc: { handle: (...args) => calls.push(args) } } });
    apply(ctx, { env: {} });
    assert.deepEqual(calls, []);
  }
});

test('apply：webServer.register 返回 Promise<disposer> 时清理仍然幂等可用', async () => {
  let disposed = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const ctx = makeCtx({
    webServer: {
      register() {
        return gate.then(() => () => {
          disposed++;
        });
      },
    },
  });
  apply(ctx, { env: {} });
  const disposer = ctx.disposers[0];
  const first = disposer();
  release();
  await first;
  await disposer();
  assert.equal(disposed, 1, '异步 disposer 只能释放一次');

  assert.equal(typeof toDisposer(undefined), 'function');
  assert.doesNotThrow(() => toDisposer(undefined)());
  assert.doesNotThrow(() => toDisposer(123)());
});

test('apply：register 抛错时不崩，effect 仍然注册（可清理）', () => {
  const ctx = makeCtx({
    webServer: {
      register() {
        throw new Error('route table full');
      },
    },
  });
  assert.doesNotThrow(() => apply(ctx, { env: {} }));
  assert.equal(ctx.effects.length, 1);
  assert.doesNotThrow(() => ctx.disposers[0]());
});

// 让 webServer 路由的 bridge 在没有真 socket 的情况下跑完一轮。
async function bridgeRoundTrip(route, body, peer) {
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const req = {
    method: 'POST',
    url: `${CHANNEL}/${body.method}`,
    headers: {
      host: '127.0.0.1:19387',
      'content-type': 'application/json',
      'content-length': String(payload.length),
    },
    async *[Symbol.asyncIterator]() {
      yield payload;
    },
    destroy() {},
  };
  const chunks = [];
  const res = {
    writableEnded: false,
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers;
      return res;
    },
    write(chunk) {
      chunks.push(Buffer.from(chunk));
      return true;
    },
    end() {
      res.writableEnded = true;
    },
    on() {
      return res;
    },
    off() {
      return res;
    },
    once() {
      return res;
    },
  };
  await route.handler(req, res, peer);
  return { status: res.status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') };
}

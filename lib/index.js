import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  SESSION_TELECOM_ENDPOINTS,
  SESSION_TELECOM_ERROR_CODES,
  SESSION_TELECOM_NAME,
  SESSION_TELECOM_RPC_CHANNEL,
} from './api.js';
import { toWireError, ToolkitError } from './errors.js';
import { deliverToSession, hasSessionSubagentOwner, supportsPromptDelivery, normalizeSendMode } from './deliver.js';
import { createSessionRegistry, envSelfSessionId, resolveSelfId, tryGet } from './session-registry.js';
import { createSessionReader } from './session-reader.js';
import { registerSessionTelecomTool } from './tool.js';
import { createWakeRegistry } from './wake.js';
import { createRestartControl } from './restart.js';
import { installRestartTriggers } from './restart-triggers.js';
import { mountSessionTelecomWebRoute } from './web-rpc.js';

export const name = SESSION_TELECOM_NAME;

// Resolve the controller at send time so a missing service cannot block read-only features.
export const inject = ['sessions', 'agents', 'webServer'];
export const pluginVersion = readOwnVersion();

export function createSessionTelecom(ctx, options = {}) {
  const onWarn = typeof options.onWarn === 'function' ? options.onWarn : () => {};
  const log = resolveLogger(ctx, options);
  const env = options.env ?? process.env;
  const version = options.version ?? pluginVersion;
  const profile = options.profile ?? detectProfile(ctx, env);
  // 显式 selfSessionId 优先；其次 DSH_SESSION_ID（本机实测存在，但不保证）；最后老实 null。
  const selfSessionId = resolveSelfId(options.selfSessionId) ?? envSelfSessionId(env);
  const registry = createSessionRegistry(ctx, {
    onWarn,
    selfSessionId,
  });
  const restart = createRestartControl(ctx, { warn: error => log.warn?.('dsh-session-telecom: restart: %s', String(error)) });
  const reader = createSessionReader(ctx, { maxReadBytes: options.maxReadBytes });
  /**
   * 工具级唤醒（wake:'tool'）。默认**不打断**目标；只有调用方显式传 wake:'tool' 才会登记。
   * 注入点留给单测/e2e；正式运行时由 apply() 安装 tools/execute 中间件。
   */
  const wake = options.wakeRegistry ?? createWakeRegistry(ctx, {
    onWarn,
    ...(options.wake === undefined ? {} : { enabled: options.wake !== false }),
    ...(options.wakeTtlMs === undefined ? {} : { ttlMs: options.wakeTtlMs }),
  });

  async function listSessions(_payload, signal) {
    return registry.list(signal);
  }

  // Both entry points respect a configured delivery restriction. Model tools
  // supply their own caller identity and never inherit the UI's fallback.
  function deliver(scope, payload, input = {}) {
    return deliverToSession(scope, payload, {
      ...input,
      delivery: options.delivery,
      sessionController: options.sessionController,
      senderPrefix: options.senderPrefix,
      wakeRegistry: wake,
    });
  }

  function sendMessage(payload, signal, extra) {
    return deliver(ctx, {
      ...payload,
      senderSessionId: extra?.senderSessionId ?? payload?.senderSessionId ?? selfSessionId,
    }, { signal });
  }

  function selfInfo() {
    const controller = options.sessionController ?? tryGet(ctx, 'sessionController');
    return {
      sessionId: selfSessionId, profile, pluginVersion: version, delivery: 'prompt',
      promptPath: supportsPromptDelivery(options.delivery) && typeof controller?.prompt === 'function',
    };
  }

  /**
   * endpoint → value。**总是**返回 {ok:true,value} 或 {ok:false,error}，永不抛。
   * @param {string} endpoint - SESSION_TELECOM_ENDPOINTS 里的值。
   * @param {object} payload
   * @param {AbortSignal} [signal]
   * @param {object} [extra] - 传输层补充信息（当前只有 senderSessionId）。
   */
  async function dispatch(endpoint, payload = {}, signal, extra) {
    if (signal?.aborted) {
      return fail(new ToolkitError(SESSION_TELECOM_ERROR_CODES.cancelled, 'request was cancelled', {}));
    }
    try {
      switch (endpoint) {
        case SESSION_TELECOM_ENDPOINTS.list:
          return ok(await listSessions(payload, signal));
        case SESSION_TELECOM_ENDPOINTS.send:
          return ok(await sendMessage(payload, signal, extra));
        case SESSION_TELECOM_ENDPOINTS.read:
          return ok(await reader.read(payload, signal));
        case SESSION_TELECOM_ENDPOINTS.self:
          return ok(selfInfo());
        case SESSION_TELECOM_ENDPOINTS.restartPreferences:
          return ok(restart?.preferences() ?? { available: false });
        case SESSION_TELECOM_ENDPOINTS.setRestartPreferences:
          if (!restart) throw new ToolkitError('restart/unavailable', '此宿主不支持桌面重启设置。');
          return ok(restart.setPreferences(payload));
        default:
          return fail(new ToolkitError(
            SESSION_TELECOM_ERROR_CODES.badRequest,
            `unknown endpoint: ${String(endpoint)}`,
            { endpoint: typeof endpoint === 'string' ? endpoint : null },
          ));
      }
    } catch (error) {
      return fail(error);
    }
  }

  /** 统一的错误出口：先记日志，再转成 wire 形状。 */
  function fail(error) {
    const wire = toWireError(error);
    if (!(error instanceof ToolkitError)) {
      log.error?.('dsh-session-telecom: endpoint failed: %s', error?.stack ?? String(error));
    } else if (wire.code !== SESSION_TELECOM_ERROR_CODES.badRequest) {
      log.warn?.('dsh-session-telecom: %s (%s)', wire.message, wire.code);
    }
    return { ok: false, error: wire };
  }

  async function rpc(method, payload, rpcOptions = {}) {
    const result = await dispatch(method, payload, rpcOptions.signal, {
      senderSessionId: rpcOptions.senderSessionId,
    });
    return {
      type: 'server-response',
      rpcId: typeof rpcOptions.rpcId === 'string' ? rpcOptions.rpcId : 'test-rpc',
      result,
    };
  }

  return {
    ctx,
    profile,
    pluginVersion: version,
    selfSessionId,
    endpoints: SESSION_TELECOM_ENDPOINTS,
    dispatch,
    rpc,
    rpcHandler: dispatch,
    deliver,
    listSessions,
    readSession: reader.read,
    sendMessage,
    selfInfo,
    wake,
    restart,
    toWireError,
  };
}

/**
 * cordis 插件入口。
 * @param {object} ctx
 * @param {object} [options] - 见 createSessionTelecom（宿主不传，测试/e2e 可传）。
 * @returns {object} 与 createSessionTelecom 同形的 toolkit。
 */
export function apply(ctx, options = {}) {
  const toolkit = createSessionTelecom(ctx, options);
  const log = resolveLogger(ctx, options);

  if (toolkit.restart) {
    installRestartTriggers(ctx, toolkit.restart);
    ctx.effect(() => toolkit.restart.dispose, 'dsh-session-telecom: clear cleanly stopped turns');
    ctx.on('agent/status', toolkit.restart.activityChanged);
    ctx.on('agent/inbox/inserted', toolkit.restart.activityChanged);
    ctx.on('session/event', (session, event) => {
      toolkit.restart.observe(session, event);
      if (event.type === 'job/registered') toolkit.restart.activityChanged();
      if ((event.type === 'user/message' && event.data.source?.kind === 'user') ||
          (event.type === 'agent/inbox/spliced' && event.data.inserted?.some(message => message.source?.kind === 'user'))) {
        toolkit.restart.newInput(session);
      }
    });
    ctx.inject(['sessionController'], scope => {
      scope.effect(() => {
        const stop = new AbortController();
        toolkit.restart.recover(stop.signal).catch(error => {
          if (!stop.signal.aborted) log.warn?.('dsh-session-telecom: recovery: %s', String(error));
        });
        return () => stop.abort();
      }, 'dsh-session-telecom: resume pending restart');
    });
  }

  // Only the authenticated WebServer route may expose the RPC endpoints.
  let disposeRpc;
  try {
    disposeRpc = mountSessionTelecomWebRoute(ctx, {
      channel: SESSION_TELECOM_RPC_CHANNEL,
      handler: toolkit.rpcHandler,
      log,
      toError: toWireError,
    });
  } catch (mountError) {
    log.warn?.('dsh-session-telecom: webServer route mount failed: %s', String(mountError));
  }
  // 等宿主 tools 服务就绪，再借用它的 schema helper；本包不安装、复制或打包内核。
  // 卸载会取消未完成的加载，接口不可用只停用模型工具，不影响 RPC 与 UI。
  if (options.registerTool !== false) {
    registerSessionTelecomTool(ctx, toolkit, undefined, {
      onWarn: (error) => log.warn?.('dsh-session-telecom: model tool disabled: %s', String(error)),
      ...(options.maxTextBytes === undefined ? {} : { maxTextBytes: options.maxTextBytes }),
      ...(options.listLimit === undefined ? {} : { listLimit: options.listLimit }),
      ...(options.senderPrefix === undefined ? {} : { senderPrefix: options.senderPrefix }),
    });
  }

  // 工具级唤醒：装 tools/execute 中间件。默认不打断任何工具；只有 send 显式传 wake:'tool'
  // 且目标正在运行时，才会结束目标当前那次（几次）工具调用，让消息在下一个 step 立刻被领取。
  // 见 lib/wake.js。装不上（精简运行时没有 tools/execute 事件）只降级为"永不工具级唤醒"。
  let disposeWake;
  try {
    disposeWake = toolkit.wake?.install?.();
  } catch (wakeError) {
    log.warn?.('dsh-session-telecom: tool-level wake unavailable: %s', String(wakeError));
  }

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => {
      try {
        disposeWake?.();
      } catch (error) {
        log.warn?.('dsh-session-telecom: wake dispose failed: %s', String(error));
      }
      try {
        disposeRpc?.();
      } catch (error) {
        log.warn?.('dsh-session-telecom: rpc dispose failed: %s', String(error));
      }
    }, 'dsh-session-telecom: host');
  }

  return toolkit;
}

/** 取 logger：优先 cordis 的 ctx.logger(name)，退回 console。 */
export function resolveLogger(ctx, options = {}) {
  if (options.logger !== undefined) return options.logger;
  try {
    if (typeof ctx?.logger === 'function') {
      const logger = ctx.logger(SESSION_TELECOM_NAME);
      if (logger !== undefined && logger !== null) return logger;
    }
  } catch {
    /* 落到 console */
  }
  return console;
}

export function detectProfile(ctx, env = process.env) {
  const profile = tryGet(ctx, 'profileContext')?.name;
  if (profile === 'desktop' || profile === 'web') return profile;
  return env?.DSH_PROFILE === 'desktop' ? 'desktop' : 'web';
}

/** 读自身 package.json 的 version；读不到就 '0.0.0'。 */
function readOwnVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version.length > 0 ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function ok(value) {
  return { ok: true, value };
}

export { SESSION_TELECOM_ENDPOINTS, SESSION_TELECOM_RPC_CHANNEL, SESSION_TELECOM_ERROR_CODES, ToolkitError };
export { deliverToSession, hasSessionSubagentOwner, normalizeSendMode };
export { createSessionRegistry, envSelfSessionId, mountSessionTelecomWebRoute };
export { createSessionReader };
export default { name, inject, apply };

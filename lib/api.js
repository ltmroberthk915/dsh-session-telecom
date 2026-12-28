// Shared Desktop/Web RPC contract.

export const SESSION_TELECOM_RPC_CHANNEL = '/dsh-session-telecom';

/** endpoint 名（信封里的 method 字段，也是 URL 的最后一段）。 */
export const SESSION_TELECOM_ENDPOINTS = Object.freeze({
  /** sessions/list → { sessions: [...], selfSessionId: string|null } */
  list: 'sessions/list',
  /** sessions/send → { delivered: true, ... } */
  send: 'sessions/send',
  /** sessions/read → bounded transcript; does not wake a saved session */
  read: 'sessions/read',
  /** self/info → { sessionId: string|null, profile, pluginVersion } */
  self: 'self/info',
  restartPreferences: 'restart/preferences',
  setRestartPreferences: 'restart/set-preferences',
});

/** 插件身份（与 package.json 的 name 一致，客户端注册 id 也用它）。 */
export const SESSION_TELECOM_NAME = 'dsh-session-telecom';

/** RPC 请求体上限：4 MB（与 dsh-client-connection 的 /api 传输同量级）。 */
export const SESSION_TELECOM_BODY_MAX = 4 * 1024 * 1024;

/** steer inserts at the next step. queue waits for the next turn. */
export const SESSION_TELECOM_SEND_MODES = Object.freeze(['steer', 'queue']);

/** Only an explicit tool wake may interrupt a pending step. */
export const SESSION_TELECOM_WAKE_MODES = Object.freeze(['none', 'tool']);

export const SESSION_TELECOM_ERROR_CODES = Object.freeze({
  badRequest: 'bad-request',
  sessionNotFound: 'session/not-found',
  archived: 'session/archived',
  agentBusy: 'session/agent-busy',
  writerHeld: 'session/writer-held',
  readUnavailable: 'session/read-unavailable',
  cancelled: 'cancelled',
  internal: 'gateway/internal',
});

import { randomUUID } from 'node:crypto';
import { SESSION_TELECOM_ERROR_CODES as CODES, SESSION_TELECOM_SEND_MODES } from './api.js';
import { ToolkitError, badRequest, cancelled, sessionNotFound } from './errors.js';
import { tryGet } from './session-registry.js';
import { normalizeWakeMode } from './wake.js';

export function normalizeSendMode(value = 'steer') {
  if (!SESSION_TELECOM_SEND_MODES.includes(value)) {
    throw badRequest('mode must be steer or queue', { field: 'mode' });
  }
  return value;
}

// An old profile that forced direct Agent delivery must not silently send a user prompt.
export function supportsPromptDelivery(value) {
  return value === undefined || value === 'prompt' || value === 'auto';
}

export function hasSessionSubagentOwner(session) {
  return session?.header?.origin === 'subagent';
}

export function attributionLine(senderSessionId) {
  return `[由 ${senderSessionId || '未知会话'} 发送]\n`;
}

function assertUnarchived(ctx, sessionId) {
  if (tryGet(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(sessionId)) {
    throw new ToolkitError(CODES.archived, '目标会话已归档，请先取消归档。', { sessionId });
  }
}

// A sender must be verifiable without resuming it or reading its transcript.
async function knownSender(ctx, id, signal) {
  if (!id) return null;
  try {
    const live = tryGet(ctx, 'sessions')?.get?.(id) ?? tryGet(ctx, 'agents')?.get?.(id)?.session;
    const record = live ?? await tryGet(ctx, 'sessionPersistence')?.stat?.(id, { signal });
    return (record?.header?.id ?? record?.id) === id ? id : null;
  } catch {
    // If the lookup fails only an unattributed notification can be sent.
    return null;
  }
}

/** Queue or steer through the host. It owns restoration, permissions and request deduplication. */
export async function deliverToSession(ctx, payload, options = {}) {
  const signal = options.signal ?? new AbortController().signal;
  if (signal.aborted) throw cancelled();
  const targetSessionId = trimString(payload?.targetSessionId);
  const body = trimString(payload?.text);
  if (!targetSessionId) throw badRequest('targetSessionId is required', { field: 'targetSessionId' });
  if (!body) throw badRequest('text must contain non-whitespace characters', { field: 'text' });
  if (!supportsPromptDelivery(options.delivery) || !supportsPromptDelivery(payload?.delivery)) {
    throw badRequest('Unsupported delivery strategy. Remove the override to use sessionController.prompt.', { field: 'delivery' });
  }
  const mode = normalizeSendMode(payload.mode);
  const wake = normalizeWakeMode(payload.wake);
  if (mode === 'queue' && wake === 'tool') {
    throw badRequest('wake:tool requires steer delivery', { field: 'wake' });
  }
  if (payload.requestId !== undefined && !trimString(payload.requestId)) {
    throw badRequest('requestId must be a nonblank string', { field: 'requestId' });
  }
  assertUnarchived(ctx, targetSessionId);
  const requested = trimString(payload.senderSessionId);
  const senderSessionId = await knownSender(ctx, requested, signal);
  if (signal.aborted) throw cancelled();
  if (payload.expectReply === true && !senderSessionId) {
    throw badRequest('expectReply requires a known senderSessionId; use read to retrieve an answer', {});
  }

  let text = (payload.senderPrefix ?? options.senderPrefix) === false ? body : attributionLine(senderSessionId) + body;
  if (payload.expectReply === true) {
    text += `\n\n[本地答复不会自动回传，请用 session_telecom action=send targetSessionId=${JSON.stringify(senderSessionId)} 回传实质答复，无需回执。]`;
  }

  const controller = options.sessionController ?? tryGet(ctx, 'sessionController');
  if (typeof controller?.prompt !== 'function') {
    throw new ToolkitError(CODES.internal, 'sessionController.prompt is unavailable. Use a DSH Desktop or Web profile.', { targetSessionId });
  }
  const requestId = payload.requestId ?? `toolkit-${randomUUID()}`;
  const agents = tryGet(ctx, 'agents');
  const previous = agents?.get?.(targetSessionId);
  const live = previous != null;
  // A generated ID cannot be a retry. Skip the existing log for a live recipient.
  const before = payload.requestId === undefined ? previous?.session?.seq : undefined;
  // The archive state may have changed during the sender lookup.
  assertUnarchived(ctx, targetSessionId);
  let receipt;
  try {
    receipt = await controller.prompt({
      sessionId: targetSessionId, requestId, mode, content: [{ type: 'text', text }],
    }, signal);
  } catch (error) {
    if (signal.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw cancelled();
    if (error?.code === CODES.sessionNotFound || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
      throw sessionNotFound(targetSessionId);
    }
    const code = typeof error?.code === 'string' && error.code ? error.code : CODES.internal;
    throw new ToolkitError(code, messageOf(error), { ...error?.details, sessionId: targetSessionId, requestId });
  }
  if (receipt?.accepted !== true) {
    throw new ToolkitError(CODES.internal, 'sessionController.prompt did not confirm acceptance', { targetSessionId, requestId });
  }

  // From this point on, no optional observation may turn acceptance into a retry.
  let outcome;
  if (wake === 'tool') {
    try {
      outcome = options.wakeRegistry?.request({ targetSessionId, senderSessionId, requestId });
    } catch {
      // A normal steer still reaches the next step.
    }
  }
  const result = {
    delivered: true, targetSessionId, mode, live, resumed: !live,
    delivery: 'session-controller', requestId, messageId: requestId, messageIdSource: 'request-id',
    sourceKind: 'user', senderSessionId, senderApplied: false,
    ...(requested && !senderSessionId ? { senderDropped: { requested, reason: 'unknown-session' } } : {}),
    wake, wakeArmed: outcome?.armed === true, wakeFired: outcome?.fired === true,
    liveNow: false, status: null, persisted: false, persistence: 'controller-accepted',
  };
  try {
    const agent = agents?.get?.(targetSessionId);
    result.liveNow = agent != null;
    result.status = agent?.status ?? null;
    const sessions = tryGet(ctx, 'sessions');
    const session = sessions?.get?.(targetSessionId) ?? agent?.session;
    if (session && typeof sessions?.flush === 'function' && await sessions.flush(session) !== false) {
      const found = findReceipt(session, requestId, session === previous?.session ? before : undefined);
      if (found) Object.assign(result, found);
    }
  } catch (error) {
    result.flushError = messageOf(error);
  }
  return result;
}

// An inbox splice confirms storage even before the next step claims it.
// Ignore inherited history in forks, as the host does when checking request IDs.
function findReceipt(session, requestId, from = session.inheritedEventCount ?? 0) {
  for (const event of session.snapshotEvents(from)) {
    const messages = event.type === 'agent/inbox/spliced' ? event.data.inserted
      : event.type === 'user/message' ? [event.data] : [];
    const message = messages.find(m => m.source?.kind === 'user' && m.source.rpcId === requestId);
    if (typeof message?.id === 'string' && message.id) {
      return {
        messageId: message.id, messageIdSource: 'session-log', persisted: true, persistence: 'session-log',
        ...(Number.isSafeInteger(event.seq) ? { seq: event.seq } : {}),
      };
    }
  }
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

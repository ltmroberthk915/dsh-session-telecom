import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hasSessionSubagentOwner } from './deliver.js';
import { tryGet } from './session-registry.js';

const NATIVE = '@deepseek-ai/dsh-session-auto-resume';
const CONTINUE_TEXT = '上次工作因桌面异常退出而中断。请先检查已有进度和未完成操作的实际结果，继续原任务。不要重复已成功的操作，也不要绕过需要用户确认的步骤。';

// Publish one complete record. An exclusive restart must not replace another request.
export function publish(file, value, exclusive) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true });
    if (exclusive) linkSync(temp, file);
    else renameSync(temp, file);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

export function readPending(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

// The bundle can be scheduled to start later in this same Host. Do not race
// its startup scan or override an official "ask" or "off" decision.
export function nativeRecovery(ctx) {
  if (tryGet(ctx, 'sessionAutoResume')) return true;
  if (tryGet(ctx, 'profileContext')?.startedBundles?.includes(NATIVE)) return true;
  for (const row of tryGet(ctx, 'loader')?.entries?.() ?? []) {
    if (row.options?.name === NATIVE && !row.options.disabled) return true;
  }
  return false;
}

function carries(event, matches) {
  return (event.type === 'user/message' && matches(event.data)) ||
    (event.type === 'agent/inbox/spliced' && event.data.inserted.some(matches));
}

const native = message => message?.source?.kind === 'session-auto-resume';

export function hasReceipt(events, requestId) {
  const matches = message => message?.source?.kind === 'user' && message.source.rpcId === requestId;
  return events.some(event => carries(event, matches));
}

// Check the receipt and turn boundaries on the same snapshot. A continuation
// can finish before the installer or the model provider reports back.
export function deliveryState(ctx, agent, ticket, automatic) {
  const events = agent.session.snapshotEvents();
  if (hasReceipt(events, ticket.requestId)) return 'received';
  if (tryGet(ctx, 'workspaceRegistry')?.archivedSessionIds?.includes(ticket.sessionId) ||
      hasSessionSubagentOwner(agent.session)) return 'superseded';
  const start = events.findLast(e => e.type === 'turn/start');
  const end = events.findLast(e => e.type === 'turn/end');
  const reason = end?.data.reason;
  const interrupted = start && (!end || end.seq < start.seq || reason?.kind === 'interrupted' ||
    (reason?.kind === 'aborted' && reason.reason?.kind === 'disposed'));
  if (automatic) {
    if (nativeRecovery(ctx) || !interrupted || start.seq !== ticket.startSeq ||
        start.data.turn !== ticket.turn || agent.status === 'running' ||
        agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length ||
        events.some(e => e.seq > start.seq && carries(e, native))) return 'superseded';
  } else if ((interrupted && nativeRecovery(ctx)) || agent.inbox?.nextTurn?.some(native) ||
      events.some(e => (ticket.afterSeq == null || e.seq > ticket.afterSeq) &&
        (carries(e, native) || (ticket.afterSeq != null && e.type === 'turn/start')))) {
    return 'superseded';
  }
  return 'ready';
}

// Only this profile's unfinished turns are indexed. No history scan, copied
// conversation text or direct access to the host's session storage is needed.
export function createCrashRecovery(ctx, runtime, { selectionOf, enabled, warn }) {
  const directory = join(runtime.directory, 'interrupted');
  const filename = id => join(directory, createHash('sha256').update(id).digest('hex') + '.json');
  const live = new Map();
  const resuming = new Set();
  const current = marker => readPending(filename(marker.sessionId))?.requestId === marker.requestId;
  function forget(marker) {
    if (current(marker)) rmSync(filename(marker.sessionId), { force: true });
  }
  function clear(id) {
    const marker = live.get(id);
    if (marker) {
      live.delete(id);
      forget(marker);
    }
  }

  function observe(session, event) {
    if (event.type !== 'turn/start' && event.type !== 'turn/end') return;
    const sessionId = session.header.id;
    try {
      if (event.type === 'turn/end') {
        if (live.get(sessionId)?.turn === event.data.turn) clear(sessionId);
        return;
      }
      // Do not arm a fresh automatic retry for the continuation itself.
      if (resuming.delete(sessionId) || !enabled() || nativeRecovery(ctx)) return;
      const agent = tryGet(ctx, 'agents')?.get(sessionId);
      if (agent?.session !== session || hasSessionSubagentOwner(session) ||
          !Number.isSafeInteger(event.seq) || !Number.isSafeInteger(event.data.turn)) return;
      const marker = {
        version: 1, origin: runtime.boot, sessionId, startSeq: event.seq, turn: event.data.turn,
        selection: selectionOf(agent), requestId: randomUUID(),
      };
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      publish(filename(sessionId), marker, false);
      live.set(sessionId, marker);
    } catch (error) { warn(error); }
  }

  async function recover(reservedId, signal, resume) {
    if (!existsSync(directory)) return;
    const files = readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    async function worker() {
      while (files.length && !signal.aborted) {
        const file = join(directory, files.pop());
        try {
          const marker = readPending(file);
          if (!marker || marker.origin === runtime.boot) continue;
          if (marker.version !== 1 || !marker.sessionId || filename(marker.sessionId) !== file ||
              !marker.requestId || !marker.selection || !Number.isSafeInteger(marker.startSeq) ||
              !Number.isSafeInteger(marker.turn)) throw new Error('无效的会话恢复记录。');
          // A planned restart owns this session even if the installer fails,
          // the user declines a conflict, or the ticket must wait for a receipt.
          if (marker.sessionId !== reservedId && enabled() && !nativeRecovery(ctx)) {
            await resume({ ...marker, text: CONTINUE_TEXT }, () => enabled() && current(marker));
          }
          forget(marker);
        } catch (error) {
          if (!signal.aborted) warn(error);
        }
      }
    }
    await Promise.all([worker(), worker()]);
  }
  return {
    observe, recover,
    async send(id, send) {
      resuming.add(id);
      try {
        const result = await send();
        if (!result?.accepted) resuming.delete(id);
        return result;
      } catch (error) {
        resuming.delete(id);
        throw error;
      }
    },
    // A normal shutdown or hot unload does not constitute a crash.
    dispose() {
      for (const id of live.keys()) {
        try { clear(id); } catch (error) { warn(error); }
      }
    },
  };
}

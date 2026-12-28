import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { deliverToSession, hasSessionSubagentOwner } from '../lib/index.js';
import { agentBusy } from '../lib/errors.js';

test('restart guards identify subagents by Session header origin', () => {
  for (const session of [null, {}, { header: {} }, { header: { parentSession: 'fork-source' } }]) {
    assert.equal(hasSessionSubagentOwner(session), false);
  }
  assert.equal(hasSessionSubagentOwner({ header: { origin: 'subagent' } }), true);
  assert.equal(hasSessionSubagentOwner({ header: { origin: 'subagent', parentSession: 'parent' } }), true);
  const error = agentBusy('child');
  assert.equal(error.code, 'session/agent-busy');
  assert.equal(error.details.reason, 'use subagent delivery for this child session');
  assert.equal(error.details.sessionId, 'child');
});

test('the 0.4 controller assigns its own prompt source, identity and principal', async t => {
  const root = process.env.DSH_KERNEL_ROOT ?? join(homedir(), '.dsh', 'profiles', 'node_modules');
  const pkg = join(root, '@deepseek-ai/dsh-api-session-controller');
  const manifest = join(pkg, 'package.json');
  if (!existsSync(manifest) || !/^0\.4\./.test(JSON.parse(readFileSync(manifest, 'utf8')).version)) {
    return t.skip('Set DSH_KERNEL_ROOT to the optional DSH 0.4 node_modules directory');
  }
  const { SessionController } = await import(pathToFileURL(join(pkg, 'lib/index.js')).href);
  for (const mode of ['queue', 'steer']) {
    const calls = [];
    const principal = { kind: 'owner' };
    // Exercise the real validation and source assignment, replacing only model execution.
    const sessionController = {
      ctx: { invocation: { peer: { principal } } },
      prompt: SessionController.prototype.prompt,
      commands: { prompt(request, source) {
        calls.push({ request, source });
        return { accepted: true };
      } },
    };
    const sender = { header: { id: 'sender' } };
    const ctx = { sessionController, sessions: { get: id => id === sender.header.id ? sender : undefined } };
    const result = await deliverToSession(ctx, {
      targetSessionId: 'target', senderSessionId: 'sender', mode, requestId: 'stable-id', text: 'hello',
      source: { kind: 'agent-message', senderSessionId: 'forged' }, principal: { kind: 'guest' },
    });
    assert.equal(result.delivery, 'session-controller');
    assert.equal(result.messageId, 'stable-id');
    assert.equal(result.persisted, false);
    assert.deepEqual(calls, [{
      request: { sessionId: 'target', mode, requestId: 'stable-id', content: [{ type: 'text', text: '[由 sender 发送]\nhello' }] },
      source: { kind: 'user', rpcId: 'stable-id' },
    }]);
  }
});

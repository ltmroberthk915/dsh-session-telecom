# Defer a message until the recipient’s next turn

[queue.patch](queue.patch) is a prototype against [DeepSeek Harness a27af8b](https://github.com/deepseek-ai/deepseek-harness/commit/a27af8b2726eccfcbdbffc1c79b5100248bb81bc). It changes `session_send_message` in the optional Web tool. It leaves the tool disabled by default and adds no new target or read permissions.

Suppose a second session finishes a review while the first is applying a change. Sending the review as steering input can change the plan mid-turn. Use `{"session_id":"target-session-id","message":"Review the new test results.","mode":"queue"}` to deliver the review in the next turn. Omit `mode` or use `steer` for the existing next-step behavior. In either case, the sender receives an inbox receipt. It does not wait for completion.

## Reproduce on Windows

Use a clean checkout at the linked revision and DSH Desktop 0.4.0-rc.1. Keep the two downloaded files in a separate writable folder. In PowerShell, set `$bundle` to that folder and `$desktop` to the full path of the packaged Desktop executable. Run the following from the Harness checkout.

```powershell
git apply --check "$bundle/queue.patch"
git apply "$bundle/queue.patch"
$env:ELECTRON_RUN_AS_NODE = '1'
try {
  & $desktop --expose-internals "$bundle/verify-queue.cjs" | Out-Host
} finally {
  Remove-Item Env:ELECTRON_RUN_AS_NODE
}
```

[verify-queue.cjs](verify-queue.cjs) loads the edited tool through an isolated profile using the packaged Host and an offline model adapter. The stock tool stays disabled in that profile. The test holds the recipient inside an active turn and sends four messages from a different working directory. It checks the in-memory inbox, persisted insertion events, caller attribution, receipts and delivery after the first turn ends. It uses disposable session data. No production chat, API key or model provider is needed.

| Input | Unmodified source in this probe | Patched source |
| --- | --- | --- |
| Omitted mode | Next step | Next step |
| `steer` | Next step | Next step |
| `queue` | Next step | Next turn |
| Invalid mode | Next step | Rejected before delivery |

The baseline ignored the extra field supplied by the fixture. On the patched run, the recipient consumed each of the three valid messages once. No retry guarantee is implied.

The patch includes upstream unit cases and English and Chinese documentation. The isolated Host comparison, syntax checks, bilingual pairing check, and forward and reverse patch checks passed. The full monorepo test suite, Vitest cases, generated tool catalog and recorded-session snapshot refresh remain for upstream integration.

## What can move upstream next

The patch changes delivery timing only. The following capabilities can be considered independently.

| Capability | Condition for retiring the plugin code |
| --- | --- |
| Cross-project read and session picker | A user can grant read access to one target, inspect a bounded recent history and usage without activating it, then revoke access. |
| Reply routing | A user can choose the target and request a reply using the actual sender identity. Automatic reply loops remain disabled. |
| Interruptible waits | The host can interrupt only an explicitly interruptible pending call after checking the accepted message and target. No unrelated call or entire turn is cancelled. |
| Planned restart | The desktop can resume the original session once after a confirmed successful update, with a durable receipt and no conflict with crash recovery. |

Retire each matching path only once a released Host supports it and the same regression cases pass. Keep a platform adapter only for external installers that still require one.

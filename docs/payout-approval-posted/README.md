# Payout approval under Posted

The kit lists a task touched by `escrow_payout_approval` once under **Posted**. The web timeline shows why an approval was refused or what the CLI confirmed. A saved approval does not confirm payment. Check `task.settlement.payment_status` in `task_get` for `disbursed`.

| View | Before | After |
| --- | --- | --- |
| Web, desktop | ![Before: Posted has no task](web-desktop-before.png) | ![After: Posted has one task and the calls are expanded](web-desktop-after.png) |
| Web, phone | ![Before: no task under Posted on a phone](web-phone-before.png) | ![After: one task under Posted on a phone](web-phone-after.png) |
| Terminal | ![Before: no task in the Posted list](tui-before.png) | ![After: one task in the Posted list](tui-after.png) |

The review fix also shows that an uncertain payout approval did not spend money. See the [desktop alert and draft](web-desktop-uncertain.png), [phone alert and draft](web-phone-uncertain.png), and [terminal alert](tui-uncertain.png).

## Reproduce

1. Run `bun run tui:test` to prepare the terminal client's pinned dependencies and build the kit.
2. Run `python3 docs/payout-approval-posted/capture.py before` and then `python3 docs/payout-approval-posted/capture.py after`. The capture uses Playwright Firefox, tmux, zutty, an X display, and ImageMagick. Before removes only the new Posted entry in a temporary copy. Run `python3 docs/payout-approval-posted/capture.py uncertain` for the alert and draft after a simulated lost reply. Set `CAPTURE_DIR` to write the images to another folder and leave the committed ones unchanged.
3. Run `bun run test test/payout-approval.test.ts test/payout-approval-recovery.test.ts src/core/policy.test.ts test/console-projection.test.ts --reporter=json` to check the CLI response, restart, and projection contracts.

[The offline host](host.mjs) scripts a clock refusal and then a fresh request after the clock is fixed. The fake CLI returns the refusal and a saved approval for the same task. The capture does not reach TaskFast, unlock a wallet, or transfer funds. [CLI fixture provenance](../../test/fixtures/cli/gh1047/README.md) records which envelopes came from the release.

## Ledger outcomes

| CLI result | Ledger | Next step |
| --- | --- | --- |
| Matching recorded approval, no new approval needed, or no review clock | Done for this invocation | Check the payment status on the task. |
| Known refusal | Failed, no spend | Follow the correction before requesting another approval. |
| Interruption or unverifiable result | Uncertain, no replay | Inspect the task and wait for a fresh approval request before trying again. |

The key is `payout-approval:<task UUID>:<Pi task ID>`, with a lowercase task UUID. The write lane reserves it before dispatch and records the conversation. A fresh Pi tool task can renew an expired approval. The upgrade keeps stored `settle` keys and conversation results. It marks an interrupted reservation uncertain.

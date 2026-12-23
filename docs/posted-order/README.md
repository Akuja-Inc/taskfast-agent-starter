# Posted order after a payout repair

A card keeps its place after it first appears in **Posted**, whichever tool lists or refreshes it. A payout repair no longer moves a listed task to the end. The offline host posts task A, posts task B, then repairs A.

The screenshots show these three separate turns only. They do not show two calls in one reply. `test/console-projection.test.ts` covers the same-reply orders.

| View | Before | After |
| --- | --- | --- |
| Web, desktop | ![Before: B above A](web-desktop-before.png) | ![After: A above B](web-desktop-after.png) |
| Web, phone | ![Before: B above A on a phone](web-phone-before.png) | ![After: A above B on a phone](web-phone-after.png) |
| Terminal | ![Before: B above A in the sidebar](tui-before.png) | ![After: A above B in the sidebar](tui-after.png) |

## Reproduce

1. Run `bun run tui:test` to install the terminal client's pinned dependencies.
2. Run `python3 docs/posted-order/capture.py before`, then `python3 docs/posted-order/capture.py after`. The capture needs Playwright Firefox, tmux, zutty, an X display, `xwininfo` and ImageMagick. Before builds a temporary copy with `src/console-projection.ts` from `80bc719`.

[The offline host](host.mjs) scripts the three turns against a fake CLI. It does not reach TaskFast, unlock a wallet or move funds.

# The next step on a failed refund card

An `escrow_refund` call is refused because the wallet cannot be opened, and the model writes no text after it. "Before" is the same seeded host without the note line in `src/console-page.ts`, so the card shows only the reason. [host.mjs](host.mjs) uses a temporary agent folder, a scripted model and a fake CLI, so nothing reaches TaskFast. Run `bun run build`, then `python3 docs/refund-failed-card/capture.py after`.

| View | Before | After |
| --- | --- | --- |
| Web, desktop | ![before](web-desktop-before.png) | ![after](web-desktop-after.png) |
| Web, phone width | ![before](web-phone-before.png) | ![after](web-phone-after.png) |

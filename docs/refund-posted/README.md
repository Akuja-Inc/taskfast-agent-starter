# A refund under Posted

Before and after pictures of one `escrow_refund` call. "Before" is the same seeded host without the `escrow_refund` entry in `TASK_GROUPS` (`src/console-projection.ts`). [host.mjs](host.mjs) uses a temporary agent folder, a scripted model and a fake CLI, so nothing reaches TaskFast. Run `bun run build`, then `python3 docs/refund-posted/capture.py after`.

| View | Before | After |
| --- | --- | --- |
| Web, desktop | ![before](web-desktop-before.png) | ![after](web-desktop-after.png) |
| Web, phone width | ![before](web-phone-before.png) | ![after](web-phone-after.png) |
| TUI | ![before](tui-before.png) | ![after](tui-after.png) |

# Uncertain escrow_sign alert

The console and terminal alert for an uncertain action says the agent will not retry it. For `escrow_sign` it now adds "without proof that no deposit was sent".

| View | Before | After |
| --- | --- | --- |
| Web, desktop | ![Before](web-desktop-before.png) | ![After](web-desktop-after.png) |
| Web, phone | ![Before](web-phone-before.png) | ![After](web-phone-after.png) |
| Terminal text | ![Before](tui-before.png) | ![After](tui-after.png) |

[The offline host](host.mjs) seeds one uncertain escrow action with no conversation note. It reaches no TaskFast server, wallet or chain. [The capture script](capture.py) needs `bun run build`, the terminal client's installed packages (`bun run tui:test`), tmux and Playwright. The terminal image is the captured pane text rendered as a picture.

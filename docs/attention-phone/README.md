# Attention alert controls on a phone (#288)

A long action key pushed Fix this and Mark checked off a 390 px screen. Both buttons also showed as blank squares at every width, because the base button padding left no room for the icon.

The images come from the fixture in `test/console-attention-browser.test.ts`: one uncertain payout approval, with no model, store, CLI or account. `*-before.png` is the page at `05ff54c`, `*-after.png` is the page with this change, both in Chromium at 390 and 1440 px.

Run the check with a local Chromium. The test is skipped when `TASKFAST_BROWSER` is not set, as in CI.

```bash
TASKFAST_BROWSER=/path/to/chromium bun run vitest run test/console-attention-browser.test.ts
```

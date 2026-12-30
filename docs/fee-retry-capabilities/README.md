# The unavailable list on a skill page after the fee retry change

PR #275 let the agent run `fee retry`, so "signed fee recovery" leaves the list of what it can't use. "Before" is [ebc53a2](https://github.com/Akuja-Inc/taskfast-agent-starter/blob/ebc53a213a443022f8ca07f277ae19cbb840fb11/src/console-capabilities-page.ts) and "after" is [310d97f](https://github.com/Akuja-Inc/taskfast-agent-starter/blob/310d97faeff5d77ff6ecff40b30bd9620c0ebb71/src/console-capabilities-page.ts). These were retaken from both revisions with stub data, so they are not the images first posted on #275.

[capture.mjs](capture.mjs) serves the built console page with a stub skill, so nothing reaches TaskFast. The old revisions don't hold the script, so build each in its own worktree and run the script from this checkout:

```sh
git fetch origin refs/pull/275/head
for pair in before:ebc53a2 after:310d97f; do
  label="${pair%:*}"
  git worktree add --detach "/tmp/fee-$label" "${pair#*:}"
  (cd "/tmp/fee-$label" && bun install --frozen-lockfile)
  node docs/fee-retry-capabilities/capture.mjs "/tmp/fee-$label" "$label" /tmp/fee-shots
done
```

The PNGs land in `/tmp/fee-shots`. Set `TASKFAST_BROWSER` to a Chromium binary if `google-chrome` is not on the path. Remove the two worktrees with `git worktree remove` when done.

| View | Before | After |
| --- | --- | --- |
| Desktop | ![before, desktop](skill-desktop-before.png) | ![after, desktop](skill-desktop-after.png) |
| Phone width | ![before, phone](skill-phone-before.png) | ![after, phone](skill-phone-after.png) |

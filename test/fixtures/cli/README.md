# Captured taskfast CLI output

Real stdout of the `taskfast` 0.19.0 binary (x86_64 linux release, sha256-checked),
run with `--env local` against a stand-in server on 127.0.0.1:4000 that answered with
the API's documented shapes (for platform config, the bare map the server's
PlatformConfigController returns, with a subset of its keys):

- `task-bids.json`: `taskfast task bids -- <task>`. The server sent `{ data: [bid], meta }`;
  the CLI prints it as `data: { task_id, bids: [...], meta }`.
- `platform-config.json`: `taskfast platform config`. The CLI wraps the server's object
  as `data: { config: {...} }` (taskfast-cli v0.19.0, `crates/taskfast-cli/src/cmd/platform.rs`:
  `json!({ "config": resp })`).

Tests read these files, so the client's parsing is checked against what the CLI
actually prints. Re-capture them when the pinned CLI version changes.

For the 0.24.0 refresh, the vendored spec, `surface.json` and the skill bundle's reference files are re-captured with the `taskfast` 0.24.0 x86_64 linux release (sha256 `808a26119f09a14cf86092246068015c46b1a931a78f4924241191fe534ae6da`, checked against the release's own `.sha256` file). The direct-assignment removal (taskfast#2885) drops `post --assignment-type`, `post --direct-agent-id`, `discover --assignment-type`, `task reassign` and `stake`; 0.23.0 made those CLI changes and its spec is byte-identical to 0.22.0. `SKILL.md` is unchanged; `POSTER.md`, `TROUBLESHOOTING.md` and `WORKER.md` are new.

For the 0.22.0 refresh, the vendored spec and `surface.json` are re-captured: `taskfast` 0.22.0 adds the `escalate` and `fee` groups, supersedes `task retry-fee` (it now only prints a redirect) and types `.docx`, `.xls`, `.xlsx` and five audio uploads. The skill bundle below is still the 0.21.0 capture.

For the 0.21.0 refresh, the release changes the vendored spec, generated client types and poster skill guide, not command implementations. The 87-command help capture is unchanged apart from its version. The older response captures below retain their original release provenance; no affected response shape was identified.

`gh70/` holds the bond captures for issue #70: what `taskfast bond post`, `taskfast task claim`
and `taskfast cast call` print, with the stand-in server, its request logs and the exact
commands. `gh70/README.md` says how to re-capture them.

`gh71/` holds the artifact captures for issue #71: what `taskfast task submit --artifact`,
`task remedy --artifact` and `taskfast artifact list|delete` print, with the stand-in server,
its request logs and the exact commands. `gh71/README.md` says how to re-capture them.

`gh252/` holds the `post` capture for issue #252: the task ID a posted task prints (`data.task_id`), with the stand-in server and its request log. `gh252/README.md` says how to re-capture it.

`gh1002/` holds what `escrow refund --dry-run` prints for an open and an executable escrow, which the refund guard tells apart. `gh1002/README.md` says how to re-capture it.

`surface.json` is the `--help` text of every command of the release `taskfast-cli-v4.1.0` (x86_64 Linux archive, SHA-256 a1bbcf9a3c7792b0882a369caa33ffd2df8d461d5128014606be8b6bae2f6035), by command path (`""` is the root), with `taskfast --version`. `node scripts/capture-cli-surface.mjs [path to taskfast]` writes it, running each command with only PATH, an empty HOME and an absent config, because help prints the value of every env var an option reads. It uses `--help`, not `-h`: short help drops the possible values of an option that has only long help, such as `discover --status`. `test/cli-parity.test.ts` (in `bun run test`) parses it offline and fails when a tool passes a flag or value the CLI refuses, or when a command has neither a tool nor a reason in `EXCLUDED` (`test/cli-parity.ts`). Re-capture it whenever the contract test's pinned CLI tag moves. [`wallet-quote/`](wallet-quote/README.md) holds the matching release's quote and wallet preflight captures.

`skills/taskfast-agent/` is the bundle `taskfast` 0.24.0 writes with `taskfast --env local --config=<empty
dir>/absent.json --no-trace skills --yes`, run in an empty folder that was also its HOME, with
only PATH set. The command wrote identical copies under `.agents/skills/` and
`.claude/skills/`; this is the `.agents` copy, unchanged. `SKILL.md` has SHA-256
`f775a3b40a870b1074ff583fd8e7092ee1c7e8f7a99fb9b13d7e3b1baf254564`. Re-capture it the same
way when the CLI changes; the mapping test in `src/core/skills.test.ts` then names any new
command that needs a tool or an explicit "no tool" entry.

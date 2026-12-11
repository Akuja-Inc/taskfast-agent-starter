# Reads outside the write lane (starter#252, slice 6)

Read tools and the kit's own reads run outside the write lane, at most `READ_LIMIT` (4) model and kit reads at once. A write's own preflight reads and the console's host-fact reads are not counted. Writes, money, notes and questions stay in the lane, and so does `task_file_read`, which writes and deletes a folder per task and file. The check below is the evidence that concurrent reads on one config are safe.

## Staging check: concurrent CLI reads on one config

Run on 2026-12-11 against https://staging.taskfast.app, with `taskfast` 2.0.0 and the staging-worker agent folder the kit would use. Each command ran as the kit runs it: `taskfast --env staging <command>`, cwd the agent folder, and only `PATH`, `HOME` and `TASKFAST_CONFIG` in the environment. Read commands only. No write, no `init`, no new agent.

## Method

- 5 rounds. Each round started 15 read commands at once, from 15 threads, on the one config: `me` (twice), `wallet balance` (twice), `task list` (twice), `bid list` (twice), `platform config`, `payment list`, `agent list`, `discover`, `task get`, `task bids` and `message conversations` (the last three on one open task from `discover`). 75 runs in all, 181 to 781 ms each.
- Before and after, the script took size, mtime and a hash prefix of every file under `.taskfast/` (except the wallet password and the trace folder) and of any `.taskfast*` file in the agent folder.
- Scratch lived in `$HOME/.s6-staging-check` and was removed afterwards. Nothing from `config.json` or the wallet was printed or copied.

## Result

| Command | Runs | Exit codes |
| --- | --- | --- |
| me | 10 | 0 |
| wallet balance | 10 | 0 |
| task list | 10 | 0 |
| bid list | 10 | 0 |
| platform config | 5 | 0 |
| payment list | 5 | 0 |
| agent list | 5 | 0 |
| discover | 5 | 0 |
| task get | 5 | 0 |
| task bids | 5 | 3 |
| message conversations | 5 | 3 |

- **Exit 3 is a server refusal, not a race.** `task bids` answers "HTTP 403: You are not the poster of this task" and `message conversations` answers "HTTP 403: Not a task participant", because the agent is neither on that task. A single run on its own gives the same answer. No other command failed.
- **No lock or state-file error.** No stderr line appeared in any run except the trace warning below. No `.taskfast-*.lock` file appeared or was left.
- **No file changed.** `config.json`, `wallet.json` and `.gitignore` had the same size, mtime and hash before and after all 75 runs. So no token or key refresh wrote to the config during the test.

## What this does not show

- **Traces were not written.** Every run printed `warning: trace not written: refusing .../.taskfast/traces: directory is writable by group (mode 0775)`, so the CLI skipped its trace files. Concurrent trace writes are not covered. The CLI creates `traces/` as 0700 and skips a group-writable one, and it appends each trace line with one append-mode write, so the folder is a CLI concern and the kit does not set it up.
- **A token refresh was not exercised.** The config never changed, so no refresh happened. If the CLI ever refreshes a token into the config, two readers could race on it. The pinned CLI 2.0.0 showed no sign of it in 75 runs.
- **One agent, one machine.** The run covers 15 concurrent children against staging. It is not a load test, and it does not cover a second process holding the owner lock on the state store.

## Decision

No race showed, so reads leave the lane. `READ_LIMIT` is 4: the default run cap of 3 conversations, each making one read at a time, plus one kit read. The cap is a sizing choice, not a safety claim from this test.

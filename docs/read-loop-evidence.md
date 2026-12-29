# Marketplace read loop evidence

The CLI trace for trial `56c90b558222`, agent `p07`, has uninterrupted runs of 13 `task list` calls and 9 `task get` calls. It does not record the model requests, arguments or reply bodies. The offline test repeats those lengths with a scripted model, fixed replies and a CLI recorder. It reproduces one possible cause without claiming to identify the source of every trial call.

| Event | Model read on the same job conversation | Before | After |
| --- | --- | ---: | ---: |
| First bid | `task list --kind=posted` | 13 | 4 |
| Next bid | `task get -- <task_id>` | 9 | 4 |

The red A1 receipt records both call counts on the same run. On both sides the startup `me` call is separate, both bids finish at attempt zero, and there are no unexpected commands. The fixed run requests fresh data for all eight reads. It does not call the model again to ask for a final answer. These are dispatch counts for one deterministic replay, not server throughput or a staging traffic estimate.

Reproduce with `bun run test src/core/read-loop.test.ts --reporter=json`. The test uses Pi Durable and SQLite. It does not use a running TaskFast server, a wallet, or a live model provider.

## Turn transitions

The guard keeps comparison state in memory for the current conversation and placed input. It stores fingerprints, not replies. It grants no permission to dispatch or retry a write.

| Previous state | Input or result | What the guard does | What Pi or policy retains |
| --- | --- | --- | --- |
| Any | New run, placed steer or reopen | Start with no baseline or pending claim. | Pi retains submissions. Policy retains the ledger and notes. |
| Comparing | New request or changed result | Save its latest fingerprint and reset the streak. | The model gets the fresh result. |
| Comparing | Failed, incomplete or non-read result | Clear the comparison. Do not vote to end the turn. | The model gets the result or error. |
| Comparing | Unchanged read | Count the repeat. Warn at two and ask to stop at three. For a batch, every call must vote. | Pi completes issued tools and saves their results. |
| Comparing | Known `bond_pending` claim refusal | Hold termination for that claim across unrelated writes. Do not count unchanged reads while it is pending. | Policy records the existing known refusal and can admit a fresh attempt. |
| Pending claim | That claim succeeds or gets a different result | Resume comparison from a fresh baseline. | Policy records the actual outcome and refuses unsafe retries as before. |
| Stop vote | A bid is already queued, or arrives just after the run ends | No admission change. | Pi atomically settles the run and starts selected queued inputs. Later inputs start normally. |

The CLI capture at `test/fixtures/cli/gh70/claim-bond-pending.json` identifies `bond_pending` inside a `validation` refusal. The read-loop guard recognizes that specific wait. It does not add a retry code to policy, a timer, or a turn limit for a pending claim. The model can finish the turn, resume progress with a confirmed claim, or receive new input. The existing CLI timeout still bounds each command, not the whole exempt turn.

## Hand-break checks

Each row names independently applied edits. For each edit, the named test failed once with that edit in place. After restoring all lines, the same file passed all 10 tests.

| Test | One-line edits that made it fail |
| --- | --- |
| Distinguishes task order from changed work | Stop sorting object keys; stop sorting task rows; compare key presence instead of result fingerprints; omit the request from its key. |
| Separates empty pages from unknown reads | Accept a missing or malformed task list; accept a missing task; accept unknown wallet room; fill in a missing run identity; keep old fingerprints after unknown data. |
| Isolates overlapping runs and starts cold on reopen | Omit the placed input from the run identity. |
| Runs a bid queued during the terminating read once | Omit the termination control from the tool result. |
| Ends unchanged trial reads | Increase the stop threshold by one. |
| Ends an unchanged batch but lets a mixed round continue | Vote to stop even when the read changed. |
| Shows the wait reason for alternating reads | Delay the warning until three repeats. |
| Preserves the bond pending claim retry | Ignore a pending claim; clear it on an unrelated write; keep it after a different refusal. |

The hand-break checks do not exercise eviction at the maximum map size or an abort between the snapshot and vote. Neither is needed to establish the reported replay counts.

# Marketplace read loop evidence

The CLI trace for trial `56c90b558222`, agent `p07`, has uninterrupted runs of 13 `task list` calls and 9 `task get` calls. The offline test uses those lengths with a scripted model, fixed replies and a CLI recorder.

The same agent's saved conversation in `.pi-state/staging/state.sqlite` contains 405 consecutive OpenRouter model calls to `task_list` with `{"kind":"mine"}` within one input. Each has a distinct tool call ID, a matched successful result and the same complete JSON value. The excerpt omits call IDs and shows only the list, kind and count:

```text
assistant → task_list {"kind":"mine"}
tool result → {"kind":"mine","tasks":[],"meta":{"total_count":0}}
assistant → task_list {"kind":"mine"}
tool result → {"kind":"mine","tasks":[],"meta":{"total_count":0}}
assistant → task_list {"kind":"mine"}
tool result → {"kind":"mine","tasks":[],"meta":{"total_count":0}}
assistant → task_list {"kind":"mine"}
tool result → {"kind":"mine","tasks":[],"meta":{"total_count":0}}
```

The conversation proves that the model issued these repeated reads. It does not attribute every trial command or measure what a new trial would save.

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
| Comparing | Failed, incomplete, unsupported or non-read result | Clear the comparison. Do not vote to end the turn. | The model gets the result or error. |
| Comparing | An unobserved tool or whole round | At the next observed round, clear the comparison. | Pi runs the intervening tools normally. |
| Comparing | Unchanged read | Count the repeat. Warn at two and ask to stop at three. For a batch, every call must vote. | Pi completes issued tools and saves their results. The warning comes first, before fields Pi may truncate. |
| Comparing | Known `bond_pending` claim refusal | Skip comparison on the next five `task_get` calls for that task only. | Policy records the existing known refusal and can admit a fresh attempt. |
| Pending claim | That claim succeeds, gets a different result, or the agent turns down the task | End the exception. | Policy records the actual outcome and refuses unsafe retries as before. |
| Stop vote | A bid is already queued, or arrives just after the run ends | No admission change. | Pi atomically settles the run and starts selected queued inputs. Later inputs start normally. |

The CLI capture at `test/fixtures/cli/gh70/claim-bond-pending.json` identifies `bond_pending` inside a `validation` refusal. Five targeted reads cover one check before posting a bond and four before retrying the claim. Each pending task has its own allowance. Repeating the same refusal does not renew that allowance. Unrelated lists and task details follow the ordinary stop rule. The guard does not add a retry code to policy, a timer, or a global turn limit.

List collections follow the CLI v4.1.0 command outputs and the schemas in `test/fixtures/openapi.yaml`. The `message conversations` command nests the server collection at `conversations.conversations`. Each comparable row has a text `id`. Empty pages are valid, but a missing collection or a row with no ID is not. The fixtures identify `balance.checked_at` as the time of the read. No other read-time field was identified. The model still receives it. The fixtures' `submission.evaluation.evaluated_at` is an evaluation timestamp, not a read timestamp, so it remains comparable. Changes to money, deadlines and other result fields also remain visible to the comparison.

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

Round one added failing regressions for skipped rounds and slots, 17 rotating keys, malformed pages and claim grace. Hand-breaks also disabled bid comparison or wallet comparison, reordered bids in the fingerprint, and accepted unknown wallet room. The corresponding tests failed. Restoring the guard passed all 23 tests.

Round two added controls for each allowed collection, time-varying wallet results, two interleaved pending tasks, and results larger than Pi's 50 KiB retention limit. The following changes each made the related test fail:

| Test | One-line edits that made it fail |
| --- | --- |
| Usable pages and unsupported reads | Accept a missing collection, accept rows with no ID, or compare unsupported tools. |
| Wallet check timestamp | Include the check time, or omit the whole balance object. |
| Task-scoped grace | Replace the pending tasks, clear all tasks after a refusal or a decline, or borrow another task's grace. |
| Large replies | Put the reason last, or report a conditional vote as a completed stop. |

Restoring the guard passed all 45 focused tests. The hand-break checks do not exercise eviction at the maximum number of tracked conversations or an abort between the snapshot and vote.

## Summary

What changed.

## What this work built

Each `archify-pr` command is `node <archify-pr skill folder>/bin/archify-pr.mjs`, and that folder is usually `~/.agents/skills/archify-pr`. After the PR opens, run `archify-pr pr attach <pr> --manifest <out>/pr-pack.receipt.json --target body` so that Archify puts its diagram between the two marker lines below. If `archify-pr pr preflight` returns `materiality.shouldOffer: false`, write `N/A — no behavior delta` in place of the two marker lines. Keep lifecycle lines outside them. If the attach step fails or the skill is not installed, report it and draw no diagram by hand. Then delete this paragraph.

<!-- archify-pr-pack:start -->
<!-- archify-pr-pack:end -->

## Source issue

Fill the marker line below. Replace `#` with the issue number. Keep the marker on its own line, never inside a code fence. Pick exactly one form, then delete the guidance bullets:

Part of #

- `Part of #N` — first/middle PR in a stack (does not close the issue).
- `Closes #N` / `Fixes #N` / `Resolves #N` — final PR for the issue (closes it).
- `Refs #N` — related work only. It does NOT close anything.

## Ready for review (definition of done)

Opening a PR for review asserts the work is DONE, not that it is far enough along for a reviewer to finish it. Every box below is met before the PR leaves draft. An unmet box is a draft PR, not a review finding.

- [ ] **Acceptance criteria are written down and MET.** Not deferred, not "worth confirming later", not filed under "still open". An unsettled criterion is settled before review, with whoever owns the call.
- [ ] **One coherent behavior slice works end to end**, exercised against the real boundary.
- [ ] **Tests assert persisted outcomes and failure recovery**, not success-shaped markup. A test that passes both before and after the fix proves nothing.
- [ ] **TUI and console changes run `bun run tui:test`** when `src/tui/` or the console API changes: `bun run typecheck` and `bun run test` cover only the pure TUI modules, and CI does not run `bun run tui:test`.
- [ ] **Unrelated feature expansion moved to another PR.** Defect repairs for this change stay.

## Contract proof

### Scope satisfied
- [ ] Yes
- Notes:

### Non-goals respected
- [ ] Yes
- Notes:

### Canon constraints checked
- [ ] Policy permanence: conversation reset or compaction never erases actions, spend or notes
- [ ] Reserve before dispatch, with a meaningful action key
- [ ] Only known refusals are retried; success and uncertain actions never repeat
- [ ] Code sets every amount, never the model
- [ ] Model values never become CLI flags
- [ ] ACK means durable admission, not model completion
- [ ] One CLI child per command, with only `PATH`, `HOME` and `TASKFAST_CONFIG` in its environment
- [ ] Pi packages stay exactly pinned
- Notes:

### Failure cases covered
- [ ] Missing config
- [ ] Malformed config
- [ ] Empty strings / nils
- [ ] Retryable external failure (stream, CLI child)
- [ ] Permanent invalid input
- [ ] Race / partial write / lost event
- [ ] Idempotency
- Notes:

For stateful changes, link the transition table and its tests. Cover the relevant state/event/outcome combinations, enabled controls, side effects, and information retained through failed retries. Name the source of external API status values and size units. For stateless changes, explain why this does not apply.

### Tests
- Result: `bun run check` → `Test Files  N passed (N) | Tests  N passed (N)`, or `N/A — Markdown-only change` when every changed file is Markdown (required CI checks still run).
- [ ] Happy path
- [ ] Negative cases
- [ ] Regression cases
- [ ] Deployment / flag behavior if touched

## Deployment / flag readiness

- Required env vars:
- Optional env vars:
- Behavior while flag OFF:
- Behavior while flag ON:
- What blocks production enablement:

## Reviewer traps

Specific areas that reviewers must inspect:
-
-
-

## Evidence (situational)

Apply **A + D** to every PR; apply **B** and **C** by risk surface:

- **A — body evidence (always):** the Summary, the Source-issue marker, the **What this work built** Archify diagram, the **Tests result**, and the Contract proof. Behavioral PRs require the diagram; if `archify-pr pr preflight` returns `materiality.shouldOffer: false`, write `N/A — no behavior delta`. For Markdown-only PRs, write `N/A — Markdown-only change` under Tests and Evidence.
- **D — gates (always):** merge only when the PR's required `CI` workflow checks are green.
- **B — visual (required for TUI / console changes):** any `src/tui/` or console change MUST include before/after screenshots or a GIF in this PR. Commit the images under `docs/` and embed them here as images pinned to a commit SHA; a bare link is not enough:
- **C — reproducible (situational):** logic / policy / money-math changes → one repro command (`run X`, expect `Y`) or a self-verifying fixture:
- **Markdown-only** → write `N/A — Markdown-only change` here (keep the section).
- **Config changes** → record the validation you ran.

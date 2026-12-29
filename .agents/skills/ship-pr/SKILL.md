---
name: ship-pr
description: "Take a change in this starter kit from request to an opened pull request: fetch the latest main, branch per change, implement test-first where the change allows, run `bun run check`, capture proof of work, and open the PR from `.github/PULL_REQUEST_TEMPLATE.md` with every slot filled. Use when asked to ship a PR, open a PR for a change, or take a branch to merge-ready in this repo. NOT for watching, fixing or merging a PR that is already open (use landing-a-pr). NOT for creating or configuring an agent (use setting-up-an-agent), or starting, watching or fixing a running one (use running-an-agent)."
---

# Ship a PR

This skill takes one change from a clean main checkout to an opened pull request, and stops there: watching checks, answering review comments and merging belong to `landing-a-pr`.

## 1. Start from a clean main checkout

`git fetch origin main`, then create one branch per change off `origin/main` and switch to it. Confirm `git branch --show-current` does not print `main`; never commit to main. If the work already sits on a branch, rebase it onto the fresh `origin/main` so the later push is fast-forward. Run `gh pr list` first so you do not duplicate a PR that already covers the same change.

## 2. Implement test-first where the change allows

Write the failing vitest case first, then the code that passes it. Read `AGENTS.md` ("Rules the code depends on") before touching `src/core/`, and `INTENT.md` for what to choose when a change is unclear; a design choice the request does not settle goes back to the user with each option's pro and con. For policy or storage changes, cover persistent-store restart and ownership checks, not only mocked model calls. Keep a clarity pass in its own PR (use `simplify`), not mixed into this change. When a change alters a rule that `AGENTS.md` states, put `AGENTS.md` in the write scope and edit the rule in the same PR. For a flow with several exits, write a table of each exit and who records what, and inject a failure at the last call before the commit.

## 3. Run `bun run check`

`bun run check` is the composite gate: typecheck, test, the skill check, the prose-wrap check and the lessons-ledger check. Fix everything it reports before committing. `bun run typecheck` and `bun run test` alone are not the gate.

## 4. Generated and captured files

`providers.json` and `src/core/providers.ts` are generated: change `scripts/gen-providers.mjs` and run `node scripts/gen-providers.mjs`, never the outputs. `test/fixtures/cli/` holds real CLI output: re-capture it the way its README says when the CLI contract changes, and never edit a capture to make a test pass.

## 5. Capture proof of work

`.github/PULL_REQUEST_TEMPLATE.md` defines the evidence classes and owns their exact slot wording, including the N/A wording for a class that does not apply. Fill every slot:

| Class | When | What |
|---|---|---|
| A | Always | Body evidence: the Summary, the source-issue marker, the Archify diagram, the `bun run check` result and the Contract proof. |
| B | TUI or console changes | A screenshot under `docs/`, pinned to the commit SHA it was captured at. |
| C | Logic, policy or money-math changes | One repro command another person can run. |
| D | Always | Gates: the PR's required `CI` workflow checks green. |

Update and run each evidence host under `docs/` in the same change as the interface that it calls.

Never claim live staging or production validation from local tests. A live run needs the user's permission in this request, and the PR reports exactly what was exercised, nothing more.

## 6. Commit

The commit message must complete the sentence "... applying this change will ...", for example "applying this change will refuse absolute wallet references at startup". Before committing, `git status` shows only what you mean to commit, and the staged diff contains no credentials, no agent folders and no live state.

## 7. Open the PR

Open it with `gh pr create`, using `.github/PULL_REQUEST_TEMPLATE.md` as the body with every slot filled. Keep `Closes #N` and `Part of #N` markers out of fenced code blocks: tooling reads them only outside a fence. **What this work built** holds the diagram that Archify makes from the code. Each `archify-pr` command is `node <archify-pr skill folder>/bin/archify-pr.mjs`, and that folder is usually `~/.agents/skills/archify-pr`. Before the PR opens, run `archify-pr pr preflight --repo-root . --base origin/main --head HEAD --json`. When `materiality.shouldOffer` is false, replace the two marker lines of the template with `N/A — no behavior delta`. When a later preflight returns true and the section holds the N/A line, put the two empty marker lines back in its place before the attach. When it is true, keep the marker lines empty, build the pack as the `archify-pr` skill says, and run `archify-pr pr attach <pr> --manifest <out>/pr-pack.receipt.json --target body` as the first action after the PR opens. After each push or base change, run preflight, build and attach again. After an attach, edit only the live body (`gh pr view <pr> --json body`), never a saved file, because a saved file erases the diagram. If attach fails or the skill is not installed, report it and draw no diagram by hand.

Report the PR URL and stop there. When the user wants it merged, watched or its comments answered, continue with `landing-a-pr`.

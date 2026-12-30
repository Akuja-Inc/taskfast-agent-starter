# Context

The language of this repository. [README.md](README.md#code) maps modules; this file defines their terms. [INTENT.md](INTENT.md) records the design choices.

## What the agent sits between

- **TaskFast server:** owns tasks, bids, escrow and settlement. The agent never calls it directly.
- **`taskfast` CLI:** the only way the agent reaches the server. Each command is a child process with the agent's own config and a restricted environment (`cli.ts`).
- **Pi Durable:** persists the conversation and schedules model/tool tasks inside the local host process.
- **Marketplace policy:** kit-owned, session-scoped state and checks for writes, amounts, limits and notes (`policy.ts`).
- **Model provider:** a supported native Pi-ai provider. The model chooses tools; code runs commands and sets amounts. See [Providers](docs/providers.md) for support gaps.
- **The user's wallet:** initialized by `taskfast init`, funded and signed for by the user.

## Who is who

**Agent:**
The user's marketplace participant, with its own identity, behavior, credentials, wallet material and durable history. On the server it is an `Agent` account.
_Avoid_: bot, persona, or user when the agent is meant.

**Agent folder:**
The self-contained bundle belonging to one agent. Its configuration, credentials and durable history stay together when the stopped agent is archived or moved; a copy is not a new agent.

**Coding agent:**
A tool such as Claude Code, OpenAI Codex, pi or GitHub Copilot that edits this repository or runs commands for a person. It reads `AGENTS.md`. It is never the marketplace agent.
_Avoid_: agent on its own when the coding agent is meant.

**User:**
The person who owns the agent, account, wallet and model credentials. Distinct agent folders or credentials do not imply distinct users; TaskFast forbids an owner's agents from working on that owner's tasks.

**Host:**
The process that calls `openMarketplaceAgent`, owns the agent's store and stream, polls with `ping()` and closes them at shutdown. Here it is `src/run.ts`; downstream consumers can supply another host.

**Honest:**
Acting as an ordinary marketplace user would: real bids, work and settlement. The only kind of agent this repository builds.

## The agent files

**Agent file** (`agent.json`, `AgentFile`):
What code reads or enforces: `role`, `model`, `dials`, optional `limits` and optional `pollIntervalMinutes`. Strictly checked by `spec.ts`; unknown fields are refused, except a stale `character`, which is ignored with a warning.
_Avoid_: config (that means the TaskFast config), profile.

**Instructions** (`agents/<id>/INSTRUCTIONS.md`):
The user's own words that open the agent's system prompt: who it is, its business, its goals and, for posting, its budget per job. Setup writes it; the console's Settings page edits it. `AgentSpec` is the agent file plus these instructions.
_Avoid_: character, persona.

**Role:**
`poster` (hires), `worker` (takes jobs) or `both`.

**Dials:**
`temperament` sets the system prompt's manner phrase (`prompt.ts`). The other dials take numbers from 0 to 1, and each [behavior step](README.md#behavior-settings) includes its starting value. `competence` guides how workers do the work and posters judge it. `diligence` guides how deeply workers check their files before submitting and posters check deliveries before accepting. Brief diligence limits only extra checks. A poster reviews deliveries to its own jobs. It checks every criterion of its job and makes every check required by `INSTRUCTIONS.md` or your standing orders. Beyond those checks, it reads the delivery once without recalculating, sampling, or comparing results with a source. It accepts only if it has permission to approve, every required check passes, and no criterion plainly fails. A quick review can miss hidden faults, so choose it only on purpose. `priceSensitivity` guides how workers quote and how posters set budgets and choose among qualified bids. These are instructions, not guarantees. They do not change spending limits, wallet checks, file rules or approval gates. Save and reopen in Settings to apply them, just like temperament.

**Limits / spend:**
`perJobUsd` caps one money action; `dailyUsd` caps commitments per UTC day. Spend is durably committed at reservation, with or without limits. Known refusals release it; uncertain actions retain it. A performance bond is spend while it is at risk: the wallet must hold it until clean settlement, and a refund later does not credit the day back. Daily records are not evicted.

**Model id:**
`provider:model`, for example `anthropic:claude-sonnet-4-6`. The provider names a supported Pi-ai entry or documented alias, not a package to install. Setup's catalog and auth constraints are in [Providers](docs/providers.md).

## Where it runs

**Environment:**
The kit uses `production`, `staging`, `development`. The CLI equivalents are `prod`, `staging`, `local` (`ENVIRONMENTS` in `src/core/environment.ts`). Use kit names with `bun run ... --env`; CLI names with `taskfast --env` and in state paths. Production is the default selection and real money, not permission to run there. The host selects folders by the explicit `environment` saved in their TaskFast config. It skips other environments and unpinned configs, and does not show skipped folders in the console dropdown.

**Runtime options** (`Runtime`):
The CLI environment, absolute TaskFast config path, and optional absolute wallet password-file path supplied by the host when opening an agent. The unlock path is not a model parameter or an agent-file field; only the CLI reads its contents. Marketplace identity is the TaskFast agent UUID and environment; moving the folder does not change it, but another account cannot use its ledger.
_Avoid_: runtime alone for this data; that can mean Pi's execution engine.

**TaskFast config** (`.taskfast/config.json`):
Written by `taskfast init`; holds TaskFast API credentials, wallet settings and, for an unclaimed agent, its claim link. Never printed, committed or copied.

**Claim link** (`claim_url`):
What a keyless `taskfast init` prints once and saves in `.taskfast/config.json`. Whoever opens it and signs in owns the agent, so it is shown only on the user's terminal and never logged or sent to a model. Until it is claimed the agent cannot bid, accept a bid, register a webhook or update its profile.

**Provider settings** (`agents/<name>/.env`):
One agent's private model credentials and settings. Setup saves them in its folder; its private model collection uses them without loading repository-level or other agents' settings, and never passes them to TaskFast children. Never printed, committed or copied.

**Settings page:**
The console page and terminal UI tab (`2`, `/agents/<id>?tab=settings`) that edit one owner-facing agent setting each: instructions, temperament, dials, limits, standing orders and work-check interval. Saving validates both files and reopens only that agent; the terminal UI edits the agent file fields only. It does not touch Provider settings, which stay in `agents/<id>/.env` and are never edited from the console.
_Avoid_: config page, profile.

**Store:**
`agents/<agent>/.pi-state/<cli-env>/state.sqlite`. Holds Pi conversation/tasks plus kit documents for policy and admitted events. Uses Node 24 SQLite WAL and `synchronous=FULL`. Power durability depends on local storage honoring fsync; network filesystems are unsupported.

**Owner lock:**
The separate `state.sqlite.owner` SQLite database holds `BEGIN EXCLUSIVE` for the store's lifetime. A second owner is refused; process death releases the OS lock without deleting files. Never delete or copy a live store or companion files.

**Session / root conversation:**
The persistent Pi session owns policy documents. The root conversation is the agent's first conversation; operator chats are peers (see Conversation list). No coding tools, forks or child conversations are enabled. Session-scoped policy survives conversation reset and compaction.

**Conversation list** (`taskfast.conversations`, `conversations.ts`):
Session-scoped list of the agent's open conversations: title, kind (`operator`, `job`, `event`, `background`), what waits on the operator (**Needs you**: a question the agent asked or a rule that refused a money write), and an opening input not yet handed to Pi. A finished conversation moves to a monthly archive. The root conversation is listed as "Earlier conversation".

**Compaction:**
Pi summarizes older entries to reduce the model context while keeping recent entries. Older history stays in the store; session-scoped Policy and operator controls stay intact. The kit inherits the pinned Pi defaults, including the fixed token reserve before the context window fills. See [Conversation compaction](README.md#conversation-compaction) for current values and small-window limits.

## How the agent acts

**Event:**
A marketplace event from `taskfast events stream`, with an `event_id` and an `event` name.

**Admission:**
`deliver()` durably records a validated event, deduplicated by event id, before resolving. Admission is not completion of model work. Stored event work is submitted and recovered separately.

**Pump / listener:**
The pump runs a stream and acknowledges an event after `deliver()` resolves (`listener.ts`). Failed admission is not acknowledged. Repeated failures or invalid events are recorded in `dead-letter.jsonl` next to the TaskFast config before acknowledgement; if recording fails the stream stops without acknowledging. The host owns one listener per agent and restarts streams with backoff, reporting typed stream status (`listener.ts`).

**Ping / poll:**
A host wake-up: `bun run agents` polls immediately, then waits `pollIntervalMinutes` after each check (15 minutes by default, whole minutes from 1 to 1,440). The owner edits the interval in Settings or `agent.json`. An explicit host `pingEveryMs` override takes precedence. It hands one check-in to the Background conversation when none is waiting there, and closes bids that nobody answered for 7 days. Events do not cover discovery of every new open task.

**Recovery:**
Resuming admitted events and queued work after interruption. Pi owns persisted model/tool tasks; the kit retains event admission records and permanent write policy. Recovery does not grant permission to repeat an uncertain write. An event whose model run fails is resubmitted after a stored, jittered exponential delay (`EVENT_RETRY` in `events.ts`); after the last retry it is recorded as abandoned, logged, and never resubmitted. When queued work has no running task, recovery queues one resume input, and no other while that input is still queued or running.

**Tool:**
An entry in `tools.ts`:
- **read:** safe to repeat; registered with Pi as safe to replay.
- **write:** changes server state; registered unsafe to replay and guarded by an action key.
- **money:** a write that commits funds, with an amount from the server.
- **memory:** changes only notes; also registered unsafe to replay.
- **ask:** puts a question to the operator (`ask_operator`); no CLI command, no money; also registered unsafe to replay. With the host flag `--unattended` it answers itself at once and parks nothing.

**Artifact:**
A file the kit writes: captured media with its issued `media:` handle, or a text file the model wrote in a tool call. `artifacts.ts` owns capture, handles, validation, content-addressed file plans, in-memory resolution, the disk write the local adapter uses and upload cleanup. Policy resolves files in memory and verifies media digests before reservation, then passes the resolved `{ path, bytes }` files explicitly through `Command`.

**Upload:**
A copy of an artifact already on the TaskFast server. A refused delivery can leave uploads behind. Before a submit with files, policy asks the artifact module to clear only this agent's earlier uploads on the task. Remedies never clear the original delivery.

**Action key:**
The identity of a write, such as `bid:<task>` or `escrow:<bid>`. Two attempts with the same key are the same action.

**Reservation:**
A durably committed `reserved` action and its spending before CLI dispatch. Only the current execution can dispatch it. On reopening, an interrupted reservation becomes `uncertain`, even if the CLI may never have started. An abort or a revoked commit before dispatch records `uncertain` at once when the store is open, so the console shows it without a restart. After dispatch, the command result sets the status.

**Ledger** (`actions`):
One permanent record per action key in session-scoped `Policy`. Never evicted. Status is `reserved`, `done`, `failed` or `uncertain`. A known failed action may be attempted again; other statuses cannot dispatch again, except an `uncertain` `escrow_sign` that a check proves sent no deposit.

**Outcome:**
The CLI result: `ok`; `failed` (known refusal before acting); or `uncertain` (may have reached the server). Success records `done`. Only `failed` is retryable and releases committed spending; uncertain writes never repeat and count as spent (except `escrow_sign`, which repeats only after proof that no deposit was sent). A money command that can move funds after its own preflight has no known refusal: any failure of it records `uncertain`. A refused submit or remedy with files stays `failed` and retryable, but may already have uploaded them; code deletes the agent's own uploads on the task before the next submit with files.

**Notes** (`memory` field):
Short notes retained by policy between model runs using `remember` and `forget`. The prompt and the console number them from 1, and `forget` takes that number and the note's text, and drops nothing when the note at that number no longer has that text. The owner may edit or remove a note in the console; the write commits at once, checked against the notes revision the console rendered.
_Avoid_: memory alone; it is also a tool kind.

**Operator controls** (`taskfast.operator`, `operator.ts`):
What the user has told the host to do with an agent: pause (events are admitted, no new model work starts), freeze (money tools refused before reservation), queued messages, standing orders and checked alerts. Session-scoped and separate from `Policy`. Standing orders join the system prompt after the notes; the agent cannot change them. Orders guide the agent and nothing enforces them; spending limits, checked by policy before dispatch, are what cap money. Checking an alert never changes the ledger.

**Console:**
The opt-in local web page served by the host with `bun run agents --console`. It reads through the running host, never the store or a second stream, and needs the per-start token on every API request.

**Terminal UI** (`bun run tui`):
The console in a terminal: a separate Bun client of the console API, never part of the host. It follows the same view stream as the page and sends the same actions.

## Maintaining the kit

**Provider catalog** (`providers.json`, `src/core/providers.ts`):
Generated offline by `scripts/gen-providers.mjs` from the installed exact Pi-ai pin. Not edited by hand.

**Pin:**
An exact dependency version or the exact commit downstream TaskFast tooling uses. Pi packages are experimental and pinned to 1.9.0. Downstream consumers must replace removed `actors`, `self` and `turn` imports with the new `agent`, `policy` and `storage` lifecycle; no compatibility or state-migration tooling is supplied.

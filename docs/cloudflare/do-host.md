# The Durable Object host

This is how one owner's agent runs on their own Cloudflare account (#144). It covers the Durable Object (DO) host, the Access check, the CLI Container for every marketplace command, and marketplace events by webhook. The console is read-only. Nothing here has run on a deployed Cloudflare account yet.

## Parts

- **The Worker** (`cloudflare/src/worker.ts`) receives every request. `workerIngress()` in `cloudflare/src/ingress.ts` frames the webhook (method, UTF-8 byte limit, `content-length`, HMAC) and checks the Cloudflare Access token, the origin and then the console token, before any DO is touched. It reads the path of the URL it is given. The only module-level state in the Worker is the Access key cache in `worker.ts`, kept for the life of the isolate; while usable keys are cached, a refetch for an unknown key id happens at most once a minute.
- **The Agent DO** owns the agent's store. `agentHost()` in `cloudflare/src/host.ts` opens it with `openMarketplaceAgent`, on the DO's SQLite storage through Pi's `openDurableObjectSqliteStorage`. A DO is single-instance, so it takes the place of the local owner lock.
- **The CLI Container** (`cloudflare/cli/`) runs the pinned `taskfast` release behind `GET /health` and `POST /run`. Each call gets a fresh folder holding the agent's TaskFast config and, for a signing command only, the keystore and password, laid out as `.taskfast/wallet.json` and `.taskfast/wallet-password`. The Container deletes the folder afterwards. Only the Agent DO's binding reaches it.
- **The marketplace path** is `containerCommand()` in `cloudflare/src/container.ts`. It sends only the commands the kit sends (`COMMANDS`: every tool's, plus policy's upload cleanup and the bond token read) and refuses anything else before it leaves the DO. Policy also runs `escrow refund --dry-run`, which sends nothing, to clear an unconfirmed refund. When the refund has not moved, it reads `eth_chainId` and then one `eth_getTransactionReceipt` with `cast rpc`, to see if the saved transaction reverted. It sends the wallet only with the commands `signs()` in `src/core/cli.ts` names, such as `post`, `fee retry`, `escrow sign`, `task cancel` and `escrow refund`. `task cancel`, `task approve`, `task submit` and `task remedy` still run with no wallet secrets. It maps the CLI's stdout with the same `cliOutcome` as the local host, so `REFUSED` keeps its meaning.

Access and console caveats. A signing key that rotates within a minute of the last certs fetch is refused until the minute passes; the cooldown applies only to an unknown key id while usable keys are cached, the one-minute limit starts after a successful refresh, and while a rotation refresh is running or backing off after a failure a request with an unknown key id gets a retryable 503, not a 403. A cold or expired cache lets each request fetch and verify its own token, each fetch has a 5 second deadline, and a failed fetch backs off for 5 seconds, so during a certs outage requests are refused without a new fetch inside that window. The newest certs fetch to start keeps its keys when two finish out of order. The DO host checks the console token itself and serves the same replies as the local console through `handleConsole`. It answers 405 to any method but GET and 404 to the event stream, until #144 enables writes. The webhook signature is checked over the received bytes, so a body that starts with a byte-order mark still verifies, and a signed body that is not valid UTF-8 answers 400. The path check covers only the URL delivered to the Worker. The unit tests in `cloudflare/src/ingress.test.ts` hand the ingress a request-shaped stub and prove what it does with that URL, dot segments included. Cloudflare edge normalization, on by default for a zone, and `wrangler dev` can collapse dot segments before the Worker runs, and the Worker cannot read the path the client sent. Rejecting a path exactly as the client wrote it is therefore not covered here. Access and the webhook HMAC still apply to every request that reaches the Worker.

Secrets, set with `wrangler secret put`: `CONSOLE_TOKEN` (64 hex characters, the console page's bearer token), `TASKFAST_CONFIG` (the text of the agent's `.taskfast/config.json`), `WEBHOOK_SECRET` (the signing secret `taskfast webhook register` returns once), `MODEL_SETTINGS` (a JSON object of provider settings, like the folder's `.env`), and `WALLET_KEYSTORE` and `WALLET_PASSWORD` (the text of `.taskfast/wallet.json` and the one-line password) for an agent that signs. The config's `environment` must be set and must match `CLI_ENV`; the agent stops with its reason otherwise. The CLI's `production` alias is read as `prod`. Signing needs `keystore_path` set to `.taskfast/wallet.json` or `file:.taskfast/wallet.json` in the config. Vars in `wrangler.jsonc`: `AGENT_ID`, `CLI_ENV` (`prod`, `staging` or `local`), `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`. The owner's `agent.json` and `INSTRUCTIONS.md` go in the git-ignored `cloudflare/agent/` folder and are bundled at deploy.

A provider setting that names a file, such as a Google Vertex credentials file, does not work from a secret. Use a provider whose key is a plain setting. Artifacts need no R2. Policy resolves files in memory through `artifacts.ts` before reservation and, because the Container adapter sets `bytesOnly`, writes nothing here, then passes the exact resolved `{ path, bytes }` files as the third `Command` argument at dispatch. `containerCommand` base64-encodes those supplied bytes into `ContainerCall.files`, without parsing `--artifact` flags or reading disk. Nothing on this host reads the DO's folder back, because the bytes travel in the call, so a submit with files leaves nothing in the DO's `/tmp`. The Container writes the files into its private per-call folder. Five text files of 256 KiB fit in the Container's 2 MiB body limit. The DO's `/tmp` is memory and is lost on eviction; an interrupted reservation still becomes `uncertain` and never replays.

Binary `media:` files currently come only from approved MCP tools, and this host connects no MCP server. When remote MCP arrives, a future R2-backed media store belongs on the artifact module's capture and handle-resolution side, so captured bytes and handles can outlive a turn. Resolved bytes already cross the `Command` seam explicitly, so that storage change needs no policy or tool changes. R2 and remote MCP are not implemented here.

## DO lifecycle

| State | Event | Outcome | Test |
|---|---|---|---|
| New instance | Constructor | Sets an alarm for now if none is set | `smoke.mjs` (local workerd) |
| New instance | First request or alarm | Loads the spec and secrets, opens the store, runs `policy.initialize`, which reads `me` and binds identity | `host.test.ts` "opens the store once" |
| Opening | A second request arrives | Waits for the same open; the store opens once | `host.test.ts` "opens the store once" |
| New instance | A secret is missing or malformed, or `me` fails | Stopped with the reason; the roster shows it, the view answers 409 | `host.test.ts` "shows a stopped agent"; `smoke.mjs` |
| Stopped | Next request or alarm | Tries to open again | `host.test.ts` "shows a stopped agent" |
| Stopped | Alarm | Retries in 60 s. A misconfigured deployment wakes once a minute until it is fixed | `host.test.ts` "shows a stopped agent" |
| Open | Alarm | `ping()`, then waits until idle inside the alarm, then schedules the next check after `pollIntervalMinutes` | `host.test.ts` "runs one work check" |
| Open, paused | Alarm | `ping()` starts no turn; reschedules | covered by `ping()` in `src/core/agent.ts` |
| Open | The model calls a write | Policy reserves, then the Container runs it once; a CLI refusal releases it as `failed` (a paid `bond post` stays `uncertain`, below) | `host.test.ts` "runs one work check" |
| Open | A command the kit never sends | `failed` before anything leaves the DO (`uncertain` for a paid `bond post` with a bad header) | `container.test.ts` "refuses a command the kit never sends", "bond post refused" |
| Open | A signing command with no wallet secrets, other than `task cancel`, `approve`, `submit` and `remedy` | `failed` (`keystore`) before anything leaves the DO (`uncertain` for a paid `bond post`) | `container.test.ts` "sends only payout approval" (`failed`), "refuses a signing command" (`bond post`) |
| Reserved | The Container is cold or fails its health check | `failed` before the command leaves the DO; policy releases the reservation (not for `bond post`, below) | `container.test.ts` "is a known refusal" |
| Reserved | Health passed, then the request fails, answers non-2xx or is unreadable | `uncertain`, spent, never replayed | `container.test.ts` "is uncertain when" |
| Reserved | The CLI cannot reach TaskFast (`network`, exit 6) | `uncertain`, spent, never replayed (a bid with samples follows the upload row below) | `container.test.ts`; [`cli/parity.mjs` spike](https://github.com/Akuja-Inc/taskfast-agent-starter/blob/480876d/spikes/cloudflare/cli/parity.mjs) |
| Reserved | The CLI refuses before a send (`validation`, exit 7) | `failed`; policy releases it (not for `bond post`, below) | `container.test.ts`, `host.test.ts` |
| Reserved | An upload did not finish: `task submit` or `task remedy` answers `upload_not_completed` with no `signed_tx_hash`, or a `bid create --sample` reply holds one of the CLI's error codes in its error envelope and does not say the bid may exist (unreadable output, or a line that only looks like a code, stays `uncertain`) | `failed`; policy releases it, as on a local host | `container.test.ts` "unfinished upload" |
| Reserved | A `bond post` is refused, by the kit before the request leaves the DO or by the CLI | `uncertain`, spent, never replayed, because the CLI may have signed | `container.test.ts` "bond post refused", `src/core/cli.test.ts` |
| Reserved | The refusal says money was sent or may have been sent (`partial.operation` is `fee_transfer` or `escrow_open`) | `uncertain`; the amount stays counted against the spending limit, which is not proof of payment | `test/fee-retry.test.ts`, `src/core/policy.test.ts` |
| Open | Session fails | Stopped with the reason; the next request reopens | `host.ts` (`closed` handler) |
| Evicted between reservation and dispatch | Next instance opens | `policy.initialize` turns `reserved` into `uncertain`, counted as spent, never re-sent | core policy tests; a deployed eviction has not run |
| Evicted mid-turn | Next instance opens | The conversation resumes from Pi's store; the alarm runs the next check | [`restart-proof.mjs` spike](https://github.com/Akuja-Inc/taskfast-agent-starter/blob/480876d/spikes/cloudflare/restart-proof.mjs) |
| Open | Alarm cut off by a deploy or its 15-minute wall-time limit | The alarm set a retry in 60 s before the turn started, so the next check still runs | not run; needs a deploy |
| Restarted | Owner reads | The same ledger and transcript | `smoke.mjs` restart rows |

The Container library retries only its readiness ping (`waitForPort`), never a proxied request: `containerFetch` sends each request once. So a write cannot be sent twice under one dispatch.

## Access and the console token

| Request | Outcome | Test |
|---|---|---|
| No `Cf-Access-Jwt-Assertion` header | 403; no DO is touched | `ingress.test.ts`, `smoke.mjs` |
| Malformed token, `alg` other than RS256 | 403 | `access.test.ts` |
| Signed by an unknown key or another key | 403; with usable keys cached, an unknown key ID refetches the team's keys at most once a minute; with none, each request fetches under a 5 second deadline and backs off 5 seconds after a failure | `access.test.ts` |
| Expired, or not valid yet | 403 | `access.test.ts`, `smoke.mjs` |
| Wrong `aud` | 403 | `access.test.ts`, `smoke.mjs` |
| Wrong `iss` | 403 | `access.test.ts` |
| The team's certs endpoint fails | 403 | `access.test.ts` |
| Valid, page path | The console page with its content policy | `ingress.test.ts` |
| Valid, `/api/` without the console token | 401 | `ingress.test.ts`, `smoke.mjs` |
| Valid, any method but GET | 405 | `ingress.test.ts`, `smoke.mjs` |
| Valid, another site's `Origin` | 403 | `ingress.test.ts` |
| Valid, `/api/agents` or `/api/agents/<id>` | Forwarded to the Agent DO | `ingress.test.ts`, `host.test.ts` |
| `CONSOLE_TOKEN` secret missing or malformed | 500 | `ingress.test.ts` |

## Webhooks

TaskFast posts each marketplace event to `POST /webhooks/taskfast`. That one path sits outside the Access check; its credential is the webhook signing secret.

The Worker answers only the exact path `/webhooks/taskfast` as a webhook. Every other path, such as `/webhooks/taskfast/x`, goes through the Access JWT check like the console (`ingress.test.ts`). The Worker reads the path of `request.url` as it arrives. This kit sets up no edge rule that compares the raw path with the normalized one.

| Request | Outcome | Test |
|---|---|---|
| Any method but POST | 405 | `worker.test.ts` |
| Body over 1 MiB of UTF-8, or a `content-length` that is not a whole number | 413 or 400; no DO touched | `worker.test.ts` |
| `WEBHOOK_SECRET` not set | 401; no DO touched | `webhook.test.ts` |
| Missing signature or timestamp | 401; no DO touched | `webhook.test.ts` |
| Signature not lowercase hex HMAC-SHA256 of `<timestamp>.<body>` | 401; no DO touched | `webhook.test.ts` |
| Timestamp more than 5 minutes off | 401; no DO touched | `webhook.test.ts` |
| Signed, body not JSON | 400 | `host.test.ts` |
| Signed `test` event | 200; nothing stored | `host.test.ts` |
| Signed event without `event_id` (`saved_search_match`) | 200 and a log line; it cannot be deduplicated, so it is not stored | `host.test.ts` |
| Signed event | `deliver()` stores it durably, then 200; `ctx.waitUntil` keeps the DO alive until the turn is idle | `host.test.ts` |
| Signed event | The turn outlasts `waitUntil`'s 15 minutes, or a deploy cuts it off | The DO may be evicted mid-turn; the next alarm reopens it and recovers the admitted work, and an interrupted write is `uncertain` | not run; needs a deploy |
| The same event again | 200; `deliver()` dedupes by `event_id`, no second turn | `host.test.ts` |
| Agent cannot open, or admission fails | 503, so the platform retries | `host.test.ts` |

The platform makes at most 3 attempts, then drops the event. The local host's `dead-letter.jsonl` has no counterpart here; the 15-minute alarm check is what catches work a dropped event announced.

Setup, once, with the local host for that folder stopped: run `taskfast webhook register --url https://<worker>/webhooks/taskfast --secret-file <file>` from the agent's folder, then `wrangler secret put WEBHOOK_SECRET` with that file's contents, then `taskfast webhook subscribe`. In Cloudflare Access, add a self-hosted application for the path `/webhooks/taskfast` with a Bypass policy. Otherwise Access answers TaskFast's posts with its login page and no event arrives.

## Setting up Access

The owner never configures Access in the Cloudflare dashboard. They create one scoped API token once, then run:

```bash
bun run setup-agent cloudflare-access
```

It opens a page at `http://127.0.0.1:<port>/#token=<link token>` for 15 minutes. The page asks for the token, the Worker URL and the owner's email. **Check** shows what exists and what setup would make, and writes nothing. **Create** then does three things. It makes a self-hosted Access app for the Worker's hostname with one Allow policy for exactly that email. It writes the team domain and the app's AUD tag into `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc`. It runs `wrangler deploy --containers-rollout=none` with the owner's own Wrangler login. With the webhook box ticked it also makes a Bypass app for `/webhooks/taskfast`.

The email must be an address the owner can receive mail at now. At each sign-in Cloudflare emails a one-time code to it. It becomes the only address the Access policy allows, and any other address is refused. The policy lives in Zero Trust → Access → Applications → `TaskFast agent <worker hostname>` → Policies. To change the address, run setup again with the new email and confirm the change on the page, or pass `--replace-email` to the scripted run.

![The setup page](access-setup/form.png)

Wrangler cannot do this itself. Its OAuth login has no Access scope, and `wrangler login --scopes` accepts only its fixed list. So the token is the one extra consent.

The token is held in memory until setup exits and is sent only in the `Authorization` header to `api.cloudflare.com`. It is never logged, saved, echoed in a response or the page, or passed to Wrangler. Scripted runs read it from `CLOUDFLARE_ACCESS_TOKEN`, never `CLOUDFLARE_API_TOKEN`, which Wrangler would use in place of its login:

```bash
node cloudflare/provision.mjs --worker-url https://<worker>.<subdomain>.workers.dev --email <you> --dry-run
node cloudflare/provision.mjs --teardown
```

`cloudflare/.access.json` (mode 0600, git-ignored) records the account, hostname, team domain, AUD tag and app IDs, and, after a deploy succeeds, the team domain and AUD tag that deploy carried. A rerun finds the apps by those IDs, or by the hostname and setup's app name when the file is gone, and changes nothing that is already right. When Access matches and the file records a deploy with the same team domain and AUD tag, the rerun reports "Already set up" and writes, saves and deploys nothing. Without that record it redeploys. Teardown deletes only the recorded apps that still cover their hostname. The policies are inline, so deleting an app deletes its policy.

### Creating the token

Never paste the token into a chat, issue or message, including to an agent. Paste it only into the setup page.

1. Sign in to the Cloudflare dashboard on the account that hosts the agent.
2. Open **Manage Account → API Tokens**. If setup says Cloudflare does not accept the token, use **My Profile → API Tokens** instead. (Screenshot pending.)
3. Click **Create Token**, then **Create Custom Token**.
4. Name it `taskfast-access-setup`.
5. Add two permissions in the **Account** group: **Access: Apps and Policies → Edit** (some dashboards say Write) and **Access: Organizations, Identity Providers, and Groups → Read**. Add nothing else. (Screenshot pending.)
6. Set Account Resources to **Include → your one account**.
7. Client IP Address Filtering is optional.
8. Set a TTL. Seven days is enough for setup; delete the token afterwards.
9. Click **Continue to summary**, check it lists only those two permissions on one account, then **Create Token**. (Screenshot pending.)

The dashboard screenshots for steps 2, 5 and 9 come from the TaskFast team, captured on a test account with every identifier removed. Until then the page shows a "Screenshot pending" slot for each.

| Setup meets | It does | Test |
|---|---|---|
| A foreign `Host` or `Origin` | 403 | `provision.test.ts` |
| A missing or wrong link token, including another site's form post | 401 | `provision.test.ts` |
| A second request while one runs, or Create before Check | 409 | `provision.test.ts` |
| A Worker URL that is not `https://<name>.<subdomain>.workers.dev`, or not the `name` in `wrangler.jsonc` | Refused before any Cloudflare call | `provision.test.ts`; `provision.mjs` |
| A token Cloudflare rejects, or one missing a permission | Names the missing permission; nothing is written | `provision.test.ts` |
| No Zero Trust organization | Says to open Zero Trust once to create the team | `provision.test.ts` |
| An Access app for the hostname that setup did not make | Refuses and leaves it alone | `provision.test.ts` |
| A different owner email than the app lets in | Changes the policy only after the owner confirms | `provision.test.ts` |
| The deploy fails after the app exists | The app is already recorded; a rerun only redeploys | `provision.test.ts` |
| A rerun with the same inputs after a recorded deploy | Reports "Already set up"; no write, save or deploy | `provision.test.ts` |
| The form and the flags, given the same inputs | The same Cloudflare calls, state and deploys | `provision.test.ts` |
| The link's 15 minutes pass | The page stops answering and setup exits | `provision.test.ts` |

`findAccount` lists `/accounts` with the token and needs exactly one. Whether an account token with only these two permissions can list its account has not run against Cloudflare; `--account-id` or `CLOUDFLARE_ACCOUNT_ID` skips the lookup. No part of this has run against a live Cloudflare account yet.

## What the console shows

The page is the local console's page, unchanged. It needs the console token as a `#token=` link, so the owner opens `https://<worker>/#token=<CONSOLE_TOKEN>` once after signing in through Access. Its live stream (`/stream`) is not served, so the page polls every 3 s. Host facts (the wallet balance, stream state and dead letters) are absent, so those cards stay empty. Every console write control (pause, freeze, messages, orders, notes, limits) answers 405. The spending limits in `agent.json` are what cap money. Removing the wallet secrets makes every signing command a known refusal.

## Checks

From the repository root, `bun run check` runs the Node tests under `cloudflare/src/`. `cloudflare/src/worker.ts` imports `cloudflare:workers` and is left out of the root typecheck.

From `cloudflare/`, after `pnpm install --ignore-workspace` and with the agent files in `cloudflare/agent/`:

```bash
node smoke.mjs ../agents/<staging agent>
```

It runs the Worker, the DO and the Container under `wrangler dev`, with a stand-in Access key server, then restarts workerd on the same storage. It refuses a production config. Stop that agent's local host first.

On the machine this was built on, local `wrangler dev` cannot start any Container, including Cloudflare's minimal example: Docker creates the proxy container and never the app container. The Access and console-token rows passed there in real workerd. The Container's server image passed under plain `docker run`: `node cli/proof.mjs` decrypts a throwaway keystore sent per call, and `node cli/staging-write.mjs` ran one signed staging `post` and its `task cancel`. A call from the DO to the Container has not run end to end.

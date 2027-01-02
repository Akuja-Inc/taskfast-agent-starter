// A throwaway host for the terminal UI's smoke test and screenshots: two temporary
// agent folders with real stores, a scripted model and a fake CLI. Nothing reaches a
// TaskFast server. Runs under Node from dist/ (bun run build); prints the console link
// and runs until SIGTERM. Every credential and ID is synthetic.
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspect, isDeepStrictEqual } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openMarketplaceAgent } from "../../dist/src/core/agent.js";
import { runAgents } from "../../dist/src/run.js";

const TASK = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const BID = "44444444-4444-4444-8444-444444444444";
const POSTER = "0x" + "34".repeat(20);
const TOKEN = "0x" + "56".repeat(20);
const BALANCE_OF = "balanceOf(address)(uint256)";
const DEPOSIT = 8_000_000;
// The CLI is fake either way; another environment only changes banners and task links.
const env = process.env.TUI_HOST_ENV ?? "local";
const dir = resolve(mkdtempSync(join(tmpdir(), "tui-host-")));
const examples = new URL("../../examples/", import.meta.url);
for (const [id, name] of [["shop", "brisk-poster"], ["worker", "careful-worker"]]) {
  cpSync(new URL(name, examples), join(dir, id), { recursive: true });
  mkdirSync(join(dir, id, ".taskfast"), { recursive: true });
  writeFileSync(join(dir, id, ".taskfast", "config.json"), JSON.stringify({ environment: env }));
  writeFileSync(join(dir, id, ".taskfast", "wallet-password"), "synthetic", { mode: 0o400 });
}
writeFileSync(join(dir, "shop", ".taskfast", "dead-letter.jsonl"), `${JSON.stringify({ at: "2026-10-13T08:00:00Z", reason: "event has no name", line: JSON.stringify({ event_id: "bad-1", task_id: OTHER }) })}\n`);

// The scripted model: a check-in that lists tasks, claims one, sends a message the server
// refuses and accepts a bid whose answer never arrives; then plain replies.
// The TUI draws only the root conversation, and events and check-ins now run in conversations of
// their own, so the host drives the scripted work as two root operator messages (SEEDS). The
// model answers by what the conversation was asked, never by queue order, so no other
// conversation (a check-in, an event) can consume a scripted reply.
const SEEDS = [
  "Check your marketplace work in your poster role. [seed:checkin]",
  "A new bid arrived on the copywriting job (task 22222222). Decide what to do. [seed:bid]",
];
const textOf = (message) => !message ? "" : typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
const scripts = {
  shop: [
    fauxAssistantMessage([
      fauxToolCall("task_list", {}, { id: "c1" }),
      fauxToolCall("task_claim", { task_id: TASK }, { id: "c2" }),
      fauxToolCall("message_send", { task_id: OTHER, content: "Can you start today?" }, { id: "c3" }),
      fauxToolCall("bid_accept", { task_id: OTHER, bid_id: BID }, { id: "c4" }),
    ], { stopReason: "toolUse" }),
    fauxAssistantMessage("Claimed the photo edit. The message was refused and the bid acceptance timed out, so it is uncertain: please check it before I do anything else on that task."),
    // A reply in markdown, as models write it: the subset the console renders, a table included,
    // raw HTML and a javascript: link that must stay text, and a 300-character line that must not widen a card.
    fauxAssistantMessage([
      "A new bid arrived on the **copywriting job**. I will wait for your check on the *uncertain* acceptance first.",
      "",
      "### Before I act",
      "- The acceptance of bid `44444444` is **uncertain** and counted as spent",
      "- I will not retry it:",
      "  - read the task on [the task page](https://example.com/tasks/22222222)",
      "",
      "1. Check the bid",
      "2. Reply here",
      "",
      "| Field | Value |",
      "| ----- | ----- |",
      "| bid | `44444444` |",
      "| fee | **0.25 USDC** |",
      "",
      "```",
      `taskfast bid accept ${"x".repeat(300)}`,
      "```",
      "",
      "Marketplace text stays text: <script>alert(1)</script> <img src=x onerror=alert(1)> [x](javascript:alert(1))",
    ].join("\n")),
  ],
  worker: Array.from({ length: 10_000 }, () => fauxAssistantMessage("Nothing new to bid on yet.")),
};
// The fake CLI: reads succeed, the message is refused, the bid acceptance is uncertain.
const unexpected = process.env.TUI_HOST_UNEXPECTED;
if (unexpected) appendFileSync(unexpected, "");
const ok = (data) => ({ outcome: "ok", data });
const shared = [
  [["me"], ok({ profile: { id: "33333333-3333-4333-8333-333333333333" } })],
  [["wallet", "balance"], ok({ balance: { chain: "tempo", currency: "USDC", available_balance: "0x2faf080" } })],
  [["task", "get", "--", OTHER], ok({ task: { id: OTHER, title: "Write 5 product descriptions", status: "open", budget_max: "20.00" } })],
];
const replies = {
  shop: [
    ...shared,
    [["task", "list", "--kind=posted", "--limit=100"], ok({ kind: "posted", tasks: [{ id: OTHER, status: "open", budget_max: "20.00" }], meta: { has_more: false, total_count: 1 } })],
    [["task", "list"], ok({ tasks: [{ id: TASK }, { id: OTHER }] })],
    [["task", "bids", "--limit=100", "--", OTHER], ok({ task_id: OTHER, bids: [{ id: BID, task_id: OTHER, status: "pending", price: "8.00" }], meta: { has_more: false, total_count: 1 } })],
    [["bid", "escrow-quote", "--", BID], ok({ task_id: OTHER, bid_id: BID, poster_address: POSTER, token_address: TOKEN, chain_id: 42431, decimals: 6, deposit_base: String(DEPOSIT), total_debit_base: String(DEPOSIT) })],
    [["cast", "rpc", "--", "eth_chainId"], ok({ method: "eth_chainId", result: "0xa5bf" })],
    [["cast", "call", "--", TOKEN, BALANCE_OF, POSTER], ok({ to: TOKEN, sig: BALANCE_OF, raw: "0x" + DEPOSIT.toString(16).padStart(64, "0"), decoded: [String(DEPOSIT)] })],
    [["task", "get", "--", TASK], ok({ task: { id: TASK, title: "Edit 12 product photos", status: "in_progress", budget_max: "18.00", worker_agent_id: "33333333-3333-4333-8333-333333333333" } })],
    [["task", "claim", "--", TASK], ok({ task: { id: TASK, status: "in_progress" } })],
    [["message", "send", "--content=Can you start today?", "--", OTHER], { outcome: "failed", error: "message refused: you are not a party to this task" }],
    [["bid", "accept", "--", BID], { outcome: "uncertain", error: "timed out waiting for the server" }],
  ],
  worker: [...shared, [["discover"], { outcome: "failed", error: "the demo CLI has no discover" }]],
};
const runtimeOf = (id) => ({ env, configPath: join(dir, id, ".taskfast", "config.json"), walletPasswordFile: join(dir, id, ".taskfast", "wallet-password") });
async function command(runtime, args, files) {
  const id = Object.keys(replies).find((name) => isDeepStrictEqual(runtime, runtimeOf(name)));
  const reply = id && files === undefined && replies[id].find(([argv]) => isDeepStrictEqual(args, argv));
  if (reply) return structuredClone(reply[1]);
  const request = inspect({ runtime, args, files }, { depth: null, breakLength: Infinity });
  if (unexpected) appendFileSync(unexpected, `${request}\n`);
  return { outcome: "failed", error: `the demo CLI does not expect ${request}` };
}

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());
try {
  await runAgents({
    agentsDir: dir, env, signal: stop.signal, console: { port: Number(process.env.TUI_HOST_PORT ?? 0) }, command,
    log: (line) => process.stdout.write(`${line}\n`),
    openAgent: async ({ id, spec, runtime, storePath }) => {
      const faux = fauxProvider({ models: [{ id: "test" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const script = scripts[id];
      if (!script) throw new Error(`no scripted model for the ${id} agent`);
      // Shop: pick the scripted reply by the asked seed; anything else gets a plain acknowledgement.
      // Worker: the plain queue.
      const [toolCalls, afterTools, markdown] = script;
      const respond = ({ messages }) => {
        const asked = textOf(messages.findLast((m) => m.role === "user"));
        if (asked.includes("[seed:checkin]")) return messages.at(-1).role === "toolResult" ? afterTools : toolCalls;
        if (asked.includes("[seed:bid]")) return markdown;
      // A chat that carries [ask] makes the model ask its operator once, then carry on: the question is the chat's Needs-you note.
      if (asked.includes("[ask]")) return messages.at(-1).role === "toolResult" ? fauxAssistantMessage("Thanks, I will use your answer.") : fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Translate the names only, or ask the poster?", options: "Names only|Ask the poster" }, { id: "q1" })], { stopReason: "toolUse" });
        // The real check-in (agent.ping) and the real bid.created event each open a conversation of their own; neither may touch a keyed write.
        if (asked.includes("Marketplace event:")) return fauxAssistantMessage("New bid on the copywriting job. I will leave it to the earlier conversation, where the acceptance is still uncertain.");
        if (asked.includes("pursue the goals in your instructions")) return messages.at(-1).role === "toolResult" ? fauxAssistantMessage("Checked the marketplace: two open tasks, nothing new to bid on.") : fauxAssistantMessage([fauxToolCall("task_list", {}, { id: "k1" })], { stopReason: "toolUse" });
        return fauxAssistantMessage("Understood. I will follow that from my next action.");
      };
      faux.setResponses(id === "shop" ? Array.from({ length: 10_000 }, () => respond) : script);
      const agent = await openMarketplaceAgent({ spec: { ...spec, model: "faux:test" }, runtime, storePath, models, command, log: (line) => process.stdout.write(`${id}: ${line}\n`) });
      // Queue the scripted work before the console can read the root conversation.
      if (id === "shop") for (const [n, text] of SEEDS.entries()) await agent.operator.message({ requestId: `seed-${n}`, text });
      // No ping here: the slot pings once as it opens, which opens the one real check-in conversation.
      return agent;
    },
    // The stream connects at once and delivers one real event a moment later, which opens a job conversation.
    listen: ({ deliver, log, onStatus }) => {
      onStatus("connected");
      const timer = setTimeout(() => {
        deliver({ event_id: "e1", event: "bid.created", task_id: OTHER }).catch((error) => log(`delivery failed: ${error instanceof Error ? error.message : String(error)}`));
      }, 1500);
      return { close: async () => clearTimeout(timer) };
    },
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

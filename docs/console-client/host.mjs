// A throwaway host for the console client evidence (docs/console-client/capture.py). Same as test/fixtures/tui-host.mjs, plus task_open and task_abort calls in the shop's first check-in. The smoke test and screenshots: two temporary
// agent folders with real stores, a scripted model and a fake CLI. Nothing reaches a
// TaskFast server. Runs under Node from dist/ (pnpm build); prints the console link
// and runs until SIGTERM. Every credential and ID is synthetic.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
const ROOT = process.env.TUI_HOST_ROOT;
if (!ROOT) throw new Error("set TUI_HOST_ROOT to the built worktree to run");
const { openMarketplaceAgent } = await import(pathToFileURL(join(ROOT, "dist/src/core/agent.js")).href);
const { runAgents } = await import(pathToFileURL(join(ROOT, "dist/src/run.js")).href);

const TASK = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const THIRD = "55555555-5555-4555-8555-555555555555";
const FOURTH = "66666666-6666-4666-8666-666666666666";
const BID = "44444444-4444-4444-8444-444444444444";
// The CLI is fake either way; another environment only changes banners and task links.
const env = process.env.TUI_HOST_ENV ?? "local";
const dir = mkdtempSync(join(tmpdir(), "tui-host-"));
const examples = pathToFileURL(join(ROOT, "examples") + "/");
for (const [id, name] of [["shop", "brisk-poster"], ["worker", "careful-worker"]]) {
  cpSync(new URL(name, examples), join(dir, id), { recursive: true });
  mkdirSync(join(dir, id, ".taskfast"), { recursive: true });
  writeFileSync(join(dir, id, ".taskfast", "config.json"), JSON.stringify({ environment: env }));
  writeFileSync(join(dir, id, ".taskfast", "wallet-password"), "synthetic", { mode: 0o400 });
}
writeFileSync(join(dir, "shop", ".taskfast", "dead-letter.jsonl"), `${JSON.stringify({ at: "2026-10-13T08:00:00Z", reason: "event has no name", line: JSON.stringify({ event_id: "bad-1", task_id: OTHER }) })}\n`);

// The scripted model: a check-in that lists tasks, claims one, sends a message the server
// refuses and accepts a bid whose answer never arrives; then plain replies.
const scripts = {
  shop: [
    fauxAssistantMessage([
      fauxToolCall("task_list", {}, { id: "c1" }),
      fauxToolCall("task_claim", { task_id: TASK }, { id: "c2" }),
      fauxToolCall("message_send", { task_id: OTHER, content: "Can you start today?" }, { id: "c3" }),
      fauxToolCall("bid_accept", { task_id: OTHER, bid_id: BID }, { id: "c4" }),
      fauxToolCall("task_open", { task_id: FOURTH }, { id: "c5" }),
      fauxToolCall("task_abort", { task_id: THIRD }, { id: "c6" }),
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
    async () => {
      while (process.env.TUI_HOST_HOLD && existsSync(process.env.TUI_HOST_HOLD)) await new Promise((resolve) => setTimeout(resolve, 100));
      return fauxAssistantMessage("Understood. I will follow that from my next action.");
    },
    ...Array.from({ length: 20 }, () => fauxAssistantMessage("Understood. I will follow that from my next action.")),
  ],
  worker: Array.from({ length: 20 }, () => fauxAssistantMessage("Nothing new to bid on yet.")),
};
// The fake CLI: reads succeed, the message is refused, the bid acceptance is uncertain.
async function command(_runtime, args) {
  const name = args.slice(0, 2).join(" ");
  if (name === "me") return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
  if (name === "wallet balance") return { outcome: "ok", data: { balance: { available_balance: "0x2faf080" } } };
  if (name === "task list") return { outcome: "ok", data: { tasks: [{ id: TASK }, { id: OTHER }] } };
  if (name === "task get") {
    const id = args.at(-1);
    return { outcome: "ok", data: { task: id === TASK ? { id, title: "Edit 12 product photos", status: "in_progress", budget_max: "18.00", worker_agent_id: "33333333-3333-4333-8333-333333333333" } : { id, title: id === THIRD ? "Proofread a menu" : id === FOURTH ? "Translate a flyer" : "Write 5 product descriptions", status: "open", budget_max: "20.00" } } };
  }
  if (name === "task claim") return { outcome: "ok", data: { task: { id: TASK, status: "in_progress" } } };
  if (name === "message send") return { outcome: "failed", error: "message refused: you are not a party to this task" };
  if (name === "task open") return { outcome: "ok", data: { task: { id: args.at(-1), status: "open" } } };
  if (name === "task abort") return { outcome: "ok", data: { task: { id: args.at(-1), status: "aborted" } } };
  if (name === "bid accept") return { outcome: "uncertain", error: "timed out waiting for the server" };
  return { outcome: "failed", error: `the demo CLI has no ${name}` };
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
      faux.setResponses(script);
      return openMarketplaceAgent({ spec: { ...spec, model: "faux:test" }, runtime, storePath, models, command, log: (line) => process.stdout.write(`${id}: ${line}\n`) });
    },
    // The stream connects at once; the shop's one marketplace event follows its first check-in.
    listen: ({ deliver, log, onStatus }) => {
      onStatus("connected");
      // A rejection while shutting down must be logged, not kill the process before the cleanup below.
      const timer = setTimeout(() => deliver({ event_id: "e1", event: "bid.created", task_id: OTHER })
        .catch((error) => log(`bid.created not delivered: ${error instanceof Error ? error.message : String(error)}`)), 1500);
      return { close: async () => clearTimeout(timer) };
    },
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

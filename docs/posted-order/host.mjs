import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openMarketplaceAgent } from "../../dist/src/core/agent.js";
import { runAgents } from "../../dist/src/run.js";

const posts = [
  { id: "aaaaaaaa-1111-4111-8111-111111111111", title: "A: Edit the product guide" },
  { id: "bbbbbbbb-2222-4222-8222-222222222222", title: "B: Proofread the returns page" },
];
const [first] = posts;
const description = "Edit the text.";
const dir = mkdtempSync(join(tmpdir(), "posted-order-"));
cpSync(new URL("../../examples/brisk-poster", import.meta.url), join(dir, "shop"), { recursive: true });
mkdirSync(join(dir, "shop", ".taskfast"), { recursive: true });
writeFileSync(join(dir, "shop", ".taskfast", "config.json"), JSON.stringify({ environment: "local" }));
const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
const unexpected = [];
const writes = [];
const ok = (data) => ({ outcome: "ok", data });

async function command(_runtime, args) {
  const request = JSON.stringify(args);
  if (request === '["me"]') return ok({ profile: { id: "33333333-3333-4333-8333-333333333333" } });
  if (request === '["wallet","balance"]') return ok({ balance: { available_balance: "25000000" } });
  if (request === '["platform","config"]') return ok({ config: { submission_fee: "3.00" } });
  for (const { id, title } of posts) {
    if (request === JSON.stringify(["task", "get", "--", id])) return ok({ task: { id, title, status: "open", budget_max: "9.00" } });
    if (request === JSON.stringify(["post", `--title=${title}`, `--description=${description}`, "--budget=9.00", "--pickup-deadline-hours=24", "--yes"])) {
      writes.push(title);
      return ok({ task_id: id, status: "open" });
    }
  }
  if (request === JSON.stringify(["escrow", "payout-approval", "--", first.id])) {
    writes.push("repair");
    return ok({ action: "payout_approval_recorded", task_id: first.id, escrow_id: `0x${"ab".repeat(32)}`, from: `0x${"12".repeat(20)}`, deadline: 1800129600 });
  }
  unexpected.push(args);
  return { outcome: "failed", error: "unexpected command in offline demo" };
}

try {
  await runAgents({
    agentsDir: dir, env: "local", signal: stop.signal, console: { port: 0 }, command,
    log: (line) => process.stdout.write(`${line}\n`),
    listen: ({ onStatus }) => { onStatus("connected"); return { close: async () => {} }; },
    openAgent: async ({ spec, runtime, storePath }) => {
      const faux = fauxProvider({ models: [{ id: "test" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const agent = await openMarketplaceAgent({ spec: { ...spec, model: "faux:test" }, runtime, storePath, models, command });
      const turn = async (requestId, text, tool, input, reply) => {
        faux.setResponses([fauxAssistantMessage([fauxToolCall(tool, input, { id: requestId })], { stopReason: "toolUse" }), fauxAssistantMessage(reply)]);
        await agent.operator.message({ requestId, text });
        await agent.waitForIdle();
      };
      for (const [at, { title }] of posts.entries()) {
        await turn(`post-${at}`, `Post "${title}".`, "post_task", { title, description, budget: "9.00", pickup_deadline_hours: 24 }, `Posted ${title}.`);
      }
      await turn("repair", `Repair the payout approval for "${first.title}".`, "escrow_payout_approval", { task_id: first.id }, "Approval saved.");
      faux.setResponses([fauxAssistantMessage("Nothing else to do.")]);
      return agent;
    },
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
  const expected = [...posts.map(({ title }) => title), "repair"];
  if (JSON.stringify(writes) !== JSON.stringify(expected) || unexpected.length) throw new Error(JSON.stringify({ writes, unexpected }));
}

import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openMarketplaceAgent } from "../../dist/src/core/agent.js";
import { cliOutcome } from "../../dist/src/core/cli.js";
import { runAgents } from "../../dist/src/run.js";

const TASK = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const showUncertain = process.argv.includes("--uncertain");
const dir = mkdtempSync(join(tmpdir(), "payout-approval-posted-"));
cpSync(new URL("../../examples/brisk-poster", import.meta.url), join(dir, "shop"), { recursive: true });
mkdirSync(join(dir, "shop", ".taskfast"), { recursive: true });
writeFileSync(join(dir, "shop", ".taskfast", "config.json"), JSON.stringify({ environment: "local" }));
const unexpected = [];
const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
let approvals = 0;

async function command(runtime, args, files) {
  const request = JSON.stringify(args);
  if (runtime.env === "local" && runtime.configPath === join(dir, "shop", ".taskfast", "config.json") && files === undefined) {
    if (request === '["me"]') return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
    if (request === '["wallet","balance"]') return { outcome: "ok", data: { balance: { available_balance: "25000000" } } };
    if (request === JSON.stringify(["task", "get", "--", TASK])) return { outcome: "ok", data: { task: { id: TASK, title: "Edit the shop's product guide", status: "complete", budget_max: "9.00", settlement: { payment_status: "disbursement_pending" } } } };
    if (request === JSON.stringify(["escrow", "payout-approval", "--", TASK])) {
      approvals++;
      if (approvals === 1) return cliOutcome(JSON.stringify({ ok: false, environment: "local", dry_run: false, error: { code: "validation", message: "validation [approval_lifetime_out_of_range]: check this machine's clock" } }), "exit 7", "", { env: runtime.env, args, exitCode: 7 });
      if (approvals === 2) return { outcome: "ok", data: { action: "payout_approval_recorded", task_id: TASK, escrow_id: `0x${"ab".repeat(32)}`, from: `0x${"12".repeat(20)}`, deadline: 1800129600 } };
      if (approvals === 3 && showUncertain) return { outcome: "uncertain", error: "connection lost after the CLI sent its request" };
    }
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
      const attempt = (id) => fauxAssistantMessage([fauxToolCall("escrow_payout_approval", { task_id: TASK }, { id })], { stopReason: "toolUse" });
      const agent = await openMarketplaceAgent({ spec: { ...spec, model: "faux:test" }, runtime, storePath, models, command });
      faux.setResponses([attempt("clock"), fauxAssistantMessage("The approval was refused. Check the host clock.")]);
      await agent.operator.message({ requestId: "clock", text: "Repair the payout approval for the product guide." });
      await agent.waitForIdle();
      faux.setResponses([attempt("saved"), fauxAssistantMessage("Approval saved. Check payment status in task_get.")]);
      await agent.operator.message({ requestId: "repair", text: "The clock is fixed. Request a fresh payout approval." });
      await agent.waitForIdle();
      if (showUncertain) {
        faux.setResponses([attempt("lost"), fauxAssistantMessage("I cannot confirm whether the new approval was saved.")]);
        await agent.operator.message({ requestId: "new-approval", text: "The earlier approval expired. Request a fresh payout approval." });
        await agent.waitForIdle();
      }
      faux.setResponses([fauxAssistantMessage("Nothing else to do.")]);
      return agent;
    },
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
  if (approvals !== (showUncertain ? 3 : 2) || unexpected.length) throw new Error(JSON.stringify({ approvals, unexpected }));
}

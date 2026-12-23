import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { openMarketplaceAgent } from "../../dist/src/core/agent.js";
import { runAgents } from "../../dist/src/run.js";

const TASK = "11111111-1111-4111-8111-111111111111";
const dir = mkdtempSync(join(tmpdir(), "refund-failed-card-"));
cpSync(new URL("../../examples/brisk-poster", import.meta.url), join(dir, "shop"), { recursive: true });
mkdirSync(join(dir, "shop", ".taskfast"), { recursive: true });
writeFileSync(join(dir, "shop", ".taskfast", "config.json"), JSON.stringify({ environment: "local" }));

async function command(_runtime, args) {
  const name = args.slice(0, 2).join(" ");
  if (name === "me") return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
  if (name === "task get") return { outcome: "ok", data: { task: { id: TASK, title: "Write 5 product descriptions", status: "cancelled", budget_max: "9.00" } } };
  if (name === "escrow refund") return { outcome: "failed", error: "keystore: the wallet password file could not be read", noSend: true };
  return { outcome: "failed", error: `the demo CLI has no ${name}` };
}

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
try {
  await runAgents({
    agentsDir: dir, env: "local", signal: stop.signal, console: { port: 0 }, command,
    log: (line) => process.stdout.write(`${line}\n`),
    listen: ({ onStatus }) => { onStatus("connected"); return { close: async () => {} }; },
    openAgent: async ({ spec, runtime, storePath }) => {
      const faux = fauxProvider({ models: [{ id: "test" }] });
      const models = createModels();
      models.setProvider(faux.provider);
      const respond = ({ messages }) => {
        const asked = JSON.stringify(messages.findLast((message) => message.role === "user")?.content ?? "");
        if (!asked.includes("[seed]")) return fauxAssistantMessage("Nothing to do.");
        return messages.at(-1).role === "toolResult"
          ? fauxAssistantMessage("")
          : fauxAssistantMessage([fauxToolCall("escrow_refund", { task_id: TASK, attempt: 1 }, { id: "c1" })], { stopReason: "toolUse" });
      };
      faux.setResponses(Array.from({ length: 50 }, () => respond));
      const agent = await openMarketplaceAgent({ spec: { ...spec, model: "faux:test" }, runtime, storePath, models, command, log: () => {} });
      await agent.operator.message({ requestId: "seed", text: "Get the deposit of the cancelled task back. [seed]" });
      return agent;
    },
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

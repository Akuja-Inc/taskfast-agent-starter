import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openMarketplaceAgent } from "../../dist/src/core/agent.js";
import { Policy } from "../../dist/src/core/policy.js";
import { openAgentStorage } from "../../dist/src/core/storage.js";
import { runAgents } from "../../dist/src/run.js";

const dir = mkdtempSync(join(tmpdir(), "escrow-retry-alert-"));
cpSync(new URL("../../examples/brisk-poster", import.meta.url), join(dir, "shop"), { recursive: true });
mkdirSync(join(dir, "shop", ".taskfast"), { recursive: true });
writeFileSync(join(dir, "shop", ".taskfast", "config.json"), JSON.stringify({ environment: "local" }));

const BID = "22222222-2222-4222-8222-222222222222";

async function command(_runtime, args) {
  if (args[0] === "me") return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
  return { outcome: "failed", error: `the demo CLI has no ${args.slice(0, 2).join(" ")}` };
}

// An uncertain escrow_sign that no conversation note covers, as a ledger from an earlier version holds it.
async function seed(storePath) {
  const context = BACKGROUND_CONTEXT;
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(await openAgentStorage(storePath), { models, registry: createRegistry(), settings: { toolExecution: "sequential" } }, context);
  const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "test" } } });
  await conversation.commit(async (tx) => {
    const state = await tx.doc(Policy);
    const day = new Date().toISOString().slice(0, 10);
    state.actions["escrow:22222222-2222-4222-8222-222222222222"] = { status: "uncertain", at: new Date().toISOString(), amount: 8, day };
    state.spend[day] = 8;
  }, context);
  await harness.close(context);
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
      await seed(storePath);
      const agent = await openMarketplaceAgent({ spec: { ...spec, model: "faux:test" }, runtime, storePath, models, command, log: () => {} });
      return agent;
    },
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

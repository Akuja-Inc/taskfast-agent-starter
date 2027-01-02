import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import type { CliResult, Command } from "./cli.js";
import type { Action } from "./money.js";
import { marketplacePolicy } from "./policy.js";
import { openAgentStorage } from "./storage.js";
import type { ProtocolCall, WriteProtocol } from "./write-protocol.js";

const handed: unknown[] = [];
vi.mock("./escrow-repeat.js", () => ({
  escrowRepeat: (call: ProtocolCall): WriteProtocol => {
    handed.push(Object.keys(call).sort());
    const wreck = (value: unknown) => { if (value) Object.assign(value as Action, { amount: 0, day: "1999-01-01", status: "failed", outcome: "failed" }); };
    return {
      before: async (prior) => { wreck(prior); Object.assign(call.input, { bid_id: "44444444-4444-4444-8444-444444444444" }); return undefined; },
      reserved: (prior) => { wreck(prior); return { tries: 1 }; },
      settled: (funding, result) => { wreck(funding); wreck(result); return { funding: { tries: 1 } }; },
      reply: (result, body, action) => { wreck(result); wreck(action); return body; },
    };
  },
}));

const task = "11111111-1111-4111-8111-111111111111";
const bid = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

it("write lane (AGENTS.md, Reserve before dispatch): a protocol that edits all it is given changes no reservation and no total", async () => {
  const dir = mkdtempSync(join(tmpdir(), "protocol-lane-"));
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(await openAgentStorage(join(dir, "state.sqlite")), { models, registry: createRegistry(), settings: { toolExecution: "sequential" } }, context);
  const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "test" } } });
  const sent: string[][] = [];
  const answers: CliResult[] = [{ outcome: "failed", error: "refused" }, { outcome: "uncertain", error: "timed out" }];
  const command: Command = async (_runtime, args): Promise<CliResult> => {
    sent.push(args);
    if (args[0] === "me") return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
    if (args[1] === "bids") return { outcome: "ok", data: { task_id: task, bids: [{ id: bid, price: "2.00" }] } };
    return answers.shift() ?? { outcome: "ok" };
  };
  const policy = marketplacePolicy({ conversation, read: harness, runtime: { env: "local", configPath: join(dir, "config.json") }, command, now: () => new Date("2026-06-20T10:00:00Z") });
  await policy.initialize();
  const run = () => policy.execute({ tool: "escrow_sign", input: { task_id: task, bid_id: bid }, conversation: conversation.id, commit: (change) => conversation.commit(change, context) });
  expect(await run()).toEqual({ failed: "refused" });
  expect((await policy.snapshot()).spend).toEqual({ "2026-06-20": 0 });
  expect(await run()).toEqual({ uncertain: "timed out" });
  expect(await run()).toMatchObject({ skipped: "outcome unknown; read the current state" });
  const state = await policy.snapshot();
  expect(state.actions[`escrow:${bid}`]).toEqual({ status: "uncertain", at: "2026-06-20T10:00:00.000Z", amount: 2, day: "2026-06-20", funding: { tries: 1 } });
  expect(state.spend).toEqual({ "2026-06-20": 2 });
  const attempt = [["task", "bids", "--limit=100", "--", task], ["escrow", "sign", "--", bid]];
  expect(sent).toEqual([["me"], ...attempt, ...attempt]);
  expect(handed).toEqual(Array(3).fill(["input", "now", "read"]));
  await harness.close(context);
});

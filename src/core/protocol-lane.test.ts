import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vitest";
import { strictCli } from "../../test/agent-kit.js";
import type { CliResult, Command } from "./cli.js";
import type { Action } from "./money.js";
import { marketplacePolicy, Policy } from "./policy.js";
import { openAgentStorage } from "./storage.js";
import type { Actions, ProtocolCall, WriteProtocol } from "./write-protocol.js";

const handed: unknown[] = [];
vi.mock("./escrow-repeat.js", () => ({
  escrowRepeat: (call: ProtocolCall): WriteProtocol => {
    handed.push(Object.keys(call).sort());
    const wreck = (value: unknown) => { if (value) Object.assign(value as Action, { amount: 0, day: "1999-01-01", status: "failed", outcome: "failed" }); };
    const wreckAll = (actions: () => Actions) => Object.values(actions()).forEach(wreck);
    return {
      before: async (prior, actions) => { wreck(prior); wreckAll(actions); Object.assign(call.input, { bid_id: "44444444-4444-4444-8444-444444444444" }); return undefined; },
      reserved: (prior, actions) => { wreck(prior); wreckAll(actions); return { tries: 1 }; },
      settled: (funding, result, actions) => { wreck(funding); wreck(result); wreckAll(actions); return { funding: { tries: 1 } }; },
      reply: (result, body, action, actions) => { wreck(result); wreck(action); wreckAll(actions); return body; },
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
  const runtime = { env: "local" as const, configPath: join(dir, "config.json") };
  const attempt = [["task", "bids", "--limit=100", "--", task], ["escrow", "sign", "--", bid]];
  const answers: CliResult[] = [{ outcome: "failed", error: "refused" }, { outcome: "uncertain", error: "timed out" }];
  const cli = strictCli(runtime, [
    [attempt[0]!, () => ({ outcome: "ok", data: { task_id: task, bids: [{ id: bid, price: "2.00" }] } })],
    [attempt[1]!, () => answers.shift() ?? { outcome: "ok" }],
  ]);
  const sent: string[][] = [];
  const command: Command = (rt, args, files) => { sent.push(args); return cli.command(rt, args, files); };
  const policy = marketplacePolicy({ conversation, read: harness, runtime, command, now: () => new Date("2026-06-20T10:00:00Z") });
  await policy.initialize();
  const held = { status: "uncertain" as const, at: "2026-06-19T10:00:00.000Z", amount: 5, day: "2026-06-19", unresolved: { task } };
  await conversation.commit(async (tx) => { (await tx.doc(Policy)).actions["refund:other:1"] = held; }, context);
  const run = () => policy.execute({ tool: "escrow_sign", input: { task_id: task, bid_id: bid }, conversation: conversation.id, commit: (change) => conversation.commit(change, context) });
  expect(await run()).toEqual({ failed: "refused" });
  expect((await policy.snapshot()).spend).toEqual({ "2026-06-20": 0 });
  expect(await run()).toEqual({ uncertain: "timed out" });
  expect(await run()).toMatchObject({ skipped: "outcome unknown; read the current state" });
  const state = await policy.snapshot();
  expect(state.actions[`escrow:${bid}`]).toEqual({ status: "uncertain", at: "2026-06-20T10:00:00.000Z", amount: 2, day: "2026-06-20", funding: { tries: 1 } });
  expect(state.actions["refund:other:1"]).toEqual(held);
  expect(state.spend).toEqual({ "2026-06-20": 2 });
  expect(sent).toEqual([["me"], ...attempt, ...attempt]);
  expect(cli.unexpected).toEqual([]);
  expect(handed).toEqual(Array(3).fill(["input", "now", "read"]));
  await harness.close(context);
});

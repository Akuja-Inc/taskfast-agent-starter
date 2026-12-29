import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { openMarketplaceAgent, type AgentOptions, type MarketplaceAgent } from "./agent.js";
import { example } from "../../test/example.js";
import type { CliResult } from "./cli.js";
import { parseAgentSpec } from "./spec.js";

const task = "11111111-1111-4111-8111-111111111111";
const agentId = "33333333-3333-4333-8333-333333333333";
const posted = ["task", "list", "--kind=posted"];
const get = ["task", "get", "--", task];
const knownTask = { id: task, status: "bidding" };
const page = { kind: "posted", tasks: [knownTask], meta: { next_cursor: null } };
const ok = (data: NonNullable<CliResult["data"]>): CliResult => ({ outcome: "ok", data });
const bid = (id: string) => ({ event_id: id, event: "bid_received", task_id: task });

const opened = new Set<MarketplaceAgent>();
afterEach(async () => {
  await Promise.all([...opened].map((agent) => agent.close()));
  opened.clear();
});

async function open(options: Partial<AgentOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "marketplace-read-loop-"));
  const storePath = join(dir, "state.sqlite");
  const runtime = { env: "local", configPath: join(dir, "config.json") } as const;
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const calls: string[][] = [];
  const unexpected: string[][] = [];
  const routes = new Map<string, () => CliResult | Promise<CliResult>>();
  const respond = (args: string[], reply: () => CliResult | Promise<CliResult>) => routes.set(JSON.stringify(args), reply);
  respond(["me"], () => ok({ profile: { id: agentId } }));
  respond(posted, () => ok(page));
  respond(get, () => ok({ task: knownTask }));
  const agent = await openMarketplaceAgent({
    storePath, runtime, models, recoverEveryMs: 60000,
    spec: { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" },
    command: async (rt, args, files) => {
      calls.push(args);
      const reply = routes.get(JSON.stringify(args));
      if (reply && rt.env === runtime.env && rt.configPath === runtime.configPath && rt.walletPasswordFile === undefined && files === undefined) return reply();
      unexpected.push(args);
      return { outcome: "uncertain", error: "unexpected invocation" };
    },
    ...options,
  });
  opened.add(agent);
  return { agent, faux, calls, unexpected, respond };
}

type Call = [name: string, args?: Record<string, string | number>];
const list: Call = ["task_list", { kind: "posted" }];
const detail: Call = ["task_get", { task_id: task }];
let callId = 0;
const round = (...calls: Call[]) => fauxAssistantMessage(calls.map(([name, args]) => fauxToolCall(name, args ?? {}, { id: `loop-${++callId}` })), { stopReason: "toolUse" });
const repeat = (n: number, call: Call) => Array.from({ length: n }, () => round(call));
const end = () => fauxAssistantMessage("Done");
const sees = (text: string, response: ReturnType<typeof end>): FauxResponseFactory => ({ messages }) => {
  expect(messages.findLast((message) => message.role === "user")?.content).toContain(text);
  return response;
};
async function settle(agent: MarketplaceAgent) {
  await agent.recover();
  await agent.waitForIdle();
  await agent.recover();
}

describe("AGENTS.md Pi owns conversation", () => {
  it("ends unchanged trial 56c90b558222 reads and acts on the next bid", async () => {
    const { agent, faux, calls, unexpected } = await open();
    const first = repeat(13, list);
    faux.setResponses([sees("bid-one", first[0]!), ...first.slice(1), end()]);
    await agent.deliver(bid("bid-one"));
    await settle(agent);
    const firstRequests = faux.state.callCount;
    const second = repeat(9, detail);
    faux.setResponses([sees("bid-two", second[0]!), ...second.slice(1), end()]);
    await agent.deliver(bid("bid-two"));
    await settle(agent);
    const events = await agent.operator.events();
    const records = [events["event:bid-one"]!, events["event:bid-two"]!];
    expect(records).toMatchObject([{ kind: "done", attempt: 0 }, { kind: "done", attempt: 0 }]);
    expect(records[0]!.conversation).toBe(records[1]!.conversation);
    expect(unexpected).toEqual([]);
    expect({ lists: calls.filter((args) => args[1] === "list").length, gets: calls.filter((args) => args[1] === "get").length, firstRequests, secondRequests: faux.state.callCount - firstRequests }).toEqual({ lists: 4, gets: 4, firstRequests: 4, secondRequests: 4 });
    expect(calls).toEqual([["me"], ...Array.from({ length: 4 }, () => posted), ...Array.from({ length: 4 }, () => get)]);
  }, 15000);
});

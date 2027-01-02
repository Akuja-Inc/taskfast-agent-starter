import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import type { Command } from "../../src/core/cli.js";
import { parseAgentSpec } from "../../src/core/spec.js";
import { openAgentStorage } from "../../src/core/storage.js";
import type { Json } from "../../src/core/types.js";
import { strictCli } from "../../test/agent-kit.js";
import { example } from "../../test/example.js";
import { containerCommand, type ContainerCall } from "./container.js";
import { agentHost, RETRY_MS, type AgentHost, type HostOptions } from "./host.js";

const hosts: AgentHost[] = [];
const dirs: string[] = [];
const unlisted: unknown[] = [];
const fakes: unknown[][] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  expect([...unlisted.splice(0), ...fakes.splice(0).flat()]).toEqual([]);
});

const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const refuse = (body: ContainerCall) => {
  unlisted.push(body);
  return Response.json({ stdout: JSON.stringify({ ok: false, error: { code: "validation", message: "unexpected test command" } }), stderr: "", failure: "exit 7" });
};
const TOKEN = "ab".repeat(32);
function host(o: { responses?: FauxResponseStep[]; load?: HostOptions["load"]; command?: Command; env?: HostOptions["env"] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "do-host-"));
  dirs.push(dir);
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(o.responses ?? []);
  let opens = 0;
  const spec = parseAgentSpec({ ...example("careful-worker"), model: "faux:test", pollIntervalMinutes: 7 });
  const cli = strictCli({ env: "staging", configPath: join(dir, ".taskfast", "config.json") });
  fakes.push(cli.unexpected);
  const h = agentHost({
    id: "my-agent", token: TOKEN, env: "env" in o ? o.env : "staging",
    load: o.load ?? (async () => ({ spec, models })),
    storage: () => { opens++; return openAgentStorage(join(dir, "state.sqlite")); },
    command: o.command ?? cli.command,
    folder: dir,
  });
  hosts.push(h);
  return { h, faux, opens: () => opens };
}
const get = (h: AgentHost, path: string, method = "GET", headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) => h.fetch(new Request(`https://agent.example${path}`, { method, headers }));

describe("agentHost", () => {
  it("opens the store once for concurrent requests and shows the agent", async () => {
    const { h, opens } = host();
    const [roster, detail] = await Promise.all([get(h, "/api/agents"), get(h, "/api/agents/my-agent")]);
    expect(opens()).toBe(1);
    expect(await roster.json()).toEqual({ env: "staging", agents: [{ id: "my-agent", generation: 1, state: "ready", role: "worker" }] });
    const view = await detail.json() as Record<string, unknown>;
    expect(detail.status).toBe(200);
    expect(view).toMatchObject({ id: "my-agent", env: "staging", actions: {}, notes: [] });
    expect(view.host).toBeUndefined();
  });

  it("answers 503 with the reason while CLI_ENV is not a CLI name, and loads, stores and runs nothing", async () => {
    let loads = 0;
    let commands = 0;
    const { h, opens } = host({ env: undefined, load: async () => { loads++; throw new Error("must not load"); }, command: async () => { commands++; return { outcome: "ok", data: null }; } });
    for (const path of ["/api/agents", "/api/agents/my-agent"]) {
      const response = await get(h, path);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: "CLI_ENV must be one of prod, staging, local" });
    }
    expect(await h.alarm()).toBe(RETRY_MS);
    expect(await h.deliver(JSON.stringify({ event: "task_assigned", event_id: "e1" }))).toEqual({ status: 503 });
    expect([loads, opens(), commands]).toEqual([0, 0, 0]);
  });

  it("shows a stopped agent with the reason, then opens once the problem is fixed", async () => {
    let broken = true;
    const models = createModels();
    models.setProvider(fauxProvider({ models: [{ id: "test" }] }).provider);
    const { h } = host({ load: async () => {
      if (broken) throw new Error("the TASKFAST_CONFIG secret is missing");
      return { spec: parseAgentSpec({ ...example("careful-worker"), model: "faux:test" }), models };
    } });
    const roster = await (await get(h, "/api/agents")).json();
    expect(roster).toEqual({ env: "staging", agents: [{ id: "my-agent", generation: 1, state: "stopped", reason: "the TASKFAST_CONFIG secret is missing" }] });
    expect((await get(h, "/api/agents/my-agent")).status).toBe(409);
    expect(await h.alarm()).toBe(RETRY_MS);
    broken = false;
    expect((await get(h, "/api/agents/my-agent")).status).toBe(200);
  });

  it("checks the console token itself, with the local console's headers, and reads nothing without it", async () => {
    const { h, opens } = host();
    for (const headers of [{} as Record<string, string>, { authorization: `Bearer ${"cd".repeat(32)}` }, { authorization: "Bearer " }]) {
      const response = await get(h, "/api/agents/my-agent", "GET", headers);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "missing or wrong console token" });
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    }
    expect(opens()).toBe(0);
  });

  it("answers 404 to routes this console does not serve, whether or not the agent can open", async () => {
    const { h } = host({ load: async () => { throw new Error("the TASKFAST_CONFIG secret is missing"); } });
    for (const path of ["/api/agents/my-agent/stream", "/api/agents/my-agent/capabilities", "/api/agents/my-agent/messages"]) expect((await get(h, path)).status).toBe(404);
    expect((await get(h, "/api/agents/my-agent")).status).toBe(409);
  });

  it("rejects routes this console does not serve before it loads or opens anything", async () => {
    let loads = 0;
    const { h, opens } = host({ load: async () => { loads++; throw new Error("must not load"); } });
    for (const path of ["/api/agents/my-agent/stream", "/api/agents/my-agent/capabilities", "/api/agents/my-agent/messages", "/api/agents/other", "/api/agents/%E0", "//", "//api/agents", "/nope"]) expect((await get(h, path)).status).toBe(404);
    for (const path of ["/api/x/../agents", "/api/agents/%2e%2e/agents"]) {
      const stub = { url: `https://agent.example${path}`, method: "GET", headers: new Headers({ authorization: `Bearer ${TOKEN}` }), signal: new AbortController().signal } as Request;
      expect((await h.fetch(stub)).status).toBe(404);
    }
    expect([loads, opens()]).toEqual([0, 0]);
  });

  it("refuses every method but GET and every other agent", async () => {
    const { h } = host();
    expect((await get(h, "/api/agents/my-agent", "POST")).status).toBe(405);
    expect((await get(h, "/api/agents/other")).status).toBe(404);
    expect((await get(h, "/api/agents/%E0")).status).toBe(404);
  });

  it("runs one work check to the end in the alarm and returns the poll interval", async () => {
    // The real Container command with a stand-in Container: it answers the identity
    // read and refuses the bid the way the CLI does (exit 7, code validation).
    const sent: ContainerCall[] = [];
    const command = containerCommand({ secrets: () => ({ config: "{}" }), ready: async () => true, call: async (body) => {
      sent.push(body);
      const is = (...args: string[]) => isDeepStrictEqual(body, { args: ["--env", "staging", ...args], config: "{}" });
      if (is("me")) return Response.json({ stdout: JSON.stringify({ ok: true, data: { profile: { id: AGENT_ID } } }), stderr: "" });
      if (is("discover")) return Response.json({ stdout: JSON.stringify({ ok: true, data: { tasks: [] } }), stderr: "" });
      if (is("bid", "create", "--price=10.00", "--pitch=I can do this", "--", "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b")) return Response.json({ stdout: JSON.stringify({ ok: false, error: { code: "validation", message: "task is not open" } }), stderr: "", failure: "exit 7" });
      return refuse(body);
    } });
    const { h, faux } = host({ command, responses: [
      fauxAssistantMessage([fauxToolCall("bid_create", { task_id: "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b", price: "10.00", pitch: "I can do this" }, { id: "c1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Bidding is unavailable for now."),
    ] });
    expect(await h.alarm()).toBe(7 * 60_000);
    // The turn finished inside the alarm: both model steps ran before it returned.
    expect(faux.state.callCount).toBe(2);
    const view = await (await get(h, "/api/agents/my-agent")).json() as { actions: Record<string, { status: string }> };
    // The CLI refused the bid, so policy released it as failed. It went out once.
    expect(Object.values(view.actions).map((action) => action.status)).toEqual(["failed"]);
    expect(sent.map((body) => body.args.slice(2, 4))).toEqual([["me"], ["discover"], ["bid", "create"]]);
  });

  it("adapter coverage with a stand-in Container, not a real Container run: a bond turn reserves the quote before the paid bond post goes out once", async () => {
    const capture = (name: string) => readFileSync(join(import.meta.dirname, "../../test/fixtures/cli/gh70", name), "utf8");
    const sent: ContainerCall[] = [];
    let reservedWhenPaid: unknown;
    let view: () => Promise<{ actions: Record<string, { status: string; amount: number }> }>;
    const wallet = { keystore: '{"version":3}', password: "pw" };
    const task = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
    const token = "0x20c0000000000000000000000000000000000000";
    const command = containerCommand({ secrets: () => ({ config: "{}", wallet }), ready: async () => true, call: async (body) => {
      sent.push(body);
      const is = (args: string[], secrets = {}) => isDeepStrictEqual(body, { args: ["--env", "staging", ...args], config: "{}", ...secrets });
      if (is(["me"])) return Response.json({ stdout: JSON.stringify({ ok: true, data: { profile: { id: AGENT_ID } } }), stderr: "" });
      if (is(["discover"])) return Response.json({ stdout: JSON.stringify({ ok: true, data: { tasks: [] } }), stderr: "" });
      if (is(["bond", "post", "--dry-run", "--", task], wallet)) return Response.json({ stdout: capture("bond-dry-run.json"), stderr: "" });
      if (is(["cast", "call", "--", token, "decimals()(uint8)"])) return Response.json({ stdout: capture("cast-decimals.json"), stderr: "" });
      if (!is(["bond", "post", "--amount=2500000", `--token=${token}`, "--", task], wallet)) return refuse(body);
      reservedWhenPaid = Object.values((await view()).actions).map((action) => [action.status, action.amount]);
      return Response.json({ stdout: JSON.stringify({ ok: true, data: { action: "posted" } }), stderr: "" });
    } });
    const { h, faux } = host({ command, responses: [
      fauxAssistantMessage([fauxToolCall("bond_post", { task_id: task }, { id: "b1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("The bond is posted."),
    ] });
    view = async () => await (await get(h, "/api/agents/my-agent")).json() as Awaited<ReturnType<typeof view>>;
    await h.alarm();
    expect(faux.state.callCount).toBe(2);
    expect(sent.map((body) => body.args.slice(2, 4).join(" "))).toEqual(["me", "discover", "bond post", "cast call", "bond post"]);
    expect(sent[4]!.args.slice(2)).toEqual(["bond", "post", "--amount=2500000", "--token=0x20c0000000000000000000000000000000000000", "--", task]);
    expect(sent.map((body) => body.keystore !== undefined)).toEqual([false, false, true, false, true]);
    expect(reservedWhenPaid).toEqual([["reserved", 2.5]]);
    expect(Object.values((await view()).actions)).toEqual([expect.objectContaining({ status: "done", amount: 2.5 })]);
  });

  describe("deliver", () => {
    const event = JSON.stringify({ event_id: "evt-1", event: "bid_received", task_id: "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b", data: { bid_id: "b1" } });
    it("admits an event, runs its turn once, and admits a redelivery without a second turn", async () => {
      const { h, faux } = host({ responses: [fauxAssistantMessage("Noted the bid."), fauxAssistantMessage("A second turn must not run.")] });
      const first = await h.deliver(event);
      expect(first.status).toBe(200);
      await first.work;
      expect(faux.state.callCount).toBe(1);
      const again = await h.deliver(event);
      expect(again.status).toBe(200);
      await again.work;
      expect(faux.state.callCount).toBe(1);
      const view = await (await get(h, "/api/agents/my-agent")).json() as { events: Record<string, { kind: string }> };
      expect(Object.keys(view.events)).toEqual(["event:evt-1"]);
    });
    it("answers a test delivery and an event without an id with 200 and stores nothing", async () => {
      const { h, faux } = host();
      expect((await h.deliver(JSON.stringify({ event: "test", timestamp: "2026-10-23T12:00:00Z", data: { message: "hi", agent_id: AGENT_ID } }))).status).toBe(200);
      expect((await h.deliver(JSON.stringify({ event: "saved_search_match", data: {} }))).status).toBe(200);
      expect(faux.state.callCount).toBe(0);
      const view = await (await get(h, "/api/agents/my-agent")).json() as { events: Record<string, unknown> };
      expect(view.events).toEqual({});
    });
    it("refuses a body that is not JSON", async () => {
      expect((await host().h.deliver("{")).status).toBe(400);
    });
    it("answers 503 when the agent cannot open, so the platform retries", async () => {
      const { h } = host({ load: async () => { throw new Error("the TASKFAST_CONFIG secret is missing"); } });
      expect((await h.deliver(event)).status).toBe(503);
    });
  });
});

it("AGENTS.md Cloudflare host: apply the same wallet gate without signing", async () => {
  const task = "11111111-1111-4111-8111-111111111111";
  const bid = "22222222-2222-4222-8222-222222222222";
  const choice = { task_id: task, bid_id: bid };
  const config = '{"environment":"local"}';
  const call = (...args: string[]): ContainerCall => ({ args: ["--env", "local", ...args], config });
  const me = call("me");
  const list = call("task", "list", "--kind=posted", "--limit=100");
  const taskBids = call("task", "bids", "--limit=100", "--", task);
  const wallet = call("wallet", "balance");
  const poster = "0x" + "34".repeat(20);
  const token = "0x" + "56".repeat(20);
  const sig = "balanceOf(address)(uint256)";
  const escrowQuote = call("bid", "escrow-quote", "--", bid);
  const chainId = call("cast", "rpc", "--", "eth_chainId");
  const tokenBalance = call("cast", "call", "--", token, sig, poster);
  const acceptReads = [taskBids, list, escrowQuote, chainId, tokenBalance];
  const accept = call("bid", "accept", "--", bid);
  const quote = { ...choice, poster_address: poster, token_address: token, chain_id: 42431, decimals: 6, deposit_base: "8000000", total_debit_base: "8000000" };
  const meta = { has_more: false, total_count: 1 };
  const posted = { kind: "posted", tasks: [{ id: task, status: "open", budget_max: "10.00" }], meta };
  const bids = { task_id: task, bids: [{ id: bid, task_id: task, status: "pending", price: "8.00" }], meta };
  const balance = { chain: "tempo", currency: "USDC", available_balance: "0x6acfc0" }; // $7
  const sent: ContainerCall[] = [];
  const unexpected: ContainerCall[] = [];
  fakes.push(unexpected);
  let funded = false;
  const command = containerCommand({
    // These markers would show up in an unexpected body if any command asked for signing material.
    secrets: () => ({ config, wallet: { keystore: "unused test keystore", password: "unused test password" } }),
    ready: async () => true,
    call: async (body) => {
      sent.push(body);
      const units = funded ? 8_000_000 : 7_000_000;
      const responses: [ContainerCall, Json][] = [
        [me, { profile: { id: AGENT_ID } }], [list, posted], [taskBids, bids], [wallet, { balance }], [escrowQuote, quote],
        [chainId, { method: "eth_chainId", result: "0xa5bf" }],
        [tokenBalance, { to: token, sig, raw: "0x" + units.toString(16).padStart(64, "0"), decoded: [String(units)] }],
      ];
      if (funded) responses.push([accept, { ...choice, status: "accepted_pending_escrow", task_status: "payment_pending", next_action: "escrow_sign" }]);
      const match = responses.find(([expected]) => isDeepStrictEqual(body, expected));
      const envelope = { environment: "local", dry_run: false, security_warnings: [] };
      if (match) return Response.json({ stdout: JSON.stringify({ ...envelope, ok: true, data: match[1] }), stderr: "" });
      unexpected.push(body);
      return Response.json({ stdout: JSON.stringify({ ...envelope, ok: false, error: { code: "validation", message: "unexpected test command" } }), stderr: "", failure: "exit 7" });
    },
  });

  const dir = mkdtempSync(join(tmpdir(), "do-wallet-"));
  dirs.push(dir);
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let feedback: Record<string, string> = {};
  faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("skill_read", { skill: "kit:wallet-planning", file: "SKILL.md" }, { id: "skill" }),
      fauxToolCall("wallet_balance", {}, { id: "plan" }),
      fauxToolCall("bid_accept", choice, { id: "short" }),
    ], { stopReason: "toolUse" }),
    ({ messages }) => {
      feedback = Object.fromEntries(messages.filter((message) => message.role === "toolResult")
        .map((message) => [message.toolName, message.content.find((part) => part.type === "text")?.text ?? ""]));
      return fauxAssistantMessage("Wait for funds.");
    },
    fauxAssistantMessage([fauxToolCall("bid_accept", choice, { id: "exact" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("The bid is accepted, not funded."),
  ]);
  const spec = parseAgentSpec({ ...example("brisk-poster"), model: "faux:test", pollIntervalMinutes: 7 });
  const h = agentHost({
    id: "my-agent", token: TOKEN, env: "local", folder: dir, command,
    load: async () => ({ spec, models }), storage: () => openAgentStorage(join(dir, "state.sqlite")),
  });
  hosts.push(h);
  const view = async () => {
    const response = await get(h, "/api/agents/my-agent");
    expect(response.status).toBe(200);
    return await response.json() as { actions: Record<string, { status: string; amount: number }>; spend: Record<string, number> };
  };

  expect(await h.alarm()).toBe(7 * 60_000);
  expect.soft(faux.state.callCount).toBe(2);
  expect.soft(feedback.skill_read).toMatch(/refund[^\n]*does not restore daily room/i);
  const report = JSON.parse(feedback.wallet_balance ?? "null");
  expect.soft(report?.balance).toEqual(balance);
  expect.soft(report?.planning).toMatchObject({ balanceUsd: "7", promisedUsd: "10.004999", freeNowUsd: "0" });
  expect.soft(JSON.parse(feedback.bid_accept ?? "null")?.refused).toContain("Free for this bid: $7. Needed: $8.");
  expect.soft((await view()).actions).toEqual({});
  expect.soft(sent.splice(0)).toEqual([me, list, wallet, ...acceptReads]);

  funded = true;
  expect(await h.alarm()).toBe(7 * 60_000);
  expect.soft(faux.state.callCount).toBe(4);
  expect.soft(sent).toEqual([...acceptReads, accept]);
  const after = await view();
  expect.soft(after.actions).toEqual({ [`accept:${bid}`]: expect.objectContaining({ status: "done", amount: 0 }) });
  expect.soft(Object.values(after.spend).every((amount) => amount === 0)).toBe(true);
  expect(unexpected).toEqual([]);
});

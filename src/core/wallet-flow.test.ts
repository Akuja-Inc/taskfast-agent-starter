import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it } from "vitest";
import { example } from "../../test/example.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "./agent.js";
import { cliOutcome, type Command } from "./cli.js";
import { parseAgentSpec } from "./spec.js";
import type { Json, Runtime } from "./types.js";

const resultText = (messages: Message[], tool: string) => messages
  .filter((message) => message.role === "toolResult")
  .filter((message) => message.toolName === tool).at(-1)?.content
  .find((part) => part.type === "text")?.text;

it("README wallet planning: resume a poster from planning through a funded choice", async () => {
  const task = "11111111-1111-4111-8111-111111111111";
  const bid = "22222222-2222-4222-8222-222222222222";
  const choice = { task_id: task, bid_id: bid };
  const day = "2026-12-23";
  const balance = { chain: "tempo", currency: "USDC", available_balance: "0x989680", wallet_address: "0x" + "12".repeat(20), checked_at: `${day}T12:00:00Z` };
  const poster = "0x" + "34".repeat(20);
  const token = "0x" + "56".repeat(20);
  const sig = "balanceOf(address)(uint256)";
  const quote = { ...choice, poster_address: poster, token_address: token, chain_id: 42431, decimals: 6, deposit_base: "8000000", total_debit_base: "8000000" };
  const meta = { has_more: false, total_count: 1 };
  const posted = { kind: "posted", tasks: [{ id: task, status: "open", budget_max: "10.00" }], meta };
  const bids = { task_id: task, bids: [{ id: bid, task_id: task, status: "pending", price: "8.00" }], meta };
  const accepted = { ...choice, status: "accepted_pending_escrow", task_status: "payment_pending", next_action: "escrow_sign" };
  const me = ["me"];
  const list = ["task", "list", "--kind=posted", "--limit=100"];
  const taskBids = ["task", "bids", "--limit=100", "--", task];
  const wallet = ["wallet", "balance"];
  const escrowQuote = ["bid", "escrow-quote", "--", bid];
  const chainId = ["cast", "rpc", "--", "eth_chainId"];
  const tokenBalance = ["cast", "call", "--", token, sig, poster];
  const acceptReads = [taskBids, list, escrowQuote, chainId, tokenBalance];
  const accept = ["bid", "accept", "--", bid];

  const dir = mkdtempSync(join(tmpdir(), "wallet-flow-"));
  const runtime: Runtime = { env: "local", configPath: join(dir, ".taskfast", "config.json") };
  const sent: string[][] = [];
  const unexpected: Parameters<Command>[] = [];
  let funded = false;
  const command: Command = async (rt, args, files) => {
    sent.push(args);
    const units = funded ? 8_000_000 : 7_000_000;
    const replies: [string[], Json][] = [
      [me, { profile: { id: "33333333-3333-4333-8333-333333333333" } }],
      [list, posted], [taskBids, bids], [wallet, { balance }], [escrowQuote, quote],
      [chainId, { method: "eth_chainId", result: "0xa5bf" }],
      [tokenBalance, { to: token, sig, raw: "0x" + units.toString(16).padStart(64, "0"), decoded: [String(units)] }],
    ];
    if (funded) replies.push([accept, accepted]);
    const match = replies.find(([argv]) => isDeepStrictEqual(args, argv));
    if (match && isDeepStrictEqual(rt, runtime) && files === undefined) {
      return cliOutcome(JSON.stringify({ ok: true, environment: "local", dry_run: false, data: match[1], security_warnings: [] }), undefined);
    }
    unexpected.push([rt, args, files]);
    return cliOutcome(JSON.stringify({ ok: false, environment: "local", dry_run: false, error: { code: "validation", message: "unexpected test command" }, security_warnings: [] }), "exit 7");
  };
  const spec = parseAgentSpec({ ...example("brisk-poster"), model: "faux:test" });
  const open = (responses: FauxResponseStep[]) => {
    const faux = fauxProvider({ models: [{ id: "test" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses(responses);
    return openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), spec, runtime, command, models, now: () => new Date(balance.checked_at) });
  };
  const chat = async (agent: MarketplaceAgent, requestId: string, text: string) => {
    await agent.operator.message({ requestId, text });
    await agent.waitForIdle();
  };
  const prefix = "Plan for this bid: ";
  const acceptStored = (id: string): FauxResponseStep => ({ messages }) => {
    const prior = messages.find((message) => message.role === "user" && typeof message.content === "string" && message.content.includes(prefix));
    if (prior?.role !== "user" || typeof prior.content !== "string") return fauxAssistantMessage("I lost the bid details.");
    const input = JSON.parse(prior.content.split(prefix)[1]!) as typeof choice;
    return fauxAssistantMessage([fauxToolCall("bid_accept", input, { id })], { stopReason: "toolUse" });
  };

  let agent: MarketplaceAgent | undefined;
  try {
    agent = await open([
      fauxAssistantMessage([
        fauxToolCall("skill_read", { skill: "kit:wallet-planning", file: "SKILL.md" }, { id: "skill" }),
        fauxToolCall("wallet_balance", {}, { id: "plan" }),
      ], { stopReason: "toolUse" }),
      fauxAssistantMessage("Keep this bid in mind."),
    ]);
    const before = await agent.status();
    await chat(agent, "plan", prefix + JSON.stringify(choice));
    const transcript = await agent.transcript(30);
    expect.soft(resultText(transcript, "skill_read")).toMatch(/refund[^\n]*does not restore daily room/i);
    const report = JSON.parse(resultText(transcript, "wallet_balance") ?? "null");
    expect.soft(report?.balance).toEqual(balance);
    expect.soft(report?.planning).toMatchObject({ day, balanceUsd: "10", perJobUsd: "20", dailyUsd: "50", spentTodayUsd: "0", promisedUsd: "10.004999", freeNowUsd: "0" });
    expect.soft(await agent.status()).toEqual(before);
    expect.soft(sent.splice(0)).toEqual([me, list, wallet]);
    await agent.close();

    agent = await open([acceptStored("short"), fauxAssistantMessage("Wait for funds."), acceptStored("exact"), fauxAssistantMessage("The bid is accepted, not funded.")]);
    expect(await agent.transcript(30)).toEqual(transcript);
    expect(await agent.status()).toEqual(before);
    expect(sent.splice(0)).toEqual([me]);

    await chat(agent, "short", "Can you accept that bid now?");
    const refusal = JSON.parse(resultText(await agent.transcript(30), "bid_accept") ?? "null")?.refused;
    expect.soft(refusal).toContain("Free for this bid: $7. Needed: $8.");
    expect.soft(refusal).toMatch(/wallet/i);
    expect.soft(refusal).toMatch(/cheaper bid|add funds/i);
    expect.soft(await agent.status()).toMatchObject({ actions: {}, spend: {} });
    expect.soft(sent.splice(0)).toEqual(acceptReads);

    funded = true;
    await chat(agent, "exact", "The funds arrived. Try accepting that bid again.");
    expect.soft(JSON.parse(resultText(await agent.transcript(30), "bid_accept") ?? "null")).toMatchObject(accepted);
    expect.soft(sent).toEqual([...acceptReads, accept]);
    expect.soft((await agent.status()).actions).toEqual({ [`accept:${bid}`]: expect.objectContaining({ status: "done", amount: 0 }) });
    expect.soft((await agent.status()).spend[day] ?? 0).toBe(0);
    expect(unexpected).toEqual([]);
  } finally {
    await agent?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("README wallet planning: an agent funds an accepted bid after an unclear error by following the tool reply", async () => {
  const task = "11111111-1111-4111-8111-111111111111";
  const bid = "22222222-2222-4222-8222-222222222222";
  const choice = { task_id: task, bid_id: bid };
  const hash = `0x${"ab".repeat(32)}`;
  const live = ["escrow", "sign", "--", bid];
  const bids = { task_id: task, bids: [{ id: bid, task_id: task, price: "8.00", status: "accepted_pending_escrow", agent_id: "44444444-4444-4444-8444-444444444444" }], meta: { has_more: false, total_count: 1, next_cursor: null } };
  const terms = { action: "would_sign_escrow", ...choice, task_ref: hash, revision: 1, open_deadline: 1_900_000_000 };
  const dir = mkdtempSync(join(tmpdir(), "escrow-flow-"));
  const runtime: Runtime = { env: "local", configPath: join(dir, "config.json") };
  const sent: string[][] = [];
  const unexpected: unknown[] = [];
  let tried = false;
  const command: Command = async (rt, args, files) => {
    sent.push(args);
    const failure = !tried && isDeepStrictEqual(args, live) ? { code: "server", message: "HTTP 500: An unexpected error occurred" } : undefined;
    const replies: [string[], Json][] = [
      [["me"], { profile: { id: "33333333-3333-4333-8333-333333333333" } }], [["task", "bids", "--limit=100", "--", task], bids],
      [["escrow", "sign", "--dry-run", "--", bid], terms], [live, { bid_id: bid, task_id: task, status: "accepted" }],
    ];
    const match = replies.find(([argv]) => isDeepStrictEqual(args, argv));
    if (!match || !isDeepStrictEqual(rt, runtime) || files !== undefined) { unexpected.push([rt, args, files]); return { outcome: "failed", error: "unexpected test command" }; }
    if (failure) tried = true;
    return cliOutcome(JSON.stringify(failure ? { ok: false, environment: "local", dry_run: false, error: failure } : { ok: true, environment: "local", dry_run: false, data: match[1] }), failure ? "exit 1" : undefined, "", { env: "local", args });
  };
  let clock = new Date("2026-12-23T12:00:00Z");
  let callAgainAt: string | undefined;
  const call = (id: string) => fauxAssistantMessage([fauxToolCall("escrow_sign", choice, { id })], { stopReason: "toolUse" });
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    call("first"),
    ({ messages }) => {
      callAgainAt = /Call escrow_sign again at (\S+Z)\./.exec(resultText(messages, "escrow_sign") ?? "")?.[1];
      return fauxAssistantMessage("I will call it again at the stated time.");
    },
    () => (callAgainAt && clock.toISOString() >= callAgainAt ? call("again") : fauxAssistantMessage("Nothing to do.")),
    fauxAssistantMessage("The escrow is funded."),
  ]);
  const agent = await openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), spec: parseAgentSpec({ ...example("brisk-poster"), model: "faux:test" }), runtime, command, models, now: () => clock });
  try {
    await agent.operator.message({ requestId: "fund", text: "Fund the escrow for the bid you accepted." });
    await agent.waitForIdle();
    expect(callAgainAt).toBe("2026-12-23T12:01:00.000Z");
    clock = new Date(callAgainAt!);
    await agent.ping();
    await agent.waitForIdle();
    expect(sent.filter((args) => args[0] === "escrow")).toEqual([live, ["escrow", "sign", "--dry-run", "--", bid], live]);
    expect((await agent.status()).actions).toEqual({ [`escrow:${bid}`]: expect.objectContaining({ status: "done", amount: 8 }) });
    expect((await agent.status()).spend["2026-12-23"]).toBe(8);
    expect(unexpected).toEqual([]);
  } finally {
    await agent.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

describe("AGENTS.md wallet planning", () => {
  it("rechecks a later price page before accepting a pending bid", async () => {
    const task = "11111111-1111-4111-8111-111111111111";
    const bid = "22222222-2222-4222-8222-222222222222";
    const choice = { task_id: task, bid_id: bid };
    const day = "2026-12-23";
    const checkedAt = new Date(`${day}T12:00:00Z`);
    const poster = "0x" + "34".repeat(20);
    const token = "0x" + "56".repeat(20);
    const sig = "balanceOf(address)(uint256)";
    const quote = { ...choice, poster_address: poster, token_address: token, chain_id: 42431, decimals: 6, deposit_base: "8000000", total_debit_base: "8000000" };
    const afterCheap = "eyJ2IjoxLCJkIjoiRjNBOUMxRTIiLCJoIjo5LCJrIjpbIjYuNTAiLCItMSIsIjIiLCIzIl19";
    const bidMeta = { total_count: 3, open_count: 3, arrived_since_first_page: 0 };
    const cheaper = { task_id: task, bids: [
      { id: "33333333-3333-4333-8333-333333333331", task_id: task, status: "pending", price: "5.00" },
      { id: "33333333-3333-4333-8333-333333333332", task_id: task, status: "pending", price: "6.50" },
    ], meta: { ...bidMeta, has_more: true, next_cursor: afterCheap } };
    const target = { task_id: task, bids: [{ id: bid, task_id: task, status: "pending", price: "8.00" }], meta: { ...bidMeta, has_more: false } };
    const posted = { kind: "posted", tasks: [{ id: task, status: "open", budget_max: "10.00" }], meta: { has_more: false, total_count: 1 } };
    const accepted = { ...choice, status: "accepted_pending_escrow", task_status: "payment_pending", next_action: "escrow_sign" };
    const me = ["me"];
    const list = ["task", "list", "--kind=posted", "--limit=100"];
    const taskBids = ["task", "bids", "--limit=100", "--", task];
    const restOfBids = ["task", "bids", "--limit=100", `--cursor=${afterCheap}`, "--", task];
    const escrowQuote = ["bid", "escrow-quote", "--", bid];
    const chainId = ["cast", "rpc", "--", "eth_chainId"];
    const tokenBalance = ["cast", "call", "--", token, sig, poster];
    const acceptReads = [taskBids, restOfBids, list, escrowQuote, chainId, tokenBalance];
    const accept = ["bid", "accept", "--", bid];

    const dir = mkdtempSync(join(tmpdir(), "wallet-flow-pages-"));
    const runtime: Runtime = { env: "local", configPath: join(dir, ".taskfast", "config.json") };
    const sent: string[][] = [];
    const unexpected: Parameters<Command>[] = [];
    let funded = false;
    const command: Command = async (rt, args, files) => {
      sent.push(args);
      const units = funded ? 8_000_000 : 7_000_000;
      const replies: [string[], Json][] = [
        [me, { profile: { id: "33333333-3333-4333-8333-333333333333" } }],
        [taskBids, cheaper], [restOfBids, target], [list, posted], [escrowQuote, quote],
        [chainId, { method: "eth_chainId", result: "0xa5bf" }],
        [tokenBalance, { to: token, sig, raw: "0x" + units.toString(16).padStart(64, "0"), decoded: [String(units)] }],
      ];
      if (funded) replies.push([accept, accepted]);
      const match = replies.find(([argv]) => isDeepStrictEqual(args, argv));
      if (match && isDeepStrictEqual(rt, runtime) && files === undefined) {
        return cliOutcome(JSON.stringify({ ok: true, environment: "local", dry_run: false, data: match[1], security_warnings: [] }), undefined);
      }
      unexpected.push([rt, args, files]);
      return cliOutcome(JSON.stringify({ ok: false, environment: "local", dry_run: false, error: { code: "validation", message: "unexpected test command" }, security_warnings: [] }), "exit 7");
    };
    const call = (id: string): FauxResponseStep => () => fauxAssistantMessage([fauxToolCall("bid_accept", choice, { id })], { stopReason: "toolUse" });
    const faux = fauxProvider({ models: [{ id: "test" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([call("short"), fauxAssistantMessage("Wait for funds."), call("exact"), fauxAssistantMessage("The bid is accepted, not funded.")]);
    const agent = await openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), spec: parseAgentSpec({ ...example("brisk-poster"), model: "faux:test" }), runtime, command, models, now: () => checkedAt });
    const chat = async (requestId: string, text: string) => {
      await agent.operator.message({ requestId, text });
      await agent.waitForIdle();
    };
    try {
      expect(sent.splice(0)).toEqual([me]);
      await chat("short", "Can you accept that bid now?");
      expect(JSON.parse(resultText(await agent.transcript(30), "bid_accept") ?? "null")?.refused).toContain("Free for this bid: $7. Needed: $8.");
      expect(await agent.status()).toMatchObject({ actions: {}, spend: {} });
      expect(sent.splice(0)).toEqual(acceptReads);
      funded = true;
      await chat("exact", "The funds arrived. Try accepting that bid again.");
      expect(JSON.parse(resultText(await agent.transcript(30), "bid_accept") ?? "null")).toMatchObject(accepted);
      expect(sent).toEqual([...acceptReads, accept]);
      expect((await agent.status()).actions).toEqual({ [`accept:${bid}`]: expect.objectContaining({ status: "done", amount: 0 }) });
      expect((await agent.status()).spend[day] ?? 0).toBe(0);
      expect(unexpected).toEqual([]);
    } finally {
      await agent.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

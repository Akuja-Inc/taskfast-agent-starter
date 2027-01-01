import { fauxAssistantMessage, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, LiveState } from "@earendil-works/pi-durable";
import { describe, expect, it, type TestContext } from "vitest";
import type { MarketplaceAgent } from "./agent.js";
import { openAgentKit, type Reply } from "../../test/agent-kit.js";
import { example } from "../../test/example.js";
import { failingStorage } from "../../test/failing-storage.js";
import { cliOutcome, type CliResult } from "./cli.js";
import { openReadLoop } from "./read-loop.js";
import { parseAgentSpec } from "./spec.js";
import { buildTimeline } from "./timeline.js";
import type { Json } from "./types.js";

const task = "11111111-1111-4111-8111-111111111111";
const agentId = "33333333-3333-4333-8333-333333333333";
const posted = ["task", "list", "--kind=posted"];
const get = ["task", "get", "--", task];
const knownTask = { id: task, status: "bidding" };
const page = { kind: "posted", tasks: [knownTask], meta: { next_cursor: null } };
const ok = (data: NonNullable<CliResult["data"]>): CliResult => ({ outcome: "ok", data });
const bid = (id: string) => ({ event_id: id, event: "bid_received", task_id: task });

const me: Reply = [["me"], () => ok({ profile: { id: agentId } })];
const listReply: Reply = [posted, () => ok(page)];
const getReply: Reply = [get, () => ok({ task: knownTask })];

async function open(test: TestContext, { replies = [], ...options }: Parameters<typeof openAgentKit>[1] = {}) {
  const calls: string[][] = [];
  const kit = await openAgentKit(test, {
    recoverEveryMs: 60000, ...options,
    replies: [me, ...replies].map(([args, answer, files]) => [args, () => { calls.push(args); return answer(); }, files]),
  });
  return { ...kit, calls };
}

type Call = [name: string, args?: Record<string, string | number>];
const list: Call = ["task_list", { kind: "posted" }];
const detail: Call = ["task_get", { task_id: task }];
let callId = 0;
const round = (...calls: Call[]) => fauxAssistantMessage(calls.map(([name, args]) => fauxToolCall(name, args ?? {}, { id: `loop-${++callId}` })), { stopReason: "toolUse" });
const repeat = (n: number, call: Call) => Array.from({ length: n }, () => round(call));
const end = () => fauxAssistantMessage("Done");
const sees = (text: string, response: ReturnType<typeof end>): FauxResponseFactory => ({ messages }) => {
  expect(messages.filter((message) => message.role === "user").at(-1)?.content).toContain(text);
  return response;
};
async function settle(agent: MarketplaceAgent) {
  await agent.recover();
  await agent.waitForIdle();
  await agent.recover();
}

let inputId = 0;
const message = (agent: MarketplaceAgent, text = "Check work", conversation?: ConversationId, steer?: true) =>
  agent.operator.message({ requestId: `input-${++inputId}`, text, ...(conversation === undefined ? {} : { conversation }), ...(steer ? { steer } : {}) });
const requestCount = (kit: Awaited<ReturnType<typeof open>>) => kit.faux.state.callCount;
const toolResults = async (agent: MarketplaceAgent, conversation?: ConversationId) =>
  (await agent.transcript(120, conversation)).filter((entry) => entry.role === "toolResult").flatMap((entry) => entry.content.flatMap((part) => part.type === "text" ? [part.text] : []));
function hold() {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
}

const warn = "No change. Act on what you know or wait for an event or check-in.";
const wait = "No change. Waiting for an event or check-in.";

function compare() {
  const loop = openReadLoop();
  let generation = 1;
  return (result: Json, call: Call = list, identity = true) => {
    const [name, args] = call;
    const state = { run: { first: identity ? 1 : undefined, inputs: [1], taskId: generation++, turns: generation }, tools: [{}] } as LiveState;
    return loop.observe(1 as ConversationId, state, name, [JSON.stringify(args)], result);
  };
}

describe("AGENTS.md Pi owns conversation", () => {
  it("ends unchanged trial 56c90b558222 reads and acts on the next bid", async (test) => {
    const { agent, faux, calls } = await open(test, { replies: [listReply, getReply] });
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
    expect({ lists: calls.filter((args) => args[1] === "list").length, gets: calls.filter((args) => args[1] === "get").length, firstRequests, secondRequests: faux.state.callCount - firstRequests }).toEqual({ lists: 4, gets: 4, firstRequests: 4, secondRequests: 4 });
    expect(calls).toEqual([["me"], ...Array.from({ length: 4 }, () => posted), ...Array.from({ length: 4 }, () => get)]);
  }, 15000);

  it("distinguishes task order from changed work", () => {
    const row = { ...knownTask, settlement: { payment_status: "held" }, open_deadline: 12, budget: "5.00" };
    const other = { ...knownTask, id: agentId };
    const ranked: Call = ["task_bids", { task_id: task }];
    const base = { ...page, tasks: [row, other] };
    const reordered = { meta: base.meta, tasks: [other, { budget: row.budget, open_deadline: 12, settlement: row.settlement, status: row.status, id: task }], kind: base.kind };
    const hit = compare();
    expect(hit(base)).toEqual({ result: base });
    expect(hit(reordered)).toEqual({ result: reordered });
    expect(hit(base)).toEqual({ result: { ...base, read_loop: warn } });
    expect(hit(reordered)).toEqual({ result: { ...reordered, read_loop: wait }, terminate: true });
    for (const changed of [
      ...[{ id: "a-new-task" }, { status: "approved" }, { settlement: { payment_status: "disbursed" } }, { open_deadline: 13 }, { budget: "6.00" }].map((change) => ({ ...base, tasks: [{ ...row, ...change }, other] })),
      { ...base, meta: { next_cursor: "new-page" } }, { ...base, tasks: [row, row, other] },
    ]) {
      const observe = compare();
      for (let i = 0; i < 3; i++) expect(observe(base).terminate).toBeUndefined();
      expect(observe(changed)).toEqual({ result: changed });
      expect(observe(base)).toEqual({ result: base });
      expect(observe(base)).toEqual({ result: base });
    }
    const pages: Call[] = [["task_list", { kind: "mine" }], ["task_list", { kind: "posted", cursor: "another" }], ["task_list", { kind: "posted", limit: 20 }]];
    for (const call of pages) {
      const observe = compare();
      for (let i = 0; i < 3; i++) observe(base);
      expect(observe(base, call)).toEqual({ result: base });
      expect(observe(base)).toEqual({ result: base });
    }
    const rankedData = { bids: [row, other] };
    const sameRank = compare();
    for (let i = 0; i < 3; i++) expect(sameRank(rankedData, ranked).terminate).toBeUndefined();
    expect(sameRank(rankedData, ranked).terminate).toBe(true);
    for (const [changed, call] of [[{ bids: [other, row] }, ranked], [rankedData, ["task_bids", { task_id: agentId }]]] as [Json, Call][]) {
      const observe = compare();
      for (let i = 0; i < 3; i++) observe(rankedData, ranked);
      expect(observe(changed, call)).toEqual({ result: changed });
    }
  });

  it("separates empty pages from unknown reads", async (test) => {
    const empty = { ...page, tasks: [] };
    const observe = compare();
    for (let i = 0; i < 3; i++) expect(observe(empty).terminate).toBeUndefined();
    expect(observe(empty).terminate).toBe(true);
    const examples: [Json, Call, boolean?][] = [
      [null, list], [{ error: "network" }, list], [{ kind: "posted" }, list], [{ ...page, tasks: "unknown" }, list],
      [{ note: "missing task" }, detail], [{ planning: { freeNowUsd: "unknown" } }, ["wallet_balance"]], [empty, list, false],
    ];
    for (const [unknown, call, identity] of examples) {
      const hit = compare();
      for (let i = 0; i < 3; i++) hit(empty);
      for (let i = 0; i < 4; i++) expect(hit(unknown, call, identity)).toEqual({ result: unknown });
      expect(hit(empty)).toEqual({ result: empty });
      expect(hit(empty)).toEqual({ result: empty });
      expect(hit(empty)).toEqual({ result: { ...empty, read_loop: warn } });
    }
    const wallet: Call = ["wallet_balance"];
    const full = { planning: { freeNowUsd: "4.00" } };
    const sameWallet = compare();
    for (let i = 0; i < 3; i++) expect(sameWallet(full, wallet).terminate).toBeUndefined();
    expect(sameWallet(full, wallet).terminate).toBe(true);
    const missingRoom = compare();
    for (let i = 0; i < 3; i++) missingRoom(full, wallet);
    expect(missingRoom({ planning: { freeNowUsd: "unknown" } }, wallet).terminate).toBeUndefined();
    expect(missingRoom(full, wallet)).toEqual({ result: full });

    let armed = false;
    let reads = 0;
    const kit = await open(test, { openStorage: (file) => failingStorage(file, () => armed), replies: [[posted, () => { armed = ++reads === 4; return ok(empty); }]] });
    kit.faux.setResponses(repeat(6, list));
    await message(kit.agent);
    await expect(kit.agent.closed).resolves.toMatchObject({ kind: "failed", error: expect.anything() });
    expect(kit.calls).toEqual([["me"], posted, posted, posted, posted]);
  }, 15000);

  it.each([
    [list, { tasks: [] }, { tasks: [knownTask] }, { tasks: [null] }],
    [["task_bids", { task_id: task }], { task_id: task, bids: [] }, { task_id: task, bids: [knownTask] }, { task_id: task, bids: [null] }],
    [["task_bids", { task_id: task }], { task_id: task, bids: [] }, { task_id: task, bids: [knownTask] }, { task_id: task }],
  ] as [Call, Json, Json, Json][])("does not compare incomplete collections for %j", (call, empty, present, incomplete) => {
    const same = compare();
    for (let i = 0; i < 3; i++) expect(same(empty, call).terminate).toBeUndefined();
    expect(same(empty, call).terminate).toBe(true);
    const broken = compare();
    for (let i = 0; i < 3; i++) broken(present, call);
    for (let i = 0; i < 4; i++) expect(broken(incomplete, call)).toEqual({ result: incomplete });
    expect(broken(present, call)).toEqual({ result: present });
  });

  it.each([
    ["task_list", "tasks"], ["discover", "tasks"], ["task_bids", "bids"], ["bid_list", "bids"],
    ["artifact_list", "artifacts"], ["task_files", "files"], ["message_list", "messages"],
    ["message_conversations", "conversations", "conversations"], ["agent_list", "agents"],
    ["payment_list", "payments"], ["review_list", "reviews"],
  ])("only counts usable pages from %s", (name, collection, inner?: string) => {
    const call: Call = [name];
    const body = (values: Record<string, Json>): Json => ({
      task_id: task, ...(inner ? { [collection]: values } : values),
    });
    const key = inner ?? collection;
    const empty = body({ [key]: [] });
    const row = body({ [key]: [{ id: task, title: "A row" }] });
    for (const valid of [empty, row]) {
      const same = compare();
      for (let i = 0; i < 3; i++) expect(same(valid, call).terminate).toBeUndefined();
      expect(same(valid, call).terminate).toBe(true);
    }
    const invalidRows: Json[] = [{ title: "A row" }, { id: 20, title: "A row" }, { id: "", title: "A row" }];
    for (const missing of [body({}), ...invalidRows.map((row) => body({ [key]: [row] }))]) {
      const observe = compare();
      for (let i = 0; i < 3; i++) observe(row, call);
      for (let i = 0; i < 4; i++) expect(observe(missing, call)).toEqual({ result: missing });
      expect(observe(row, call)).toEqual({ result: row });
    }
  });

  it("does not count an unsupported read even when its response is stable", () => {
    const config = { config: { submission_fee: "3.00" } };
    const observe = compare();
    for (let i = 0; i < 5; i++) expect(observe(config, ["platform_config"])).toEqual({ result: config });
  });

  it.for(["stable", "cash changed", "wallet changed"] as const)("ignores only the wallet check timestamp (%s)", { timeout: 15000 }, async (change, test) => {
    const postedPage = [...posted, "--limit=100"], walletArgs = ["wallet", "balance"];
    const balances: Json[] = [];
    const readBalance = () => {
      const balance = {
        chain: "tempo", currency: "USDC", available_balance: change === "cash changed" && balances.length >= 3 ? "0xb71b00" : "0x989680",
        wallet_address: `0x${(change === "wallet changed" && balances.length >= 3 ? "2" : "1").repeat(40)}`,
        checked_at: new Date(fixedTime + balances.length * 1000).toISOString(),
      };
      balances.push(balance);
      return ok({ balance });
    };
    const kit = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [
      [postedPage, () => ok({ kind: "posted", tasks: [], meta: { has_more: false, total_count: 0 } })], [walletArgs, readBalance],
    ] });
    kit.faux.setResponses([...repeat(8, ["wallet_balance"]), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    const reads = change === "stable" ? 4 : 7;
    expect(kit.calls).toEqual([["me"], ...Array.from({ length: reads }, () => [postedPage, walletArgs]).flat()]);
    expect(requestCount(kit)).toBe(reads);
    const results = (await toolResults(kit.agent)).map((text) => JSON.parse(text));
    expect(results.map((reply) => reply.balance)).toEqual(balances);
    expect(results.map((reply) => reply.planning.freeNowUsd)).toEqual(Array(reads).fill("4"));
    if (change !== "stable") expect(results[3].read_loop).toBeUndefined();
    expect(results.at(-1).read_loop).toBe(wait);
  });

  it("stops when 17 different requests start returning the same results again", async (test) => {
    const calls = Array.from({ length: 17 }, (_, i): Call => ["task_list", { kind: "posted", limit: i + 1 }]);
    const requests = calls.map((_, i) => [...posted, `--limit=${i + 1}`]);
    const kit = await open(test, { replies: requests.map((args) => [args, () => ok(page)]) });
    kit.faux.setResponses([...calls, ...calls].map((call) => round(call)).concat(end()));
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], ...requests, ...requests.slice(0, 3)]);
    expect(requestCount(kit)).toBe(20);
  }, 15000);

  it("shows the wait reason for alternating reads", async (test) => {
    const data = { ...page, note: "The original list note." };
    const kit = await open(test, { replies: [[posted, () => ok(data)], getReply] });
    const fifth: FauxResponseFactory = ({ messages }) => {
      expect(JSON.stringify(messages.filter((m) => m.role === "toolResult").at(-1))).toContain(warn);
      return round(list);
    };
    kit.faux.setResponses([round(list), round(detail), round(list), round(detail), fifth, end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], posted, get, posted, get, posted]);
    expect(requestCount(kit)).toBe(5);
    const [turn] = buildTimeline(await kit.agent.transcript(120));
    expect(turn?.replies).toHaveLength(5);
    const last = turn?.replies.at(-1);
    expect(last).toMatchObject({ text: "", calls: [{ name: "task_list", outcome: "ok" }] });
    expect(JSON.parse(last!.calls[0]!.result!)).toEqual({ ...data, read_loop: wait });
  }, 15000);

  it.for(["single", "batch", "mixed"] as const)("shows the reason after Pi truncates a large %s reply", { timeout: 15000 }, async (mode, test) => {
    const bids: Call = ["task_bids", { task_id: task }];
    const args = ["task", "bids", "--", task];
    const data = { task_id: task, bids: Array.from({ length: 25 }, (_, i) => ({ id: `bid-${i}`, pitch: "abc".repeat(1000) })) };
    expect(Buffer.byteLength(JSON.stringify(data))).toBeGreaterThan(50 * 1024);
    const kit = await open(test, { replies: [[args, () => ok(data)]] });
    const rounds = mode === "batch" ? [round(bids, bids), round(bids, bids)] : [
      ...repeat(3, bids), mode === "mixed" ? round(bids, ["remember", { note: "One more action" }]) : round(bids),
    ];
    kit.faux.setResponses([...rounds, end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], args, args, args, args]);
    expect(requestCount(kit)).toBe(rounds.length + Number(mode === "mixed"));
    const reason = mode === "single" ? wait : "No change. If every call in this round is unchanged, wait for an event or check-in.";
    const stored = (await toolResults(kit.agent)).filter((part) => part.startsWith("{") && part.includes('"bids"')).at(-1)!;
    expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(50 * 1024);
    expect(stored).toContain(`{"read_loop":${JSON.stringify(reason)},`);
    const last = buildTimeline(await kit.agent.transcript(120))[0]!.replies[rounds.length - 1]!;
    const shown = last.calls.filter((call) => call.name === "task_bids");
    expect(shown).toHaveLength(mode === "batch" ? 2 : 1);
    for (const call of shown) {
      expect(call).toMatchObject({ outcome: "ok", comparable: false });
      expect(call.result).toContain(reason);
      if (mode === "mixed") expect(call.result).not.toContain(wait);
    }
    if (mode === "mixed") expect((await kit.agent.status()).memory).toEqual(["One more action"]);
  });

  it("isolates overlapping runs and starts cold on reopen", async (test) => {
    const arrived = hold(), finish = hold(), steering = hold(), placed = hold();
    let reads = 0;
    const kit = await open(test, { replies: [[posted, async () => {
      if (++reads === 4) { arrived.release(); await finish.held; }
      if (reads === 11) { steering.release(); await placed.held; }
      return ok(page);
    }]] });
    kit.faux.setResponses([...repeat(4, list), ...repeat(4, list), end()]);
    await message(kit.agent, "Run A");
    try {
      await arrived.held;
      const peer = await kit.agent.conversations.create({ requestId: "new-peer", text: "Run B" });
      const chat = await kit.agent.conversations.open(peer.id);
      await chat!.waitForIdle(BACKGROUND_CONTEXT);
      expect(await toolResults(kit.agent, peer.id)).toHaveLength(4);
      expect(requestCount(kit)).toBe(8);
    } finally { finish.release(); }
    await settle(kit.agent);
    expect(await toolResults(kit.agent)).toHaveLength(4);
    expect(requestCount(kit)).toBe(8);

    const follow = repeat(4, list);
    kit.faux.setResponses([...repeat(3, list), sees("Steered", follow[0]!), ...follow.slice(1)]);
    await message(kit.agent, "Before steer");
    try {
      await steering.held;
      await message(kit.agent, "Steered", kit.agent.conversation.id, true);
      await kit.agent.recover();
    } finally { placed.release(); }
    await settle(kit.agent);
    const [beforeSteer, steered] = buildTimeline(await kit.agent.transcript(120)).slice(-2);
    expect(beforeSteer?.replies).toHaveLength(3);
    expect(steered?.replies).toHaveLength(4);
    expect(JSON.parse(steered!.replies[0]!.calls[0]!.result!)).toEqual(page);

    await kit.agent.close();
    const { agent: reopened } = await open(test, { dir: kit.dir, faux: kit.faux, replies: [listReply] });
    kit.faux.setResponses(repeat(4, list));
    await message(reopened, "After reopen");
    await settle(reopened);
    const latest = buildTimeline(await reopened.transcript(120)).at(-1);
    expect(latest?.replies).toHaveLength(4);
    expect(JSON.parse(latest!.replies[0]!.calls[0]!.result!)).toEqual(page);
  }, 15000);

  const skill: Call = ["skill_read", { skill: "kit:wallet-planning" }];
  const invalid: Call = ["task_get", {}];
  it.for([
    ["standalone skill", [skill], 0], ["skill before read", [skill, list], 1], ["skill after read", [list, skill], 1],
    ["invalid call", [invalid], 0], ["invalid call beside read", [list, invalid], 1],
  ] as [string, Call[], number][])("starts a new baseline after an unobserved %s slot", { timeout: 15000 }, async ([_case, unseen, reads], test) => {
    const kit = await open(test, { replies: [listReply] });
    kit.faux.setResponses([...repeat(3, list), round(...unseen), ...repeat(6, list), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], ...Array.from({ length: 7 + reads }, () => posted)]);
    expect(requestCount(kit)).toBe(8);
    const replies = buildTimeline(await kit.agent.transcript(120))[0]!.replies;
    for (const call of replies[3]!.calls.filter((call) => call.name !== "task_list")) {
      expect(call.outcome).toBe(call.name === "skill_read" ? "ok" : "failed");
    }
    expect(JSON.parse(replies[4]!.calls[0]!.result!)).toEqual(page);
  });

  it("ends an unchanged batch but lets a mixed round continue", async (test) => {
    let answer = () => ok(page);
    const kit = await open(test, { replies: [[posted, () => answer()]] });
    kit.faux.setResponses([round(list, list), round(list, list), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(requestCount(kit)).toBe(2);
    expect(kit.calls).toEqual([["me"], posted, posted, posted, posted]);

    for (const mixed of ["changed", "write first", "write last"] as const) {
      const before = requestCount(kit), start = kit.calls.length;
      answer = () => ok(mixed === "changed" && kit.calls.length === start + 4 ? { ...page, tasks: [] } : page);
      const remember: Call = ["remember", { note: mixed }];
      const last = mixed === "changed" ? round(list, list) : mixed === "write first" ? round(remember, list) : round(list, remember);
      kit.faux.setResponses([round(list, list), last, end()]);
      await message(kit.agent);
      await settle(kit.agent);
      expect(requestCount(kit) - before).toBe(3);
      expect(kit.calls.slice(start)).toEqual(mixed === "changed" ? [posted, posted, posted, posted] : [posted, posted, posted]);
      if (mixed === "changed") expect(JSON.parse((await toolResults(kit.agent)).at(-1)!)).toEqual({ ...page, tasks: [] });
      else expect((await kit.agent.status()).memory).toContain(mixed);
    }
    const before = requestCount(kit), start = kit.calls.length;
    answer = () => ok(page);
    kit.faux.setResponses([round(list, list, list, list, list), round(list, list), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(requestCount(kit) - before).toBe(2);
    expect(kit.calls.slice(start)).toEqual(Array.from({ length: 7 }, () => posted));
  }, 15000);
});

describe("AGENTS.md ACK means durable admission", () => {
  it("runs a bid queued during the terminating read once", async (test) => {
    const arrived = hold(), finish = hold();
    let reads = 0;
    const kit = await open(test, { replies: [[posted, async () => {
      if (++reads === 4) { arrived.release(); await finish.held; }
      return ok(page);
    }]] });
    kit.faux.setResponses([...repeat(4, list), sees("bid-queued", round(list)), ...repeat(3, list), end()]);
    await kit.agent.deliver(bid("bid-current"));
    try {
      await arrived.held;
      await kit.agent.deliver(bid("bid-queued"));
      await kit.agent.deliver(bid("bid-queued"));
      await kit.agent.recover();
      const events = await kit.agent.operator.events();
      expect(events["event:bid-queued"]).toMatchObject({ kind: "submitted", attempt: 0 });
      const running = buildTimeline(await kit.agent.transcript(120, events["event:bid-current"]!.conversation));
      const outcomes = running.flatMap((turn) => turn.replies.flatMap((reply) => reply.calls.map((call) => call.outcome)));
      expect(outcomes.sort()).toEqual(["ok", "ok", "ok", "pending"]);
    } finally { finish.release(); }
    await settle(kit.agent);
    const current = (await kit.agent.operator.events())["event:bid-current"]!;
    const queued = (await kit.agent.operator.events())["event:bid-queued"]!;
    expect([current, queued]).toMatchObject([{ kind: "done", attempt: 0 }, { kind: "done", attempt: 0 }]);
    if (current.kind !== "done" || queued.kind !== "done") throw new Error("both events must finish");
    expect(queued.conversation).toBe(current.conversation);
    expect(queued.submission).not.toBe(current.submission);
    const turns = buildTimeline(await kit.agent.transcript(120, queued.conversation));
    expect(turns.map(({ event }) => event)).toEqual([bid("bid-current"), bid("bid-queued")]);
    expect(turns.map((turn) => turn.replies.length)).toEqual([4, 4]);
    expect(JSON.parse(turns[1]!.replies[0]!.calls[0]!.result!)).toEqual(page);
    expect(requestCount(kit)).toBe(8);
    expect(kit.calls).toEqual([["me"], ...Array.from({ length: 8 }, () => posted)]);
  }, 15000);
});

const fixedTime = Date.parse("2026-12-28T20:00:00Z");
const capped = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test", limits: { dailyUsd: 5, perJobUsd: 4 } };
const refusedClaim = (message: string) => cliOutcome(JSON.stringify({ ok: false, error: { code: "validation", message } }), "refused");
const claim: Call = ["task_claim", { task_id: task }];
const claimArgs = ["task", "claim", "--", task];

describe("AGENTS.md Only a refusal is retried", () => {
  it("gives no bond pending reads for error text without the settled code", async (test) => {
    const uncoded: CliResult = { outcome: "failed", error: "validation: validation [bond_pending]: claim refused: bond_pending" };
    const kit = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [[claimArgs, () => uncoded], getReply] });
    kit.faux.setResponses([round(claim), ...repeat(10, detail), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], claimArgs, get, get, get, get]);
    expect((await kit.agent.status()).actions[`claim:${task}`]).toMatchObject({ status: "failed", amount: 0 });
  }, 15000);

  it("gives no bond pending reads for an unclear claim, also with the settled code", async (test) => {
    const unclear: CliResult = { outcome: "uncertain", error: "validation: validation [bond_pending]: claim refused: bond_pending", serverCode: "bond_pending" };
    const kit = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [[claimArgs, () => unclear], getReply] });
    kit.faux.setResponses([round(claim), ...repeat(10, detail), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], claimArgs, get, get, get, get]);
    expect((await kit.agent.status()).actions[`claim:${task}`]).toMatchObject({ status: "uncertain", amount: 0 });
  }, 15000);

  it("preserves the bond pending claim retry", async (test) => {
    let time = fixedTime, claims = 0;
    const token = "0x20c0000000000000000000000000000000000000";
    const dry = ["bond", "post", "--dry-run", "--", task];
    const decimals = ["cast", "call", "--", token, "decimals()(uint8)"];
    const bond = ["bond", "post", "--amount=2500000", `--token=${token}`, "--", task];
    const kit = await open(test, { now: () => new Date(time), spec: capped, replies: [
      getReply, [dry, () => ok({ action: "would_post_bond", amount: 2500000, token })], [decimals, () => ok({ decoded: ["6"] })], [bond, () => ok({ action: "posted" })],
      [claimArgs, () => ++claims === 1 ? refusedClaim("validation [bond_pending]: claim refused: bond_pending") : ok({ status: "in_progress" })],
    ] });
    const again: FauxResponseFactory = () => { time += 20000; return round(claim); };
    kit.faux.setResponses([
      ...repeat(3, detail), round(claim), round(detail), round(["bond_post", { task_id: task }]),
      ...repeat(4, detail), again, end(), end(),
    ]);
    await message(kit.agent);
    await settle(kit.agent);
    const state = await kit.agent.status();
    expect(state.actions).toMatchObject({ [`claim:${task}`]: { status: "done" }, [`bond:${task}`]: { status: "done", amount: 2.5 } });
    expect(kit.calls).toEqual([["me"], get, get, get, claimArgs, get, dry, decimals, bond, get, get, get, get, claimArgs]);
    expect(state.spend).toEqual({ "2026-12-28": 2.5 });
    expect(await kit.agent.operator.events()).toEqual({});

    let pendingTries = 0;
    const pending = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [
      getReply, [claimArgs, () => ++pendingTries === 1 ? refusedClaim("validation [bond_pending]: claim refused: bond_pending") : ok({ status: "in_progress" })],
    ] });
    pending.faux.setResponses([round(claim), ...repeat(4, detail), round(claim), end(), end()]);
    await message(pending.agent);
    await settle(pending.agent);
    expect(pending.calls).toEqual([["me"], claimArgs, get, get, get, get, claimArgs]);
    expect((await pending.agent.status()).actions[`claim:${task}`]).toMatchObject({ status: "done" });

    let tries = 0;
    const other = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [
      getReply, [claimArgs, () => ++tries === 1 ? refusedClaim("validation [bond_pending]: claim refused: bond_pending") : refusedClaim("validation [not_assigned]: not your job")],
    ] });
    other.faux.setResponses([round(claim), ...repeat(4, detail), round(claim), ...repeat(8, detail), end()]);
    await message(other.agent);
    await settle(other.agent);
    expect(other.calls).toEqual([["me"], claimArgs, get, get, get, get, claimArgs, get, get, get, get]);
  }, 15000);

  it.for(["unrelated", "another task", "declined", "same task"] as const)("does not bypass the stop for %s polling after bond_pending", { timeout: 15000 }, async (mode, test) => {
    const decline: Call = ["task_refuse", { task_id: task }];
    const declineArgs = ["task", "refuse", "--", task];
    const getB = ["task", "get", "--", agentId];
    const polling: Call = mode === "unrelated" ? list : mode === "another task" ? ["task_get", { task_id: agentId }] : detail;
    const args = mode === "unrelated" ? posted : mode === "another task" ? getB : get;
    const calls = mode === "same task" ? 9 : 4;
    const declined: Reply = [declineArgs, () => ok({ status: "refused" })];
    const polled: Reply = mode === "unrelated" ? listReply : mode === "another task" ? [getB, () => ok({ task: { ...knownTask, id: agentId } })] : getReply;
    const kit = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [
      [claimArgs, () => refusedClaim("validation [bond_pending]: claim refused: bond_pending")], ...(mode === "declined" ? [declined] : []), polled,
    ] });
    kit.faux.setResponses([round(claim), ...(mode === "declined" ? [round(decline)] : []), ...repeat(10, polling), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], claimArgs, ...(mode === "declined" ? [declineArgs] : []), ...Array.from({ length: calls }, () => args)]);
    if (mode === "declined") expect((await kit.agent.status()).actions[`refuse:${task}`]).toMatchObject({ status: "done" });
  });

  it.for(["refused claim", "pending claim", "successful decline"] as const)("preserves the first task's grace after a second task's %s", { timeout: 15000 }, async (mode, test) => {
    const secondClaim: Call = ["task_claim", { task_id: agentId }];
    const decline: Call = ["task_refuse", { task_id: agentId }];
    const claimB = ["task", "claim", "--", agentId], declineB = ["task", "refuse", "--", agentId];
    const pending = refusedClaim("validation [bond_pending]: claim refused: bond_pending");
    let claims = 0;
    const declined: Reply = [declineB, () => ok({ status: "refused" })];
    const kit = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [
      getReply, [claimArgs, () => ++claims === 1 ? pending : ok({ status: "in_progress" })],
      [claimB, () => mode === "refused claim" ? refusedClaim("validation [not_assigned]: not your job") : pending], ...(mode === "successful decline" ? [declined] : []),
    ] });
    kit.faux.setResponses([
      round(claim), round(detail), round(secondClaim), ...(mode === "successful decline" ? [round(decline)] : []),
      ...repeat(4, detail), round(claim), end(), end(),
    ]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], claimArgs, get, claimB, ...(mode === "successful decline" ? [declineB] : []), get, get, get, get, claimArgs]);
    const actions = (await kit.agent.status()).actions;
    expect(actions[`claim:${task}`]).toMatchObject({ status: "done" });
    expect(actions[`claim:${agentId}`]).toMatchObject({ status: "failed" });
    if (mode === "successful decline") expect(actions[`refuse:${agentId}`]).toMatchObject({ status: "done" });
  });

  it("keeps the claim grace when turning down the task had an unknown outcome", async (test) => {
    const decline: Call = ["task_refuse", { task_id: task }];
    const declineArgs = ["task", "refuse", "--", task];
    let claims = 0;
    const kit = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [
      getReply, [claimArgs, () => ++claims === 1 ? refusedClaim("validation [bond_pending]: claim refused: bond_pending") : ok({ status: "in_progress" })],
      [declineArgs, () => ({ outcome: "uncertain", error: "no response" })],
    ] });
    kit.faux.setResponses([round(claim), round(decline), round(decline), ...repeat(4, detail), round(claim), end(), end()]);
    await message(kit.agent);
    await settle(kit.agent);
    expect(kit.calls).toEqual([["me"], claimArgs, declineArgs, get, get, get, get, claimArgs]);
    expect((await kit.agent.status()).actions).toMatchObject({ [`refuse:${task}`]: { status: "uncertain" }, [`claim:${task}`]: { status: "done" } });
  }, 15000);
});

describe("AGENTS.md Code sets every amount", () => {
  it("reads the changed fee again before posting", async (test) => {
    const args = ["platform", "config"];
    const call: Call = ["platform_config"];
    const post: Call = ["post_task", { title: "Edit guide", description: "Copy edit the guide.", budget: "10.00", pickup_deadline_hours: 24 }];
    const write = ["post", "--title=Edit guide", "--description=Copy edit the guide.", "--budget=10.00", "--pickup-deadline-hours=24", "--yes"];
    for (const fee of ["6.00", "3.00", undefined]) {
      let reads = 0;
      const readFee = (): CliResult => {
        const current = ++reads < 4 ? "3.00" : fee;
        return current ? ok({ config: { submission_fee: current } }) : { outcome: "uncertain", error: "no fee reply" };
      };
      const accepted: Reply = [write, () => ok({ accepted: true })];
      const kit = await open(test, { now: () => new Date(fixedTime), spec: capped, replies: [[args, readFee], ...(fee === "3.00" ? [accepted] : [])] });
      kit.faux.setResponses([...repeat(3, call), round(post), end()]);
      await message(kit.agent);
      await settle(kit.agent);
      expect(kit.calls).toEqual([["me"], args, args, args, args, ...(fee === "3.00" ? [write] : [])]);
      const result = JSON.parse((await toolResults(kit.agent)).at(-1)!);
      const state = await kit.agent.status();
      if (fee === "3.00") {
        expect(result).toEqual({ accepted: true });
        expect(state.spend).toEqual({ "2026-12-28": 3 });
        expect(Object.values(state.actions)).toMatchObject([{ status: "done", amount: 3 }]);
      } else {
        expect(result).toEqual({ refused: fee ? "Allowance under your limits: $4. Needed: $6. You are over your limit: $6 is more than your $4 per job. Choose a cheaper action. Read wallet_balance for funds and commitments." : "could not read the submission fee: no fee reply" });
        expect(state.spend).toEqual({});
        expect(state.actions).toEqual({});
      }
    }
  }, 15000);
});

describe("AGENTS.md An event belongs to one conversation", () => {
  it("keeps check-in discovery outside the read streak", async (test) => {
    const kit = await open(test, { spec: { ...capped, role: "worker" }, now: () => new Date(fixedTime), replies: [[["discover"], () => ok({ tasks: [] })]] });
    for (let cycle = 1; cycle <= 2; cycle++) {
      kit.faux.setResponses([...repeat(6, ["discover"]), end()]);
      await kit.agent.ping();
      await settle(kit.agent);
      expect(requestCount(kit)).toBe(4 * cycle);
      expect(kit.calls).toEqual([["me"], ...Array.from({ length: 5 * cycle }, () => ["discover"])]);
    }
    const background = (await kit.agent.conversations.list()).find((row) => row.kind === "background");
    expect(background).toBeDefined();
    const turns = buildTimeline(await kit.agent.transcript(120, background!.id));
    expect(turns.map(({ kind, replies }) => [kind, replies.length])).toEqual([["poll", 4], ["poll", 4]]);
    expect(turns.every((turn) => turn.text.includes("Host discovery: no open tasks are new"))).toBe(true);
  }, 15000);
});

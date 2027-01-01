import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi, type TestContext } from "vitest";
import { openAgentKit, type Reply } from "../../test/agent-kit.js";
import type { MarketplaceAgent } from "./agent.js";
import type { CliResult } from "./cli.js";
import { Conversations, openConversations, setNeeds, type ConversationRow } from "./conversations.js";
import { Done } from "./conversation-list.js";
import { Events } from "./events.js";
import { FROZEN, Operator } from "./operator.js";
import { Policy, Route } from "./policy.js";
import { openAgentStorage } from "./storage.js";
import { EVENT_RETRY, type EventWork } from "./events.js";
import type { Limits } from "./types.js";

// The conversation list, creation, needs and answers, against real SQLite and Pi stores.
const context = BACKGROUND_CONTEXT;
vi.setConfig({ testTimeout: 30_000 });
const agentId = "33333333-3333-4333-8333-333333333333";
const post = { title: "Edit the guide", description: "Copy edit the short guide.", budget: "10.00", pickup_deadline_hours: 24 };
const me: Reply = [["me"], () => ({ outcome: "ok", data: { profile: { id: agentId } } })];
const feeRead: Reply = [["platform", "config"], () => ({ outcome: "ok", data: { config: { submission_fee: "3.00" } } })];
async function kit(test: TestContext, options: { dir?: string; limits?: Limits; replies?: Reply[]; now?: () => Date; unattended?: boolean; beforeCommit?: (batch: string) => void; log?: (line: string) => void } = {}) {
  const { limits, replies = [], beforeCommit, ...rest } = options;
  const counts = { batches: [] as string[] };
  const calls: string[][] = [];
  const opened = await openAgentKit(test, {
    ...rest, ...(limits ? { spec: { limits } } : {}), ...(options.now ? { recoverEveryMs: 60_000 } : {}),
    replies: [me, ...replies].map(([args, answer, files]) => [args, () => { calls.push(args); return answer(); }, files]),
    openStorage: async (file) => new Proxy(await openAgentStorage(file), {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "commit") {
            const batch = JSON.stringify(args[0]);
            counts.batches.push(batch);
            beforeCommit?.(batch);
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }),
  });
  return { ...opened, calls, counts };
}
const idle = async (agent: MarketplaceAgent, id: number) => (await agent.conversations.open(id as never))!.waitForIdle(context);
const rowOf = async (agent: MarketplaceAgent, id: number) => (await agent.conversations.list()).find((row) => row.id === id);
const userText = (messages: Awaited<ReturnType<MarketplaceAgent["transcript"]>>) => JSON.stringify(messages.filter((message) => message.role === "user"));

const TASK = "11111111-1111-4111-8111-111111111111";
const taskKey = `task:${TASK}`;
const read = ["task", "get", "--", TASK];
const bid = ["bid", "create", "--price=40.00", "--", TASK];
const bidReply: Reply = [bid, () => ({ outcome: "ok", data: {} })];
const seenAt = "2026-06-01T12:00:00.000Z";
const closedAt = "2026-06-09T12:00:00.000Z";
const later = "2026-09-01T12:00:00.000Z";
const notice = { event_id: "reopen-notice", event: "message_received", task_id: TASK, timestamp: later, data: { task_id: TASK, preview: "Thanks for the work." } };

async function finishedJob(k: Awaited<ReturnType<typeof kit>>, saved?: NonNullable<ReturnType<typeof Route.definition.initial>["finishedJob"]>) {
  k.faux.setResponses([fauxAssistantMessage("Seen.")]);
  await k.agent.deliver({ event_id: "original", event: "payout_approval_required", task_id: TASK, timestamp: seenAt, data: { title: "Edit the guide" } });
  await k.agent.recover();
  await k.agent.waitForIdle();
  await k.agent.recover();
  const row = (await k.agent.conversations.list()).find((item) => item.taskId === TASK)!;
  expect(row).toMatchObject({ side: "hire", jobState: "settling", jobStateAt: seenAt });
  await k.agent.conversation.commit(async (tx) => {
    const index = await tx.doc(Conversations);
    (await tx.doc(Done, "2026-06", "")).items.push({ id: row.id, kind: "job", taskId: TASK, title: row.title, createdAt: row.createdAt, doneAt: closedAt });
    if (saved) (await tx.doc(Route, taskKey, row.id)).finishedJob = saved;
    delete index.open[String(row.id)];
    index.revision++;
  }, context);
  return row;
}

const savedRoute = (agent: MarketplaceAgent) => agent.conversation.commit(async (tx) => JSON.stringify(await tx.doc(Route, taskKey, 0)), context);
const savedArchive = (agent: MarketplaceAgent) => agent.conversation.commit(async (tx) => JSON.stringify(await tx.doc(Done, "2026-06", "")), context);

it("conversations (AGENTS.md, An event belongs to one conversation): a legacy finished job reopens from the notice without rewriting the archive", async (test) => {
  let at = seenAt;
  const now = () => new Date(at);
  const first = await kit(test, { now });
  const { id, title } = await finishedJob(first);
  const routeBefore = await savedRoute(first.agent);
  const archiveBefore = await savedArchive(first.agent);
  expect(JSON.parse(routeBefore)).toEqual({ conversation: id, at: seenAt, title });
  expect(first.calls).toEqual([["me"]]);
  await first.agent.close();

  at = later;
  const k = await kit(test, { dir: first.dir, now });
  expect(await k.agent.conversations.find(id)).toMatchObject({ id, title, state: "done", done: { at: closedAt } });
  k.faux.setResponses([fauxAssistantMessage("Seen.")]);
  await k.agent.deliver(notice);
  await k.agent.recover();
  await k.agent.waitForIdle();
  expect(await k.agent.conversations.find(id)).toMatchObject({ id, title, side: "work", jobState: "assigned", jobStateAt: later });
  expect(await savedRoute(k.agent)).toBe(routeBefore);
  expect(await savedArchive(k.agent)).toBe(archiveBefore);
  expect(k.calls).toEqual([["me"]]);
  at = new Date(Date.parse(later) + 8 * 24 * 3600_000).toISOString();
  for (const poll of [1, 2]) {
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(await k.agent.conversations.find(id), `poll ${poll}`).toMatchObject({ id, title, side: "work", jobState: "assigned", jobStateAt: later });
    expect(k.calls).toEqual([["me"]]);
  }
  expect(await savedRoute(k.agent)).toBe(routeBefore);
  expect(await savedArchive(k.agent)).toBe(archiveBefore);
}, 30_000);

it("conversations (AGENTS.md, An event belongs to one conversation): a failed poll route lookup dispatches no task read", async () => {
  const row: ConversationRow = { kind: "job", title: "Edit the guide", taskId: TASK, side: "work", jobState: "bid placed", jobStateAt: seenAt, createdAt: seenAt, activityAt: seenAt };
  const finishedJob = { side: "work", jobState: "bid placed", jobStateAt: seenAt };
  const sentinel = new Error("task route snapshot failed");
  const lookups: string[] = [];
  const reads: string[] = [];
  const commits: string[] = [];
  let unread = true;
  const conversations = openConversations({
    harness: {
      snapshot: async (def: unknown, ...rest: unknown[]) => {
        if (def === Conversations) return { initialized: true, revision: 1, open: { 7: row } };
        if (def !== Route) return undefined;
        lookups.push(rest[0] as string);
        if (unread) throw sentinel;
        return { conversation: 7, at: seenAt, title: row.title, finishedJob };
      },
    } as never,
    root: { id: 0 as never, commit: async () => { commits.push("commit"); } } as never,
    context, model: { provider: "faux", modelId: "test" }, now: () => new Date(closedAt),
    maySchedule: async () => true, fresh: async () => {}, queue: { admit: async () => ({}) } as never,
    cap: { start: async () => ({ started: true }), waiting: async () => [], limit: 3 } as never,
    work: async () => ({ actions: {}, spend: {}, events: {} }), kick: () => {},
    readTask: async (taskId: string) => { reads.push(taskId); return { outcome: "ok" }; }, agentId: async () => undefined,
  });
  await expect(conversations.closeStale()).rejects.toBe(sentinel);
  expect(lookups).toEqual([taskKey]);
  expect(reads).toEqual([]);
  expect(commits).toEqual([]);
  unread = false;
  await conversations.closeStale();
  expect(lookups).toEqual([taskKey, taskKey]);
  expect(reads).toEqual([]);
  expect(commits).toEqual([]);
});

it("conversations (AGENTS.md, An event belongs to one conversation): a route read failure leaves a notice admitted and the finished job untouched", async (test) => {
  let at = seenAt;
  const logs: string[] = [];
  const k = await kit(test, { now: () => new Date(at), log: (line) => logs.push(line) });
  const { agent, faux, calls } = k;
  const saved = { side: "hire", jobState: "settling", jobStateAt: seenAt } as const;
  const { id, title } = await finishedJob(k, saved);
  const archive = await savedArchive(agent);
  const routeBefore = await savedRoute(agent);
  const inputs = userText(await agent.transcript(20, id));
  at = later;
  await agent.operator.setPaused(true);
  await agent.deliver(notice);
  await agent.recover();
  const fault = new Error("in-commit task route read failed");
  const commit = agent.conversation.commit.bind(agent.conversation);
  let faults = 0;
  const spy = vi.spyOn(agent.conversation, "commit").mockImplementation((work, ctx) => commit((tx) => work(new Proxy(tx, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "doc") return value.bind(target);
      return (...args: unknown[]) => {
        if (args[0] === Route && args[1] === taskKey && faults === 0) { faults++; throw fault; }
        return value.apply(target, args);
      };
    },
  })), ctx));
  try {
    await agent.operator.setPaused(false);
    expect(faults).toBe(1);
    expect(logs).toContain(`recovery: ${String(fault)}`);
    expect((await agent.operator.events())["event:reopen-notice"]).toEqual({ kind: "admitted", event: notice, attempt: 0 });
    expect(await rowOf(agent, id)).toBeUndefined();
    expect(await savedArchive(agent)).toBe(archive);
    expect(await savedRoute(agent)).toBe(routeBefore);
    expect(userText(await agent.transcript(20, id))).toBe(inputs);
  } finally {
    spy.mockRestore();
  }
  faux.setResponses([fauxAssistantMessage("Seen.")]);
  await agent.recover();
  await agent.waitForIdle();
  await agent.recover();
  expect(await agent.conversations.find(id)).toMatchObject({ id, title, ...saved });
  expect((await agent.operator.events())["event:reopen-notice"]).toMatchObject({ kind: "done", conversation: id });
  expect(userText(await agent.transcript(20, id)).split(notice.event_id)).toHaveLength(2);
  expect(calls).toEqual([["me"]]);
}, 20_000);

it("conversations (AGENTS.md, An event belongs to one conversation): a failed stale close does not split the route snapshot from Done", async (test) => {
  let at = seenAt;
  const now = () => new Date(at);
  const openTask: Reply = [read, () => ({ outcome: "ok", data: { task: { status: "open", worker_agent_id: null } } })];
  const fault = new Error("storage refused the stale close");
  const attempted: string[] = [];
  const first = await kit(test, { now, replies: [bidReply, openTask], beforeCommit: (batch) => {
    if (!batch.includes('"no reply"')) return;
    attempted.push(batch);
    throw fault;
  } });
  first.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: TASK, price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid sent."), fauxAssistantMessage("Seen.")]);
  await first.agent.conversations.create({ requestId: "bid-before-failure", text: "Bid on it." });
  await first.agent.waitForIdle();
  const row = (await first.agent.conversations.list()).find((item) => item.taskId === TASK)!;
  expect(row).toMatchObject({ side: "work", jobState: "bid placed", jobStateAt: seenAt });
  const routeBefore = await savedRoute(first.agent);
  at = closedAt;
  await expect(first.agent.ping()).rejects.toThrow(fault.message);
  expect(attempted).toHaveLength(1);
  expect(attempted[0]).toContain('"finishedJob"');
  expect(await first.agent.closed).toMatchObject({ kind: "failed", error: expect.objectContaining({ message: expect.stringContaining(fault.message) }) });
  expect(first.calls).toEqual([["me"], bid, read]);

  const k = await kit(test, { dir: first.dir, now, replies: [openTask] });
  expect(await rowOf(k.agent, row.id)).toEqual(row);
  expect((await k.agent.conversations.page({ section: "done" })).rows).toEqual([]);
  expect(await savedRoute(k.agent)).toBe(routeBefore);
  k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
  await k.agent.ping();
  await k.agent.waitForIdle();
  expect(await rowOf(k.agent, row.id)).toBeUndefined();
  expect((await k.agent.conversations.page({ section: "done" })).rows).toMatchObject([{ id: row.id, done: { at: closedAt, reason: "no reply" } }]);
  expect(JSON.parse(await savedRoute(k.agent))).toEqual({ ...JSON.parse(routeBefore), finishedJob: { side: "work", jobState: "bid placed", jobStateAt: seenAt } });
  expect(k.calls).toEqual([["me"], read]);
}, 20_000);

async function delayedFirstPoll(test: TestContext, first: { status: string; worker_agent_id: string | null }) {
  let at = seenAt;
  const now = () => new Date(at);
  const saved = { side: "work", jobState: "bid placed", jobStateAt: seenAt };
  const gets: string[][] = [];
  let held = Promise.resolve();
  const k = await kit(test, { now, replies: [bidReply, [read, async () => {
    const task = gets.push(read) === 1 ? first : { status: "open", worker_agent_id: null };
    if (gets.length === 1) await held;
    return { outcome: "ok", data: { task } };
  }]] });
  k.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: TASK, price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid sent."), fauxAssistantMessage("Seen.")]);
  await k.agent.conversations.create({ requestId: "bid-before-delayed-poll", text: "Bid on it." });
  await k.agent.waitForIdle();
  const row = (await k.agent.conversations.list()).find((item) => item.taskId === TASK)!;
  expect(row).toMatchObject({ side: "work", jobState: "bid placed", jobStateAt: seenAt });
  const routeBefore = await savedRoute(k.agent);
  const reopened = { conversation: row.id, at: seenAt, title: row.title, finishedJob: saved };
  let release = () => {};
  at = closedAt;
  held = new Promise<void>((resolve) => { release = resolve; });
  const delayed = k.agent.ping();
  try {
    await vi.waitFor(() => expect(gets).toEqual([read]));
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(gets).toEqual([read, read]);
    expect(await rowOf(k.agent, row.id)).toBeUndefined();
    expect(JSON.parse(await savedRoute(k.agent))).toEqual(reopened);
    at = seenAt;
    k.faux.setResponses([fauxAssistantMessage("Seen.")]);
    await k.agent.deliver(notice);
    await k.agent.recover();
    await k.agent.waitForIdle();
    expect(await rowOf(k.agent, row.id)).toMatchObject({ id: row.id, ...saved, activityAt: seenAt });
  } finally {
    at = closedAt;
    held = Promise.resolve();
    release();
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await delayed;
    await k.agent.waitForIdle();
  }
  expect((await k.agent.conversations.page({ section: "done" })).rows.filter((item) => item.id === row.id)).toMatchObject([{ id: row.id, done: { at: closedAt, reason: "no reply" } }]);
  expect(await rowOf(k.agent, row.id)).toMatchObject({ id: row.id, ...saved, activityAt: seenAt });
  expect(JSON.parse(await savedRoute(k.agent))).toEqual(reopened);
  k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
  await k.agent.ping();
  await k.agent.waitForIdle();
  expect(gets).toEqual([read, read]);
  expect(k.calls).toEqual([["me"], bid, read, read]);
}

it("conversations (AGENTS.md, An event belongs to one conversation): a delayed first poll cannot close a bid that another poll closed and a notice reopened", (test) => delayedFirstPoll(test, { status: "open", worker_agent_id: null }), 30_000);

it("conversations (AGENTS.md, An event belongs to one conversation): a delayed first poll cannot mark assigned a bid that another poll closed and a notice reopened", (test) => delayedFirstPoll(test, { status: "assigned", worker_agent_id: agentId }), 30_000);

it("conversations (plan 7.10): a chat created while paused gets its opening input once, after a reopen, and never again", async (test) => {
  const first = await kit(test);
  await first.agent.operator.setPaused(true);
  const { id } = await first.agent.conversations.create({ requestId: "req-1", text: "Look at today's bids." });
  // The creation commit stored the conversation and its pending input; nothing was submitted.
  expect(first.faux.state.callCount).toBe(0);
  expect((await rowOf(first.agent, id))?.first).toEqual({ requestId: `first:${id}`, text: "Look at today's bids." });
  await first.agent.close();
  const second = await kit(test, { dir: first.dir });
  expect(second.faux.state.callCount).toBe(0);
  second.faux.setResponses([fauxAssistantMessage("Looked.")]);
  await second.agent.operator.setPaused(false);
  await idle(second.agent, id);
  expect(second.faux.state.callCount).toBe(1);
  expect((await rowOf(second.agent, id))?.first).toBeUndefined();
  expect(userText(await second.agent.transcript(20, id as never))).toContain("Look at today's bids.");
  await second.agent.close();
  const third = await kit(test, { dir: first.dir });
  third.faux.setResponses([fauxAssistantMessage("Again?")]);
  await third.agent.recover();
  await idle(third.agent, id);
  expect(third.faux.state.callCount).toBe(0);
});

it("conversations (plan 7.2): two creates with one request ID make one conversation, and another ID makes another", async (test) => {
  const { agent } = await kit(test);
  await agent.operator.setPaused(true);
  const [one, two] = await Promise.all([agent.conversations.create({ requestId: "req-2", text: "First words." }), agent.conversations.create({ requestId: "req-2", text: "Retried words." })]);
  expect(one.id).toBe(two.id);
  expect((await agent.conversations.create({ requestId: "req-2", text: "Retried again." })).id).toBe(one.id);
  const other = await agent.conversations.create({ requestId: "req-3", text: "Another chat." });
  expect(other.id).not.toBe(one.id);
  const listed = await agent.conversations.list();
  expect(listed.map((row) => row.title).sort()).toEqual(["Another chat.", "Earlier conversation", "First words."]);
  expect(listed.find((row) => row.id === one.id)?.first?.text).toBe("First words.");
  for (const input of [{ requestId: "", text: "x" }, { requestId: "r", text: "  " }, { requestId: "r", text: "x".repeat(20_001) }]) await expect(agent.conversations.create(input)).rejects.toThrow();
});

it("conversations (plan 7.10): a reopen refuses a list that names a conversation the store does not have", async (test) => {
  const first = await kit(test);
  const missing: ConversationRow = { kind: "operator", title: "Ghost", createdAt: "2026-06-20T00:00:00.000Z", activityAt: "2026-06-20T00:00:00.000Z" };
  await first.agent.conversation.commit(async (tx) => { (await tx.doc(Conversations)).open["9999"] = missing; }, context);
  await first.agent.close();
  await expect(kit(test, { dir: first.dir })).rejects.toThrow(/conversation 9999 is listed but the store does not have it/);
});

it("conversations (AGENTS.md, Policy is permanent): the new documents leave the Policy, Operator and Events shapes as they were", async (test) => {
  const { agent, faux } = await kit(test);
  faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
  await agent.ping();
  await agent.waitForIdle();
  expect([Policy.definition.kind, Policy.definition.version, Operator.definition.kind, Operator.definition.version]).toEqual(["taskfast.policy", 2, "taskfast.operator", 1]);
  expect([Events.definition.kind, Events.definition.version]).toEqual(["taskfast.events", 1]);
  expect(Object.keys(await agent.status()).sort()).toEqual(["actions", "identity", "memory", "memoryRevision", "spend"]);
  expect(Object.keys(await agent.operator.state()).sort()).toEqual(["checked", "frozen", "messages", "orderRevision", "orders", "paused"]);
  expect(Object.values(await agent.operator.events())).toEqual([]);
  expect((await agent.conversations.list()).map((row) => [row.title, row.kind, row.state])).toEqual([["Background", "background", "idle"], ["Earlier conversation", "operator", "idle"]]);
});

it("conversations (plan 7.10): archiving the earlier conversation keeps it out of the list across reopens; a job is not archivable", async (test) => {
  const first = await kit(test);
  const { id } = await first.agent.conversations.create({ requestId: "req-4", text: "Chat." });
  await first.agent.operator.setPaused(true);
  const rootId = (await first.agent.conversations.list()).find((row) => row.title === "Earlier conversation")!.id;
  // The earlier conversation runs every event until slice 5, so it cannot be archived.
  expect(await first.agent.conversations.archive(rootId)).toBe("not_archivable");
  expect(await first.agent.conversations.archive(id)).toBe("done");
  expect(await first.agent.conversations.archive(id)).toBe("not_found");
  await first.agent.conversation.commit(async (tx) => { (await tx.doc(Conversations)).open["7"] = { kind: "job", title: "A job", createdAt: "2026-06-20T00:00:00.000Z", activityAt: "2026-06-20T00:00:00.000Z" }; }, context);
  expect(await first.agent.conversations.archive(7 as never)).toBe("not_archivable");
  await first.agent.conversation.commit(async (tx) => { delete (await tx.doc(Conversations)).open["7"]; }, context);
  await first.agent.close();
  const second = await kit(test, { dir: first.dir });
  expect((await second.agent.conversations.list()).map((row) => row.id)).toEqual([rootId]);
});

it("conversations (plan 7.12): a refused money write puts a refusal on the calling conversation, and a frozen one says why", async (test) => {
  const { agent, faux } = await kit(test, { limits: { perJobUsd: 2, dailyUsd: 50 }, replies: [feeRead] });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Refused.")]);
  await agent.ping();
  await agent.waitForIdle();
  const refused = (await agent.conversations.list()).find((row) => row.kind === "background")!;
  expect(refused.state).toBe("needs-you");
  expect(refused.needs).toMatchObject({ kind: "refused", text: expect.stringMatching(/\$3 is more than your \$2 per job/) });
  expect(await agent.conversations.answer(refused.id, { requestId: "ack-1", text: "Raise nothing; skip it." })).toBe("done");
  expect((await rowOf(agent, refused.id))?.needs).toBeUndefined();
  await agent.waitForIdle();
  await agent.operator.setFrozen(true);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", { ...post, title: "Another guide" })], { stopReason: "toolUse" }), fauxAssistantMessage("Frozen.")]);
  await agent.ping();
  await agent.waitForIdle();
  expect((await agent.conversations.list()).find((row) => row.kind === "background")?.needs).toMatchObject({ kind: "refused", text: expect.stringContaining(FROZEN) });
});

it("conversations (plan 7.12): ask_operator puts a question with its options on the conversation, and the answer clears it and reaches the model once", async (test) => {
  const { agent, faux } = await kit(test);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Translate the names only?", options: "Names only | Ask the poster" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Waiting for you."),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  const asked = (await agent.conversations.list()).find((row) => row.kind === "background")!;
  expect(asked).toMatchObject({ state: "needs-you", needs: { kind: "question", text: "Translate the names only?", options: ["Names only", "Ask the poster"] } });
  expect(JSON.stringify(await agent.transcript(20, asked.id as never))).toContain("Your operator has been asked");
  // While paused the answer is buffered with the question cleared in one commit, and nothing reaches the model.
  await agent.operator.setPaused(true);
  const asks = faux.state.callCount;
  faux.setResponses([fauxAssistantMessage("Names only, then.")]);
  expect(await agent.conversations.answer(asked.id, { requestId: "ans-1", text: "Names only." })).toBe("done");
  expect((await rowOf(agent, asked.id))?.needs).toBeUndefined();
  expect(faux.state.callCount).toBe(asks);
  expect(await agent.operator.queued()).toMatchObject([{ requestId: "answer:ans-1", text: "Names only." }]);
  // The retry comes while the answer is still buffered: once it runs, the finished check-in leaves the list and a retry would find nothing.
  expect(await agent.conversations.answer(asked.id, { requestId: "ans-1", text: "Names only." })).toBe("done");
  await agent.operator.setPaused(false);
  await agent.waitForIdle();
  expect((await rowOf(agent, asked.id))?.needs).toBeUndefined();
  expect(userText(await agent.transcript(30, asked.id as never)).split("Message from your operator:").length - 1).toBe(1);
  expect(await agent.conversations.answer(9999 as never, { requestId: "ans-2", text: "Hello." })).toBe("not_found");
});

it("conversations (plan 7.12): ask_operator refuses options past four and a conversation the list does not name", async (test) => {
  const { agent, faux } = await kit(test);
  const record = await agent.conversation.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
  const unlisted = (await agent.conversations.open(record.id))!;
  await unlisted.configure({ model: { provider: "faux", modelId: "test" } }, context);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Too many?", options: "a|b|c|d|e" }), fauxToolCall("ask_operator", { question: "Who answers?" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
  ]);
  await unlisted.submit({ type: "input", content: "Ask something." }, context);
  await unlisted.waitForIdle(context);
  const seen = JSON.stringify(await unlisted.context(context));
  expect(seen).toContain("options are at most 4 answers");
  expect(seen).toContain("this conversation is not listed");
  expect((await agent.conversations.list()).filter((row) => row.needs)).toEqual([]);
});

it("conversations (plan 7.1): a list row shows running while its turn runs, and transcripts read one conversation at a time", async (test) => {
  const { agent, faux } = await kit(test);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  faux.setResponses([async () => { started(); await held; return fauxAssistantMessage("Looked."); }]);
  const { id } = await agent.conversations.create({ requestId: "req-5", text: "Look around." });
  await running;
  expect((await rowOf(agent, id))?.state).toBe("running");
  release();
  await idle(agent, id);
  expect((await rowOf(agent, id))?.state).toBe("idle");
  expect(JSON.stringify(await agent.transcript(20, id as never))).toContain("Looked.");
  expect(JSON.stringify(await agent.transcript(20))).not.toContain("Looked.");
  await expect(agent.transcript(20, 9999 as never)).rejects.toThrow(/no conversation 9999/);
});

// plan 7.2: Slice 3 measures a store with a year of routes. 150,000 is the plan's estimate;
// the default is smaller so the suite stays quick. TASKFAST_ROUTES=150000 records the real figure.
it("conversations (plan 7.2): a store holding many route documents reopens and commits", async (test) => {
  const total = Number(process.env.TASKFAST_ROUTES ?? 3000);
  const first = await kit(test);
  for (let from = 0; from < total; from += 500) {
    await first.agent.conversation.commit(async (tx) => {
      for (let n = from; n < Math.min(total, from + 500); n++) (await tx.doc(Route, `action:seed-${n}`, 1)).at = "2026-06-20T00:00:00.000Z";
    }, context);
  }
  await first.agent.close();
  const began = performance.now();
  const second = await kit(test, { dir: first.dir, replies: [bidReply] });
  const opened = performance.now();
  await second.agent.operator.addOrder("Still works.");
  const committed = performance.now();
  // A reservation writes a new route beside the seeded ones.
  second.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: "11111111-1111-4111-8111-111111111111", price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid placed.")]);
  await second.agent.ping();
  await second.agent.waitForIdle();
  const reserved = performance.now();
  console.info(`routes=${total} open=${Math.round(opened - began)}ms commit=${Math.round(committed - opened)}ms turn-with-reservation=${Math.round(reserved - committed)}ms`);
  expect(Object.values((await second.agent.status()).actions).map((action) => action.status)).toEqual(["done"]);
  expect((await second.agent.operator.state()).orders).toEqual(["Still works."]);
  expect((await second.agent.conversations.list()).map((row) => row.title).sort()).toEqual(["Background", "Earlier conversation", "Task 11111111"]);
});

const ask = (question: string) => fauxAssistantMessage([fauxToolCall("ask_operator", { question })], { stopReason: "toolUse" });

it("conversations (plan 7.12): a retried old answer request ID clears no newer question and sends nothing", async (test) => {
  const { agent, faux } = await kit(test);
  faux.setResponses([ask("Q1?"), fauxAssistantMessage("Waiting."), ask("Q2?"), fauxAssistantMessage("Waiting again.")]);
  await agent.ping();
  await agent.waitForIdle();
  const { id } = (await agent.conversations.list())[0]!;
  expect(await agent.conversations.answer(id, { requestId: "r1", text: "Yes." })).toBe("done");
  await agent.waitForIdle();
  expect((await rowOf(agent, id))?.needs).toMatchObject({ kind: "question", text: "Q2?" });
  const calls = faux.state.callCount;
  expect(await agent.conversations.answer(id, { requestId: "r1", text: "Yes." })).toBe("done");
  await agent.waitForIdle();
  expect((await rowOf(agent, id))?.needs).toMatchObject({ kind: "question", text: "Q2?" });
  expect(faux.state.callCount).toBe(calls);
});

it("conversations (plan 7.12): a later question or refusal does not replace an unanswered question", async (test) => {
  const { agent, faux } = await kit(test, { limits: { perJobUsd: 2, dailyUsd: 50 }, replies: [feeRead] });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "First?" }), fauxToolCall("ask_operator", { question: "Second?" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
  await agent.ping();
  await agent.waitForIdle();
  expect((await agent.conversations.list())[0]!.needs).toMatchObject({ kind: "question", text: "First?" });
});

it("conversations (plan 7.10): a crash after the opening input is submitted and before it is cleared submits nothing twice", async (test) => {
  const first = await kit(test);
  first.faux.setResponses([fauxAssistantMessage("Looked.")]);
  const { id } = await first.agent.conversations.create({ requestId: "req-9", text: "Look at today's bids." });
  await idle(first.agent, id);
  expect(first.faux.state.callCount).toBe(1);
  // The lost clear: the row still holds the opening input Pi already has.
  await first.agent.conversation.commit(async (tx) => { (await tx.doc(Conversations)).open[String(id)]!.first = { requestId: `first:${id}`, text: "Look at today's bids." }; }, context);
  await first.agent.close();
  const second = await kit(test, { dir: first.dir });
  second.faux.setResponses([fauxAssistantMessage("Again?")]);
  await second.agent.recover();
  await idle(second.agent, id);
  expect(second.faux.state.callCount).toBe(0);
  expect((await rowOf(second.agent, id))?.first).toBeUndefined();
  expect(userText(await second.agent.transcript(20, id as never)).split("Look at today's bids.").length - 1).toBe(1);
});

it("conversations (plan 7.2: a past month never changes): the second list page reads only this month and last month, and keeps the older counts", async () => {
  const read: string[] = [];
  const months: Record<string, { id: number; kind: "job"; title: string; createdAt: string; doneAt: string }[]> = {};
  for (const month of ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"]) months[month] = [{ id: 9000 + Number(month.slice(5)), kind: "job", title: "Done", createdAt: `${month}-01T00:00:00.000Z`, doneAt: `${month}-01T00:00:00.000Z` }];
  const root = { id: 0 as never, commit: async () => {} };
  const conversations = openConversations({
    harness: {
      snapshot: async (def: unknown, ...rest: unknown[]) => {
        if (def === Done) { read.push(rest[0] as string); return { items: months[rest[0] as string] ?? [] }; }
        return { initialized: true, revision: 1, open: { 0: { kind: "operator", title: "Earlier", createdAt: "2026-01-15T00:00:00.000Z", activityAt: "2026-01-15T00:00:00.000Z" } } };
      },
      inspect: async () => ({ tasks: [], submissions: [] }),
    } as never,
    root: root as never, context, model: { provider: "faux", modelId: "test" }, now: () => new Date("2026-06-01T10:00:00Z"),
    maySchedule: async () => true, fresh: async () => {}, queue: { admit: async () => ({}) } as never,
    cap: { start: async () => ({ started: true }), waiting: async () => [], limit: 3 } as never,
    work: async () => ({ actions: {}, spend: {}, events: {} }), kick: () => {}, readTask: async () => ({ outcome: "ok" }), agentId: async () => undefined,
  });
  const first = await conversations.controls.page({ section: "needs" });
  expect(first.counts).toMatchObject({ doneToday: 1, doneEarlier: 5 });
  expect(new Set(read)).toEqual(new Set(Object.keys(months)));
  read.length = 0;
  const second = await conversations.controls.page({ section: "needs" });
  expect(second.counts).toMatchObject({ doneToday: 1, doneEarlier: 5 });
  expect(read.sort()).toEqual(["2026-05", "2026-06"]);
});

// An event the model never completes: the run fails until the event is abandoned (plan 7.12).
async function abandoned(test: TestContext, clock: { at: number }) {
  const k = await kit(test, { now: () => new Date(clock.at) });
  k.faux.setResponses(Array.from({ length: EVENT_RETRY.retries + 1 }, () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted model failure" })));
  await k.agent.deliver({ event_id: "stuck", event: "payment_signature_required" });
  for (let n = 0; n <= 2 * EVENT_RETRY.retries; n++) { await k.agent.recover(); await k.agent.waitForIdle(); clock.at += 3_600_000; }
  await k.agent.recover();
  const work = (await k.agent.operator.events())["event:stuck"]!;
  expect(work.kind).toBe("abandoned");
  return { ...k, conversation: work.conversation as number };
}
// The commits since `from` that touch the checked list, and the ones that delete a row's needs: one commit does both or the records can part.
const checkedWrites = (counts: { batches: string[] }, from: number) => counts.batches.slice(from).filter((batch) => batch.includes('"checked"'));
const needsDeletes = (counts: { batches: string[] }, from: number) => counts.batches.slice(from).filter((batch) => batch.includes('["d",["open"') && batch.includes('"needs"]]'));
const revisionOf = async (agent: MarketplaceAgent) => (await agent.conversations.overview()).revision;

it("needs (plan 7.12: abandoned): an abandoned event shows on the conversation its record names, keyed by the event, and Mark checked on the row checks both records in one commit", async (test) => {
  const k = await abandoned(test, { at: Date.parse("2026-10-13T12:00:00Z") });
  const row = await rowOf(k.agent, k.conversation);
  expect(row?.needs).toMatchObject({ kind: "abandoned", keys: ["event:stuck"] });
  expect(row?.needs?.text).toContain("payment_signature_required");
  // A stale revision changes neither record.
  const stale = await revisionOf(k.agent);
  await k.agent.conversations.create({ requestId: "bump", text: "Move the list." });
  expect(await revisionOf(k.agent)).toBeGreaterThan(stale);
  expect(await k.agent.conversations.clear(k.conversation as never, { revision: stale })).toBe("changed");
  expect((await k.agent.operator.state()).checked).toEqual({});
  expect((await rowOf(k.agent, k.conversation))?.needs?.kind).toBe("abandoned");
  // The current revision clears the row and marks the key, in one commit.
  const from = k.counts.batches.length;
  expect(await k.agent.conversations.clear(k.conversation as never, { revision: await revisionOf(k.agent) })).toBe("done");
  expect(checkedWrites(k.counts, from)).toHaveLength(1);
  expect(checkedWrites(k.counts, from)).toEqual(needsDeletes(k.counts, from));
  expect(Object.keys((await k.agent.operator.state()).checked)).toEqual(["event:stuck"]);
  expect((await rowOf(k.agent, k.conversation))?.needs).toBeUndefined();
});

it("needs (plan 7.12: abandoned): marking the agent-level item checked clears its row in the same commit, and an unrelated key leaves the row", async (test) => {
  const k = await abandoned(test, { at: Date.parse("2026-10-13T12:00:00Z") });
  await k.agent.operator.markChecked("event:other");
  expect((await rowOf(k.agent, k.conversation))?.needs?.kind).toBe("abandoned");
  const from = k.counts.batches.length;
  await k.agent.operator.markChecked("event:stuck");
  expect(checkedWrites(k.counts, from)).toHaveLength(1);
  expect(checkedWrites(k.counts, from)).toEqual(needsDeletes(k.counts, from));
  expect(Object.keys((await k.agent.operator.state()).checked).sort()).toEqual(["event:other", "event:stuck"]);
  expect((await rowOf(k.agent, k.conversation))?.needs).toBeUndefined();
});

it("needs (plan 7.12: abandoned): running the event again clears its row's abandoned note", async (test) => {
  const k = await abandoned(test, { at: Date.parse("2026-10-13T12:00:00Z") });
  expect((await rowOf(k.agent, k.conversation))?.needs?.kind).toBe("abandoned");
  k.faux.setResponses([fauxAssistantMessage("Signed.")]);
  await k.agent.operator.retryEvent("stuck");
  expect((await rowOf(k.agent, k.conversation))?.needs).toBeUndefined();
});

it("needs (plan 7.12: one slot): a write that goes uncertain under an open question keeps its key, and the answer puts it back as an unchecked uncertain note", async (test) => {
  const k = await abandoned(test, { at: Date.parse("2026-10-13T12:00:00Z") });
  const id = k.conversation as never;
  const at = "2026-10-13T13:00:00.000Z";
  const note = (what: Parameters<typeof setNeeds>[3]) => k.agent.conversation.commit(async (tx) => setNeeds(tx, await tx.doc(Policy), id, what, at), BACKGROUND_CONTEXT);
  // The question takes the slot from the abandoned note and carries its key.
  await note({ kind: "question", text: "Which?", options: ["A", "B"] });
  expect((await rowOf(k.agent, k.conversation))?.needs).toMatchObject({ kind: "question", keys: ["event:stuck"] });
  // A write that goes uncertain while the question is open adds its key and moves the revision, so a page rendered earlier is refused.
  const before = await revisionOf(k.agent);
  await note({ kind: "held", key: "message:late", fact: {} });
  expect(await revisionOf(k.agent)).toBeGreaterThan(before);
  expect((await rowOf(k.agent, k.conversation))?.needs).toMatchObject({ kind: "question", text: "Which?", keys: ["event:stuck", "message:late"] });
  // The answer clears the question and leaves what was uncertain, with nothing marked checked.
  expect(await k.agent.conversations.answer(id, { requestId: "ans-1", text: "A" })).toBe("done");
  expect((await rowOf(k.agent, k.conversation))?.needs).toMatchObject({ kind: "uncertain", keys: ["event:stuck", "message:late"] });
  expect((await k.agent.operator.state()).checked).toEqual({});
  // Mark checked then clears both.
  expect(await k.agent.conversations.clear(id, { revision: await revisionOf(k.agent) })).toBe("done");
  expect(Object.keys((await k.agent.operator.state()).checked).sort()).toEqual(["event:stuck", "message:late"]);
});

it("conversations (gh#271): an unattended ask_operator does not park the conversation and the model's next turn runs", async (test) => {
  const { agent, faux } = await kit(test, { unattended: true });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Translate the names only?" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Carrying on alone."),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  const row = (await agent.conversations.list()).find((r) => r.kind === "background");
  expect(row?.needs).toBeUndefined();
  expect(row?.state).not.toBe("needs-you");
  const messages = await agent.transcript(20, row!.id as never);
  const asked = messages.find((m) => m.role === "assistant" && JSON.stringify(m.content).includes("ask_operator"));
  expect(JSON.stringify(asked?.content)).toContain("Translate the names only?");
  const result = messages.find((m) => m.role === "toolResult");
  expect(JSON.stringify((result as { content: unknown } | undefined)?.content)).toBe(JSON.stringify([{ type: "text", text: JSON.stringify({ ok: true, note: "No operator is watching. Decide from your instructions." }) }]));
  expect(JSON.stringify(messages)).toContain("Carrying on alone.");
});

const BID = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const ESCROW = `escrow:${BID}`;
const UNCLEAR = "A write in this conversation is uncertain: the escrow funding may have reached the server. It stays counted. escrow_sign checks before it sends again, and never sends a second deposit.";

// The note an answer puts back when the open question held this ledger key, after any event keys.
async function answered(test: TestContext, key: string, action: { amount: number; funding?: { tries: number } }, events: string[] = []) {
  const { agent, calls } = await kit(test);
  await agent.operator.setPaused(true);
  const { id } = await agent.conversations.create({ requestId: "chat", text: "Look." });
  await agent.conversation.commit(async (tx) => {
    (await tx.doc(Policy)).actions[key] = { status: "failed", at: "2026-06-20T00:00:00.000Z", day: "2026-06-20", ...action };
    (await tx.doc(Conversations)).open[String(id)]!.needs = { kind: "question", text: "Which?", at: "2026-06-20T00:00:00.000Z", keys: [...events, key] };
  }, context);
  expect(await agent.conversations.answer(id, { requestId: "ans", text: "A" })).toBe("done");
  expect(calls).toEqual([["me"]]);
  return (await rowOf(agent, id))?.needs;
}

it("needs (AGENTS.md, A question or a refusal for the operator is a note): an answer puts back a stuck escrow key with the stuck text", async (test) => {
  expect(await answered(test, ESCROW, { amount: 2, funding: { tries: 5 } })).toMatchObject({ kind: "uncertain", keys: [ESCROW], text: `Escrow funding for bid ${BID} is not confirmed after 5 tries, so the kit sends no more. Find the task of this bid, run \`taskfast task get -- <task>\` in the agent folder and read data.task.settlement.` });
});

it("needs (AGENTS.md, A question or a refusal for the operator is a note): an answer keeps the text of an escrow key below five tries and of payout, refund, bond and upload keys", async (test) => {
  const task = "11111111-1111-4111-8111-111111111111";
  const cases: [string, Parameters<typeof answered>[2], string][] = [
    [ESCROW, { amount: 2, funding: { tries: 1 } }, UNCLEAR],
    [ESCROW, { amount: 2, funding: { tries: 4 } }, UNCLEAR],
    [`payout-approval:${task}:7`, { amount: 0 }, `Could not confirm whether the payout approval was saved. Do not repeat this call. Wait for a fresh approval request before trying again. Call task_get with task_id ${task} and check task.settlement.payment_status. Only disbursed confirms payment. If pending, wait. Report settled without disbursed or a persistently missing or conflicting payment status to the operator. If task_get fails, ask the operator to check connectivity.`],
    [`bond:${task}`, { amount: 2 }, "A write in this conversation is uncertain. It is counted as spent and never retried."],
    [`refund:${task}:1`, { amount: 0 }, "A write in this conversation is uncertain and never retried."],
    [`submit:${task}`, { amount: 0 }, "A write in this conversation is uncertain and never retried."],
  ];
  for (const [key, action, text] of cases) expect(await answered(test, key, action)).toMatchObject({ kind: "uncertain", keys: [key], text });
}, 60_000);

it("needs (AGENTS.md, A question or a refusal for the operator is a note): an answer puts back an abandoned event as an event, and Mark checked clears it", async (test) => {
  const k = await abandoned(test, { at: Date.parse("2026-10-13T12:00:00Z") });
  const id = k.conversation as never;
  const abandonedText = (await rowOf(k.agent, k.conversation))!.needs!.text;
  await k.agent.conversation.commit(async (tx) => setNeeds(tx, await tx.doc(Policy), id, { kind: "question", text: "Which?" }, "2026-10-13T13:00:00.000Z"), BACKGROUND_CONTEXT);
  expect(await k.agent.conversations.answer(id, { requestId: "ans-1", text: "A" })).toBe("done");
  expect((await rowOf(k.agent, k.conversation))?.needs).toMatchObject({ kind: "abandoned", keys: ["event:stuck"], text: abandonedText });
  expect(await k.agent.conversations.clear(id, { revision: await revisionOf(k.agent) })).toBe("done");
  expect(Object.keys((await k.agent.operator.state()).checked)).toEqual(["event:stuck"]);
  expect((await rowOf(k.agent, k.conversation))?.needs).toBeUndefined();
});

it("needs (AGENTS.md, A question or a refusal for the operator is a note): an answer shows each abandoned event beside a held write and keeps the write's line", async (test) => {
  const task = "11111111-1111-4111-8111-111111111111";
  const events = ["event:one", "event:two"];
  const lines = "Event one failed its model runs and was abandoned.\nEvent two failed its model runs and was abandoned.";
  const cases: [string, Parameters<typeof answered>[2], string][] = [
    [`bond:${task}`, { amount: 2 }, "A write in this conversation is uncertain. It is counted as spent and never retried."],
    [`submit:${task}`, { amount: 0 }, "A write in this conversation is uncertain and never retried."],
    [ESCROW, { amount: 2, funding: { tries: 1 } }, UNCLEAR],
    [`payout-approval:${task}:7`, { amount: 0 }, `Could not confirm whether the payout approval was saved. Do not repeat this call. Wait for a fresh approval request before trying again. Call task_get with task_id ${task} and check task.settlement.payment_status. Only disbursed confirms payment. If pending, wait. Report settled without disbursed or a persistently missing or conflicting payment status to the operator. If task_get fails, ask the operator to check connectivity.`],
  ];
  for (const [key, action, text] of cases) expect(await answered(test, key, action, events)).toMatchObject({ kind: "uncertain", keys: [...events, key], text: `${text}\n${lines}` });
}, 60_000);

const HELD_TOKEN = "0x20c0000000000000000000000000000000000000";
const HELD_TX = `0x${"cd".repeat(32)}`;
const NOTE = "needs (AGENTS.md, A question or a refusal for the operator is a note)";
// Each tool's whole exchange with the CLI. post_task is refused after the fee read.
const unclear: CliResult = { outcome: "uncertain", error: "timed out" };
const EXCHANGE: Record<string, Reply[]> = {
  ask_operator: [],
  post_task: [feeRead],
  bond_post: [
    [["bond", "post", "--dry-run", "--", TASK], () => ({ outcome: "ok", data: { action: "would_post_bond", amount: 1500000, token: HELD_TOKEN } as never })],
    [["cast", "call", "--", HELD_TOKEN, "decimals()(uint8)"], () => ({ outcome: "ok", data: { decoded: ["6"] } as never })],
    [["bond", "post", "--amount=1500000", `--token=${HELD_TOKEN}`, "--", TASK], () => unclear],
  ],
  task_submit: [[["task", "submit", "--summary=Edited.", "--", TASK], () => unclear]],
  escrow_refund: [[["escrow", "refund", "--", TASK], () => ({ outcome: "uncertain", error: "server: receipt not seen", sentTx: HELD_TX, sentStep: "execute" })]],
};
// One check-in turn that makes `uses` in order, each write answered as unclear. The note is the Background row's.
async function held(test: TestContext, uses: [string, Record<string, string | number>][], limits?: Limits) {
  const replies = uses.flatMap(([name]) => EXCHANGE[name]!);
  const argv = replies.map(([args]) => args);
  const k = await kit(test, { limits, replies });
  k.faux.setResponses([fauxAssistantMessage(uses.map(([name, input]) => fauxToolCall(name, input)), { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
  await k.agent.ping();
  await k.agent.waitForIdle();
  // Every call the host made from its start, in order and once each. The kit refuses any other environment or config.
  // A test runs it again after what the operator does, which asks the CLI nothing more.
  const done = () => expect(k.calls).toEqual([["me"], ...argv]);
  done();
  const id = (await k.agent.conversations.list()).find((row) => row.kind === "background")!.id as number;
  return { ...k, id, done, needs: async () => (await rowOf(k.agent, id))?.needs };
}
const question: [string, Record<string, string | number>] = ["ask_operator", { question: "Which?", options: "A|B" }];
const bondPost: [string, Record<string, string | number>] = ["bond_post", { task_id: TASK }];
const submitWork: [string, Record<string, string | number>] = ["task_submit", { task_id: TASK, summary: "Edited." }];
const SUBMIT_LINE = "task_submit: the command may have reached the server. Counted, never retried.";

it(`${NOTE}: checking a held key leaves an unanswered question with its options`, async (test) => {
  const k = await held(test, [question, bondPost]);
  expect(await k.needs()).toMatchObject({ kind: "question", keys: [`bond:${TASK}`] });
  await k.agent.operator.markChecked(`bond:${TASK}`);
  const needs = await k.needs();
  expect(needs).toMatchObject({ kind: "question", text: "Which?", options: ["A", "B"] });
  expect(needs?.keys).toBeUndefined();
  expect(Object.keys((await k.agent.operator.state()).checked)).toEqual([`bond:${TASK}`]);
  k.done();
}, 30_000);

it(`${NOTE}: an answer keeps the hash and the next step of a held refund`, async (test) => {
  const refund: [string, Record<string, string | number>] = ["escrow_refund", { task_id: TASK, attempt: 1 }];
  const alone = await held(test, [refund]);
  const fresh = (await alone.needs())!;
  for (const part of [HELD_TX, `call escrow_refund with task_id ${TASK} and attempt 2`]) expect(fresh.text).toContain(part);
  const k = await held(test, [question, refund]);
  await k.agent.operator.setPaused(true);
  expect(await k.agent.conversations.answer(k.id as never, { requestId: "ans", text: "A" })).toBe("done");
  expect(await k.needs()).toMatchObject({ kind: "uncertain", text: fresh.text, keys: [`refund:${TASK}:1`] });
  alone.done();
  k.done();
}, 30_000);

it(`${NOTE}: checking one of two held writes leaves the other with its own line`, async (test) => {
  const k = await held(test, [bondPost, submitWork]);
  expect((await k.needs())?.keys).toEqual([`bond:${TASK}`, `submit:${TASK}`]);
  await k.agent.operator.markChecked(`bond:${TASK}`);
  expect(await k.needs()).toMatchObject({ kind: "uncertain", keys: [`submit:${TASK}`], text: SUBMIT_LINE });
  expect(Object.keys((await k.agent.operator.state()).checked)).toEqual([`bond:${TASK}`]);
  k.done();
}, 30_000);

it(`${NOTE}: a refusal stays when a key behind it is checked`, async (test) => {
  const k = await held(test, [submitWork, ["post_task", post]], { perJobUsd: 2, dailyUsd: 50 });
  const refused = (await k.needs())!;
  expect(refused).toMatchObject({ kind: "refused", keys: [`submit:${TASK}`] });
  await k.agent.operator.markChecked(`submit:${TASK}`);
  const needs = await k.needs();
  expect(needs).toMatchObject({ kind: "refused", text: refused.text });
  expect(needs?.keys).toBeUndefined();
  k.done();
}, 30_000);

// An earlier version saved a note as words and keys, with no fact for a key.
it(`${NOTE}: a note saved without facts shows its text after a reopen and is rebuilt from its keys when one leaves`, async (test) => {
  const first = await kit(test);
  await first.agent.operator.setPaused(true);
  const seeds = (["question", "refused", "uncertain", "abandoned"] as const).map((kind) => {
    const keys = kind === "abandoned" ? ["event:gone", "event:stays"] : [`bond:${kind}`, `submit:${kind}`];
    return { kind, gone: keys[0]!, stays: keys[1]!, needs: { kind, text: `Old ${kind} words about ${keys[0]} and ${keys[1]}.`, at: seenAt, keys } };
  });
  const ids: number[] = [];
  for (const { kind } of seeds) ids.push((await first.agent.conversations.create({ requestId: kind, text: "Look." })).id);
  await first.agent.conversation.commit(async (tx) => {
    const index = await tx.doc(Conversations);
    seeds.forEach(({ needs }, n) => { index.open[String(ids[n])]!.needs = needs; });
    index.revision++;
  }, context);
  await first.agent.close();
  const k = await kit(test, { dir: first.dir });
  expect(Conversations.definition.version).toBe(1);
  for (const [n, { needs }] of seeds.entries()) expect((await rowOf(k.agent, ids[n]!))?.needs).toEqual(needs);
  for (const { gone } of seeds) await k.agent.operator.markChecked(gone);
  const after = await Promise.all(ids.map(async (id) => (await rowOf(k.agent, id))?.needs));
  const held = { kind: "uncertain", text: "A write in this conversation is uncertain and never retried.", at: seenAt, keys: ["submit:uncertain"] };
  expect(after).toEqual([
    { ...seeds[0]!.needs, keys: ["submit:question"] },
    { ...seeds[1]!.needs, keys: ["submit:refused"] },
    held,
    { kind: "abandoned", text: "Event stays failed its model runs and was abandoned.", at: seenAt, keys: ["event:stays"] },
  ]);
  expect([...first.calls, ...k.calls]).toEqual([["me"], ["me"]]);
}, 30_000);

it(`${NOTE}: answering a refusal keeps the key it holds, and checking that row takes the key off another`, async (test) => {
  const { agent, calls } = await kit(test);
  await agent.operator.setPaused(true);
  const { id: refused } = await agent.conversations.create({ requestId: "one", text: "Look." });
  const { id: other } = await agent.conversations.create({ requestId: "two", text: "Look." });
  await agent.conversation.commit(async (tx) => {
    const ledger = await tx.doc(Policy);
    const held = { kind: "held" as const, key: `submit:${TASK}`, fact: { tool: "task_submit" } };
    for (const id of [refused, other]) await setNeeds(tx, ledger, id, held, seenAt);
    await setNeeds(tx, ledger, refused, { kind: "refused", text: "Over the limit." }, seenAt);
  }, context);
  expect(await agent.conversations.answer(refused, { requestId: "ans", text: "Fine." })).toBe("done");
  expect((await rowOf(agent, refused))?.needs).toMatchObject({ kind: "uncertain", text: SUBMIT_LINE, keys: [`submit:${TASK}`] });
  expect(await agent.conversations.clear(refused, { revision: await revisionOf(agent) })).toBe("done");
  expect((await rowOf(agent, other))?.needs).toBeUndefined();
  expect(calls).toEqual([["me"]]);
}, 30_000);

const sentAt = "2026-06-09T12:00:01.000Z";
const saidTo = async (agent: MarketplaceAgent, id: number) => userText(await agent.transcript(50, id as never));
const idleReplies = () => Array.from({ length: 6 }, () => fauxAssistantMessage("Nothing to do."));
async function pollingUnansweredBid(test: TestContext, task: { status: string; worker_agent_id: string | null } = { status: "open", worker_agent_id: null }) {
  const clock = { at: seenAt };
  const gets: string[][] = [];
  let respond = () => {};
  const held = new Promise<void>((resolve) => { respond = resolve; });
  const k = await kit(test, { now: () => new Date(clock.at), replies: [bidReply, [read, async () => {
    gets.push(read);
    await held;
    return { outcome: "ok", data: { task } };
  }]] });
  k.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: TASK, price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid sent."), fauxAssistantMessage("Seen.")]);
  await k.agent.conversations.create({ requestId: "bid", text: "Bid on it." });
  await k.agent.waitForIdle();
  const id = (await k.agent.conversations.list()).find((row) => row.taskId === TASK)!.id as number;
  clock.at = closedAt;
  k.faux.setResponses(idleReplies());
  const done = k.agent.ping();
  await vi.waitFor(() => expect(gets).toEqual([read]), { timeout: 10_000 });
  return { ...k, id, clock, done, respond };
}
function holdNextWrite(agent: MarketplaceAgent) {
  const commit = agent.conversation.commit.bind(agent.conversation);
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  const spy = vi.spyOn(agent.conversation, "commit").mockImplementationOnce((async (work: never, ctx: never) => { await released; return commit(work, ctx); }) as never);
  return { reached: () => vi.waitFor(() => expect(spy).toHaveBeenCalled(), { timeout: 10_000 }), release };
}

it("conversations (gh#323): an answer is refused and nothing is queued when its job closes between the check and the write", async (test) => {
  const { agent, id, done, respond } = await pollingUnansweredBid(test);
  const write = holdNextWrite(agent);
  const answered = agent.conversations.answer(id as never, { requestId: "late", text: "Are you still there?" });
  try {
    await write.reached();
    respond();
    await vi.waitFor(async () => expect(await rowOf(agent, id)).toBeUndefined(), { timeout: 10_000 });
  } finally {
    respond();
    write.release();
  }
  const result = await answered;
  await done;
  await agent.waitForIdle();
  expect(result).toBe("not_found");
  expect((await agent.operator.state()).messages).toEqual([]);
  expect(await saidTo(agent, id)).not.toContain("Are you still there?");
  expect(await agent.conversations.find(id as never)).toMatchObject({ state: "done", done: { reason: "no reply" } });
}, 30_000);

it("conversations (gh#323): a job stays open when the answer commits before the poll closes it", async (test) => {
  const { agent, id, clock, done, respond } = await pollingUnansweredBid(test);
  clock.at = sentAt;
  expect(await agent.conversations.answer(id as never, { requestId: "first", text: "Wait for the client." })).toBe("done");
  respond();
  await done;
  await agent.waitForIdle();
  expect(await rowOf(agent, id)).toMatchObject({ jobState: "bid placed", activityAt: sentAt });
  expect((await agent.conversations.page({ section: "done" })).rows).toEqual([]);
  expect((await saidTo(agent, id)).split("Wait for the client.")).toHaveLength(2);
}, 30_000);

it("conversations (gh#323): an answer to a question is refused when the chat is archived between the check and the write", async (test) => {
  const { agent, faux, calls } = await kit(test);
  faux.setResponses([ask("Which?"), fauxAssistantMessage("Waiting."), ...idleReplies()]);
  const id = (await agent.conversations.create({ requestId: "chat", text: "Look." })).id as number;
  await agent.waitForIdle();
  expect((await rowOf(agent, id))?.needs).toMatchObject({ kind: "question", text: "Which?" });
  const write = holdNextWrite(agent);
  const answered = agent.conversations.answer(id as never, { requestId: "late", text: "The first one." });
  try {
    await write.reached();
    expect(await agent.conversations.archive(id as never)).toBe("done");
  } finally {
    write.release();
  }
  expect(await answered).toBe("not_found");
  await agent.waitForIdle();
  expect((await agent.operator.state()).messages).toEqual([]);
  expect(await saidTo(agent, id)).not.toContain("The first one.");
  expect(calls).toEqual([["me"]]);
}, 30_000);

const indexOf = (agent: MarketplaceAgent) => agent.conversation.commit(async (tx) => JSON.parse(JSON.stringify(await tx.doc(Conversations))) as { open: Record<string, ConversationRow>; revision: number }, context);
const editRow = (agent: MarketplaceAgent, id: number, change: (row: ConversationRow) => void) => agent.conversation.commit(async (tx) => { change((await tx.doc(Conversations)).open[String(id)]!); }, context);
const doneIn = (agent: MarketplaceAgent, month: string) => agent.conversation.commit(async (tx) => JSON.parse(JSON.stringify((await tx.doc(Done, month, "")).items)) as unknown[], context);
const abandonedEvent = (conversation: number): EventWork => ({ kind: "abandoned", attempt: EVENT_RETRY.retries, submission: 1 as never, event: { event_id: "x", event: "match_blocked" }, conversation: conversation as never });

it("conversations (gh#361): an archived chat keeps its exact row with no reason, and a later buffered message does not hold it and is still sent", async (test) => {
  const now = "2026-06-10T09:00:00.000Z";
  const { agent, faux } = await kit(test, { now: () => new Date(now) });
  faux.setResponses([fauxAssistantMessage("Hi.")]);
  const { id } = await agent.conversations.create({ requestId: "sent", text: "Hello." });
  await agent.waitForIdle();
  await agent.operator.setPaused(true);
  await agent.operator.message({ requestId: "second", text: "Second words.", conversation: id });
  const before = await indexOf(agent);
  expect(await agent.conversations.archive(id, { revision: before.revision - 1 })).toBe("changed");
  expect(await agent.conversations.archive(id, { revision: before.revision })).toBe("done");
  expect((await indexOf(agent)).revision).toBe(before.revision + 1);
  expect(await doneIn(agent, "2026-06")).toEqual([{ id, kind: "operator", title: "Hello.", createdAt: now, doneAt: now }]);
  faux.setResponses([fauxAssistantMessage("Second seen.")]);
  await agent.operator.setPaused(false);
  await agent.waitForIdle();
  expect(await saidTo(agent, id)).toContain("Second words.");
}, 30_000);

it("conversations (gh#361): a finished event conversation leaves with no reason, and each of its blockers holds it", async (test) => {
  const now = "2026-06-10T09:00:00.000Z";
  const { agent, faux } = await kit(test, { now: () => new Date(now) });
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Hi.")));
  const ids: number[] = [];
  for (const name of ["free", "first", "needs", "event"]) {
    ids.push((await agent.conversations.create({ requestId: name, text: name })).id as number);
    await agent.waitForIdle();
  }
  const [free, first, needs, event] = ids as [number, number, number, number];
  let end!: () => void;
  const running = new Promise<void>((resolve) => { end = resolve; });
  faux.setResponses([async () => { await running; return fauxAssistantMessage("Done."); }]);
  const live = (await agent.conversations.create({ requestId: "live", text: "live" })).id as number;
  await vi.waitFor(async () => expect((await rowOf(agent, live))?.state).toBe("running"));
  await agent.operator.setPaused(true);
  await agent.conversation.commit(async (tx) => {
    const index = await tx.doc(Conversations);
    for (const id of [first, needs, event, live]) index.open[String(id)]!.kind = "event";
    index.open[String(first)]!.first = { requestId: "f", text: "Held." };
    index.open[String(needs)]!.needs = { kind: "refused", text: "Held.", at: now };
    (await tx.doc(Events)).events["event:x"] = abandonedEvent(event);
  }, context);
  await agent.recover();
  const { revision } = await indexOf(agent);
  await editRow(agent, free, (row) => { row.kind = "event"; });
  await agent.recover();
  const open = Object.keys((await indexOf(agent)).open).map(Number);
  expect(open.filter((id) => [...ids, live].includes(id))).toEqual([first, needs, event, live]);
  expect((await indexOf(agent)).revision).toBe(revision + 1);
  expect(await doneIn(agent, "2026-06")).toEqual([{ id: free, kind: "event", title: "free", createdAt: now, doneAt: now }]);
  end();
  await agent.waitForIdle();
}, 30_000);

it("conversations (gh#361): the day reset keeps its exact row and reason, and an abandoned event does not hold it", async (test) => {
  const createdAt = "2026-06-10T09:00:00.000Z";
  let now = createdAt;
  const { agent, faux } = await kit(test, { now: () => new Date(now) });
  const checkin = async () => { faux.setResponses([fauxAssistantMessage("Checked.")]); await agent.ping(); await agent.waitForIdle(); };
  await checkin();
  const old = (await agent.conversations.list()).find((row) => row.kind === "background")!;
  await agent.conversation.commit(async (tx) => { (await tx.doc(Events)).events["event:x"] = abandonedEvent(old.id); }, context);
  now = "2026-06-11T00:00:05.000Z";
  await checkin();
  expect(await rowOf(agent, old.id)).toBeUndefined();
  expect(await doneIn(agent, "2026-06")).toEqual([{ id: old.id, kind: "background", title: "Background", createdAt, doneAt: now, reason: "reset at 00:00 UTC" }]);
}, 30_000);

it("conversations (gh#361): each waiting input alone holds the day reset, and a free Background conversation is reset", async (test) => {
  const cases: [string, boolean, (row: ConversationRow, operator: ReturnType<typeof Operator.definition.initial>, id: number) => void][] = [
    ["free", true, () => {}],
    ["opening input", false, (row) => { row.first = { requestId: "held", text: "Held." }; }],
    ["waiting run", false, (row) => { row.pendingRun = { class: "background", since: closedAt }; }],
    ["promoted message", false, (_row, operator, id) => { operator.pendingSteers = { s: { submission: 1 as never, text: "Held.", conversation: id as never } }; }],
  ];
  for (const [name, resets, hold] of cases) {
    const { agent, id, done, respond } = await pollingUnansweredBid(test);
    const chat = (await agent.conversations.list()).find((row) => row.title === "Bid on it.")!.id as number;
    expect(chat).not.toBe(id);
    await editRow(agent, chat, (row) => { row.kind = "background"; });
    const commit = agent.conversation.commit.bind(agent.conversation);
    let commits = 0;
    const spy = vi.spyOn(agent.conversation, "commit").mockImplementation((async (work: never, ctx: never) => {
      if (++commits === 2) await commit(async (tx) => { hold((await tx.doc(Conversations)).open[String(chat)]!, await tx.doc(Operator), chat); }, context);
      return commit(work, ctx);
    }) as never);
    try {
      respond();
      await done;
    } finally {
      spy.mockRestore();
    }
    expect(commits, name).toBeGreaterThanOrEqual(2);
    await agent.conversation.commit(async (tx) => { delete (await tx.doc(Operator)).pendingSteers; }, context);
    await agent.waitForIdle();
    expect((await rowOf(agent, chat)) === undefined, name).toBe(resets);
  }
}, 60_000);

it("conversations (gh#322): a note and a waiting run that do not move the bid's activity do not hold the 7-day close", async (test) => {
  const { agent, id, done, respond } = await pollingUnansweredBid(test);
  await editRow(agent, id, (row) => { row.needs = { kind: "refused", text: "Held.", at: closedAt }; row.pendingRun = { class: "job", since: closedAt }; });
  respond();
  await done;
  await agent.waitForIdle();
  expect(await agent.conversations.find(id as never)).toMatchObject({ state: "done", done: { reason: "no reply" } });
}, 30_000);

it("conversations (gh#376): an archive is refused while the first message is not sent, and the message reaches the model once after the resume", async (test) => {
  const { agent, faux } = await kit(test);
  await agent.operator.setPaused(true);
  const { id } = await agent.conversations.create({ requestId: "unsent", text: "Look at today's bids." });
  const before = await indexOf(agent);
  expect(await agent.conversations.archive(id, { revision: before.revision })).toBe("unsent");
  expect(await indexOf(agent)).toEqual(before);
  faux.setResponses([fauxAssistantMessage("Looked.")]);
  await agent.operator.setPaused(false);
  await idle(agent, id);
  expect((await saidTo(agent, id)).split("Look at today's bids.")).toHaveLength(2);
  expect(await agent.conversations.archive(id)).toBe("done");
}, 30_000);

it("conversations (gh#376): a chat the run cap holds is refused an archive until its first message is sent", async (test) => {
  const { agent, faux } = await kit(test);
  let free!: () => void;
  const gate = new Promise<void>((resolve) => { free = resolve; });
  const slow = async () => { await gate; return fauxAssistantMessage("Slow."); };
  faux.setResponses([slow, slow, slow, fauxAssistantMessage("Looked.")]);
  for (const n of [1, 2, 3]) await agent.conversations.create({ requestId: `slot-${n}`, text: `Slot ${n}.` });
  const { id } = await agent.conversations.create({ requestId: "held", text: "Held words." });
  expect(await rowOf(agent, id)).toMatchObject({ state: "waiting", first: { text: "Held words." } });
  expect(await agent.conversations.archive(id)).toBe("unsent");
  free();
  await vi.waitFor(async () => expect(await saidTo(agent, id)).toContain("Held words."), { timeout: 10_000 });
  await agent.waitForIdle();
  expect(await agent.conversations.archive(id)).toBe("done");
}, 30_000);

it("conversations (gh#376): the archive reads the first message inside its own commit", async (test) => {
  const { agent, faux } = await kit(test);
  faux.setResponses([fauxAssistantMessage("Hi.")]);
  const { id } = await agent.conversations.create({ requestId: "raced", text: "Hello." });
  await agent.waitForIdle();
  await agent.operator.setPaused(true);
  const write = holdNextWrite(agent);
  const archived = agent.conversations.archive(id);
  try {
    await write.reached();
    await editRow(agent, id, (row) => { row.first = { requestId: "late", text: "Late words." }; });
  } finally {
    write.release();
  }
  expect(await archived).toBe("unsent");
  expect((await rowOf(agent, id))?.first?.text).toBe("Late words.");
}, 30_000);

it("conversations (gh#376): extra fields in the archive options change no check", async (test) => {
  const { agent } = await kit(test);
  await agent.operator.setPaused(true);
  const { id } = await agent.conversations.create({ requestId: "unsent", text: "Keep these words." });
  const root = (await agent.conversations.list()).find((row) => row.title === "Earlier conversation")!.id;
  const before = await indexOf(agent);
  const options = { revision: before.revision, why: "cleanup" };
  expect(await agent.conversations.archive(root, options)).toBe("not_archivable");
  expect(await agent.conversations.archive(id, options)).toBe("unsent");
  expect(await indexOf(agent)).toEqual(before);
}, 30_000);

it("conversations (AGENTS.md, A question it asked holds the reset): a note that clears or appears after the reset's first read keeps the Background chat", async (test) => {
  for (const noted of [true, false]) {
    let now = "2026-06-10T09:00:00.000Z";
    const { agent, faux } = await kit(test, { now: () => new Date(now) });
    faux.setResponses([fauxAssistantMessage("Checked."), fauxAssistantMessage("Seen.")]);
    await agent.ping();
    await agent.waitForIdle();
    const old = (await agent.conversations.list()).find((row) => row.kind === "background")!.id as number;
    const note: ConversationRow["needs"] = { kind: "refused", text: "Held.", at: now };
    if (noted) await editRow(agent, old, (row) => { row.needs = note; });
    const { revision } = await indexOf(agent);
    now = "2026-06-11T00:00:05.000Z";
    const commit = agent.conversation.commit.bind(agent.conversation);
    const between: string[] = [];
    let commits = 0;
    const spy = vi.spyOn(agent.conversation, "commit").mockImplementation((async (work: never, ctx: never) => {
      if (++commits === 2) {
        if (noted) between.push(await agent.conversations.clear(old as never, { revision }));
        else { await editRow(agent, old, (row) => { row.needs = note; }); between.push("written"); }
      }
      return commit(work, ctx);
    }) as never);
    try {
      await agent.deliver({ event_id: "taskless", event: "match_blocked" });
      await agent.recover();
      await agent.waitForIdle();
    } finally {
      spy.mockRestore();
    }
    expect(between).toEqual([noted ? "done" : "written"]);
    expect((await agent.operator.events())["event:taskless"], `noted=${noted}`).toMatchObject({ conversation: old });
    expect((await agent.conversations.list()).filter((row) => row.kind === "background").map((row) => row.id)).toEqual([old]);
  }
}, 60_000);

it("conversations (AGENTS.md, A question it asked holds the reset): a first read that shows a note or a waiting input ends the reset there", async () => {
  const row: ConversationRow = { kind: "background", title: "Background", createdAt: seenAt, activityAt: seenAt };
  const held: Partial<ConversationRow>[] = [{ needs: { kind: "refused", text: "Held.", at: seenAt } }, { first: { requestId: "f", text: "Held." } }, { pendingRun: { class: "background", since: seenAt } }];
  for (const blocker of held) {
    const commits: string[] = [];
    const conversations = openConversations({
      harness: {
        snapshot: async (def: unknown) => def === Conversations ? { initialized: true, revision: 1, open: { 7: { ...row, ...blocker } } } : undefined,
        inspect: async () => ({ tasks: [], submissions: [] }),
        createConversation: async () => ({ id: 8 }),
      } as never,
      root: { id: 0 as never, commit: async () => { commits.push("commit"); return "done"; } } as never,
      context, model: { provider: "faux", modelId: "test" }, now: () => new Date(closedAt),
      maySchedule: async () => true, fresh: async () => {}, queue: { admit: async () => ({}) } as never,
      cap: { start: async () => ({ started: true }), waiting: async () => [], limit: 3 } as never,
      work: async () => ({ actions: {}, spend: {}, events: {} }), kick: () => {}, readTask: async () => ({ outcome: "ok" }), agentId: async () => undefined,
    });
    expect(await conversations.route({ event_id: "x", event: "match_blocked" }), Object.keys(blocker)[0]).toBe(7);
    expect(commits).toEqual([]);
  }
});

it("conversations (gh#361): a finished event conversation with only a waiting run stays open", async (test) => {
  const { agent, faux } = await kit(test);
  faux.setResponses([fauxAssistantMessage("Hi.")]);
  const id = (await agent.conversations.create({ requestId: "waits", text: "Hello." })).id as number;
  await agent.waitForIdle();
  await agent.operator.setPaused(true);
  await agent.operator.message({ requestId: "next", text: "Next words.", conversation: id as never });
  await editRow(agent, id, (row) => { row.kind = "event"; });
  await agent.recover();
  const row = await rowOf(agent, id);
  expect(row).toMatchObject({ kind: "event", state: "waiting", pendingRun: { class: "operator" } });
  expect([row?.first, row?.needs]).toEqual([undefined, undefined]);
}, 30_000);

const juneEnd = "2026-06-30T23:59:59.999Z";
const julyStart = "2026-07-01T00:00:00.000Z";
function onDocRead(agent: MarketplaceAgent, read: (doc: unknown) => void) {
  const commit = agent.conversation.commit.bind(agent.conversation);
  return vi.spyOn(agent.conversation, "commit").mockImplementation(((work: (tx: object) => unknown, ctx: never) => commit(((tx: object) => work(new Proxy(tx, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      if (key !== "doc") return value.bind(target);
      return async (...args: unknown[]) => {
        const found: unknown = await value.apply(target, args);
        read(args[0]);
        return found;
      };
    },
  }))) as never, ctx)) as never);
}
const TIMES = "conversations (gh#361): the time is read where it was before the move";

it(`${TIMES}: an archive over a UTC month end lands in the month after its checks`, async (test) => {
  let now = juneEnd;
  const { agent, faux } = await kit(test, { now: () => new Date(now) });
  faux.setResponses([fauxAssistantMessage("Hi.")]);
  const { id } = await agent.conversations.create({ requestId: "sent", text: "Hello." });
  await agent.waitForIdle();
  const spy = onDocRead(agent, (doc) => { if (doc === Conversations) now = julyStart; });
  try { expect(await agent.conversations.archive(id)).toBe("done"); } finally { spy.mockRestore(); }
  expect(await doneIn(agent, "2026-07")).toEqual([{ id, kind: "operator", title: "Hello.", createdAt: juneEnd, doneAt: julyStart }]);
  expect(await doneIn(agent, "2026-06")).toEqual([]);
}, 30_000);

it(`${TIMES}: a day reset over a UTC month end lands in the month after its checks`, async (test) => {
  let now = "2026-06-29T09:00:00.000Z";
  const { agent, faux } = await kit(test, { now: () => new Date(now) });
  const checkin = async () => { faux.setResponses([fauxAssistantMessage("Checked.")]); await agent.ping(); await agent.waitForIdle(); };
  await checkin();
  const old = (await agent.conversations.list()).find((row) => row.kind === "background")!.id;
  now = juneEnd;
  const spy = onDocRead(agent, (doc) => { if (doc === Events) now = julyStart; });
  try { await checkin(); } finally { spy.mockRestore(); }
  expect(await doneIn(agent, "2026-07")).toEqual([expect.objectContaining({ id: old, doneAt: julyStart, reason: "reset at 00:00 UTC" })]);
  expect(await doneIn(agent, "2026-06")).toEqual([]);
}, 30_000);

it(`${TIMES}: finished event conversations share one time, read after the list`, async (test) => {
  let now = juneEnd;
  const { agent, faux } = await kit(test, { now: () => new Date(now) });
  faux.setResponses([fauxAssistantMessage("Hi."), fauxAssistantMessage("Hi.")]);
  const ids: number[] = [];
  for (const name of ["one", "two"]) {
    ids.push((await agent.conversations.create({ requestId: name, text: name })).id as number);
    await agent.waitForIdle();
  }
  await agent.conversation.commit(async (tx) => { for (const id of ids) (await tx.doc(Conversations)).open[String(id)]!.kind = "event"; }, context);
  const spy = onDocRead(agent, (doc) => {
    if (doc === Conversations && now === juneEnd) now = julyStart;
    else if (doc === Done) now = new Date(Date.parse(now) + 1000).toISOString();
  });
  try { await agent.recover(); } finally { spy.mockRestore(); }
  expect(await doneIn(agent, "2026-07")).toEqual(ids.map((id) => expect.objectContaining({ id, doneAt: julyStart })));
  expect(await doneIn(agent, "2026-06")).toEqual([]);
}, 30_000);

it(`${TIMES}: the 7-day close reads it after the list and before the task route`, async (test) => {
  for (const [guard, month, doneAt] of [[Conversations, "2026-07", julyStart], [Route, "2026-06", juneEnd]] as const) {
    const { agent, id, clock, done, respond } = await pollingUnansweredBid(test);
    clock.at = juneEnd;
    const spy = onDocRead(agent, (doc) => { if (doc === guard) clock.at = julyStart; });
    try {
      respond();
      await done;
    } finally {
      spy.mockRestore();
    }
    await agent.waitForIdle();
    expect(await doneIn(agent, month)).toEqual([expect.objectContaining({ id, doneAt, reason: "no reply" })]);
  }
}, 60_000);

it(`${TIMES}: a bid found assigned is stamped with the time after the list`, async (test) => {
  const { agent, id, clock, done, respond } = await pollingUnansweredBid(test, { status: "assigned", worker_agent_id: agentId });
  clock.at = juneEnd;
  const spy = onDocRead(agent, (doc) => { if (doc === Conversations) clock.at = julyStart; });
  try {
    respond();
    await done;
  } finally {
    spy.mockRestore();
  }
  await agent.waitForIdle();
  expect(await rowOf(agent, id)).toMatchObject({ jobState: "assigned", jobStateAt: julyStart, activityAt: julyStart });
}, 30_000);

it("conversations (README.md, TaskFast pins this repository): DAY_RESET and NO_REPLY still import from taskfast-agent-starter/conversations", () => {
  const program = 'import { DAY_RESET, NO_REPLY } from "taskfast-agent-starter/conversations"; console.log(JSON.stringify([DAY_RESET, NO_REPLY]));';
  const printed = execFileSync(process.execPath, ["--input-type=module", "--eval", program], { cwd: resolve(import.meta.dirname, "../.."), env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  expect(JSON.parse(printed)).toEqual(["reset at 00:00 UTC", "no reply"]);
}, 30_000);

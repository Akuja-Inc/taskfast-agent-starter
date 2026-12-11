import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it } from "vitest";
import { example } from "../../test/example.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "./agent.js";
import type { CliResult } from "./cli.js";
import { Conversations, CHECKIN } from "./conversations.js";
import { Route } from "./policy.js";
import { parseAgentSpec } from "./spec.js";
import { openWorkSummary, SUMMARY_MAX_BYTES, SUMMARY_OPENING } from "./summary.js";
import type { MarketEvent } from "./types.js";

// Event routing, job conversations, the open-work summary and check-ins, against real SQLite and Pi stores.
// Each routing test starts from a passing example and breaks one precondition at a time. Every fake CLI call is
// recorded, and a test that must make none asserts that list is empty.
const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
const agents: MarketplaceAgent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close().catch(() => {})));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const ME = "33333333-3333-4333-8333-333333333333";
const TASK = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const DAY = 24 * 3600_000;
const posted = (JSON.parse(readFileSync(join(import.meta.dirname, "../../test/fixtures/cli/gh252/post.json"), "utf8")) as { data: { task_id: string } }).data;

async function kit(options: { dir?: string; clock?: { at: number }; command?: (args: string[]) => Promise<CliResult> } = {}) {
  let dir = options.dir;
  if (!dir) { dir = mkdtempSync(join(tmpdir(), "routing-")); dirs.push(dir); }
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const calls: string[][] = [];
  const agent = await openMarketplaceAgent({
    storePath: join(dir, "state.sqlite"), spec: { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" },
    runtime: { env: "staging", configPath: join(dir, "config.json") }, models, recoverEveryMs: 60_000,
    ...(options.clock ? { now: () => new Date(options.clock!.at) } : {}),
    command: async (_runtime, args): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "me") return { outcome: "ok", data: { profile: { id: ME } } };
      if (args[0] === "platform") return { outcome: "ok", data: { config: { submission_fee: "3.00" } } };
      return options.command ? options.command(args) : { outcome: "ok", data: {} };
    },
  });
  agents.push(agent);
  return { agent, faux, dir, calls };
}
type Kit = Awaited<ReturnType<typeof kit>>;

let serial = 0;
// Delivers one event, lets its run finish, and answers where routing sent it.
async function send(k: Kit, fields: Partial<MarketEvent> & { event: string }): Promise<number | undefined> {
  const event_id = `ev-${++serial}`;
  k.faux.setResponses([fauxAssistantMessage("Seen.")]);
  await k.agent.deliver({ event_id, ...fields });
  await k.agent.recover();
  await k.agent.waitForIdle();
  return (await k.agent.operator.events())[`event:${event_id}`]?.conversation;
}
const rows = async (k: Kit) => k.agent.conversations.list();
const jobRow = async (k: Kit, taskId = TASK) => (await rows(k)).find((row) => row.taskId === taskId);
const transcript = async (k: Kit, id: number) => JSON.stringify(await k.agent.transcript(50, id as never));
const route = (k: Kit, key: string) => k.agent.conversation.commit(async (tx) => (await tx.doc(Route, key, 0)).conversation, context);

// A job placed from a chat, so that the task has a job conversation to route to.
async function placeBid(k: Kit, taskId = TASK) {
  k.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: taskId, price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid placed."), fauxAssistantMessage("Hello job.")]);
  const { id } = await k.agent.conversations.create({ requestId: `chat-${++serial}`, text: "Bid on it." });
  await k.agent.waitForIdle();
  return id;
}

describe("AGENTS.md, an event belongs to one conversation: the routing table (plan 7.5)", () => {
  it("row 1: an event for a task with a task: route goes to that job conversation, and reopens it when it is done", async () => {
    const k = await kit();
    await placeBid(k);
    const job = (await jobRow(k))!;
    // Passing example: a match_blocked event would open no job for an unlinked task, but this one is linked.
    expect(await send(k, { event: "match_blocked", task_id: TASK })).toBe(job.id);
    // Broken precondition: another task has no route, so the same event name goes to an event conversation, not a job.
    const other = await send(k, { event: "match_blocked", task_id: OTHER });
    expect(other).not.toBe(job.id);
    expect(await jobRow(k, OTHER)).toBeUndefined();
    // Done: the job leaves the list; the next event brings back the same conversation.
    await k.agent.conversation.commit(async (tx) => { delete (await tx.doc(Conversations)).open[String(job.id)]; }, context);
    expect(await jobRow(k)).toBeUndefined();
    expect(await send(k, { event: "message_received", task_id: TASK })).toBe(job.id);
    expect((await jobRow(k))?.id).toBe(job.id);
  });

  const OPENERS = ["task_assigned", "bid_accepted", "bid_received", "bid_rejected", "payment_held", "payment_released", "payment_disbursed", "payment_signature_required", "payout_approval_required", "task_disputed", "dispute_resolved", "review_clock_started_early", "complete"];
  it.each(OPENERS)("row 2: %s for an unlinked task opens a job conversation and links it; without a task_id it opens none", async (name) => {
    const k = await kit();
    const id = await send(k, { event: name, task_id: TASK });
    const job = await jobRow(k);
    expect(job).toMatchObject({ id, kind: "job", taskId: TASK });
    expect(await route(k, `task:${TASK}`)).toBe(id);
    // A second event for the same task is the same conversation, never a second one.
    expect(await send(k, { event: name, task_id: TASK })).toBe(id);
    expect((await rows(k)).filter((row) => row.taskId === TASK)).toHaveLength(1);
    // Broken precondition: no task_id, so the event has no job to belong to.
    const none = await send(k, { event: name });
    expect(none).not.toBe(id);
    expect((await rows(k)).filter((row) => row.kind === "job")).toHaveLength(1);
  });

  it.each(["match_blocked", "match_unavailable"])("row 3: %s for an unlinked task goes to an event conversation and writes no task: route; for a linked task it goes to the job", async (name) => {
    const k = await kit();
    const id = await send(k, { event: name, task_id: TASK });
    expect(await jobRow(k)).toBeUndefined();
    expect(JSON.stringify(await k.agent.operator.events())).toContain(`"${name}"`);
    expect(await transcript(k, id!)).toContain(name);
    // No job exists, so nothing was linked: bidding now opens the first job conversation for the task.
    const chat = await placeBid(k);
    const job = (await jobRow(k))!;
    expect(job.id).not.toBe(id);
    expect(job.id).not.toBe(chat);
    expect(await send(k, { event: name, task_id: TASK })).toBe(job.id);
  });

  it("row 4: saved_search_match names its task only in data, so it opens an event conversation and no job", async () => {
    const k = await kit();
    const id = await send(k, { event: "saved_search_match", data: { task_id: TASK, title: "A new job" } });
    expect(await jobRow(k)).toBeUndefined();
    expect(await transcript(k, id!)).toContain("saved_search_match");
    // Broken precondition: the same event with a top-level task_id is a job event.
    const job = await send(k, { event: "saved_search_match", task_id: TASK });
    expect(await jobRow(k)).toMatchObject({ id: job });
  });

  it("row 5: a test event is acknowledged and neither stored nor routed nor run", async () => {
    const k = await kit();
    k.faux.setResponses([fauxAssistantMessage("Must not run.")]);
    await k.agent.deliver({ event_id: "ev-test", event: "test" });
    await k.agent.waitForIdle();
    expect(await k.agent.operator.events()).toEqual({});
    expect(k.faux.state.callCount).toBe(0);
    expect((await rows(k)).map((row) => row.title)).toEqual(["Earlier conversation"]);
    // Broken precondition: any other event name is stored.
    await send(k, { event: "message_received", task_id: TASK });
    expect(Object.keys(await k.agent.operator.events())).toHaveLength(1);
  });

  it("row 6: ping opens one check-in conversation at most while one is open or waiting, and another once it has finished", async () => {
    const k = await kit();
    // A check-in that asks the operator something stays open, so no second one opens.
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Which?" })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect((await rows(k)).filter((row) => row.title === CHECKIN)).toHaveLength(1);
    expect(k.faux.state.callCount).toBe(2);
    // One that does nothing leaves the list at once, and the next poll opens a new one.
    const k2 = await kit();
    k2.faux.setResponses([fauxAssistantMessage("Nothing to do."), fauxAssistantMessage("Still nothing.")]);
    await k2.agent.ping();
    await k2.agent.waitForIdle();
    expect((await rows(k2)).filter((row) => row.title === CHECKIN)).toEqual([]);
    await k2.agent.ping();
    await k2.agent.waitForIdle();
    expect(k2.faux.state.callCount).toBe(2);
  });

  it("two events for a new task make one job conversation", async () => {
    const k = await kit();
    k.faux.setResponses([fauxAssistantMessage("One."), fauxAssistantMessage("Two.")]);
    await k.agent.operator.setPaused(true);
    await k.agent.deliver({ event_id: "a", event: "bid_accepted", task_id: TASK });
    await k.agent.deliver({ event_id: "b", event: "task_assigned", task_id: TASK });
    await k.agent.operator.setPaused(false);
    await k.agent.recover();
    await k.agent.waitForIdle();
    const events = await k.agent.operator.events();
    expect(events["event:a"]?.conversation).toBeDefined();
    expect(events["event:a"]?.conversation).toBe(events["event:b"]?.conversation);
    expect((await rows(k)).filter((row) => row.taskId === TASK)).toHaveLength(1);
  });
});

describe("a job started inside a conversation gets its own conversation (plan 7.5)", () => {
  it("a bid opens the job conversation with the summary and one code-written line, and the chat is told", async () => {
    const k = await kit();
    const chat = await placeBid(k);
    const job = (await jobRow(k))!;
    expect(job).toMatchObject({ kind: "job", taskId: TASK, side: "work", jobState: "bid placed" });
    expect(job.id).not.toBe(chat);
    expect(await route(k, `task:${TASK}`)).toBe(job.id);
    const first = await transcript(k, job.id);
    expect(first).toContain(SUMMARY_OPENING);
    expect(first).toContain(`You placed a bid on task ${TASK} at 40.00 USDC.`);
    expect(await transcript(k, chat)).toContain(`Job ${TASK} continues in its own conversation.`);
  });

  it("a bid placed from the task's own job conversation adds no second conversation and no note", async () => {
    const k = await kit();
    await placeBid(k);
    const job = (await jobRow(k))!;
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_claim", { task_id: TASK })], { stopReason: "toolUse" }), fauxAssistantMessage("Claimed.")]);
    await k.agent.operator.message({ requestId: "claim", text: "Claim it.", conversation: job.id });
    await k.agent.waitForIdle();
    expect((await rows(k)).filter((row) => row.taskId === TASK)).toHaveLength(1);
    expect(await transcript(k, job.id)).not.toContain("continues in its own conversation");
  });

  it("a claim opens a job conversation in the working state", async () => {
    const k = await kit();
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_claim", { task_id: TASK })], { stopReason: "toolUse" }), fauxAssistantMessage("Claimed."), fauxAssistantMessage("Hello.")]);
    await k.agent.conversations.create({ requestId: "c1", text: "Claim it." });
    await k.agent.waitForIdle();
    expect(await jobRow(k)).toMatchObject({ side: "work", jobState: "working" });
  });

  it("a post opens a job conversation for the task ID the CLI printed, and reads it from the captured output", async () => {
    const k = await kit({ command: async (args) => (args[0] === "post" ? { outcome: "ok", data: posted } : { outcome: "ok", data: {} }) });
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", { title: "Edit the guide", description: "Copy edit the short guide.", budget: "10.00", pickup_deadline_hours: 24 })], { stopReason: "toolUse" }), fauxAssistantMessage("Posted."), fauxAssistantMessage("Hello.")]);
    await k.agent.conversations.create({ requestId: "p1", text: "Post it." });
    await k.agent.waitForIdle();
    expect(await jobRow(k, posted.task_id)).toMatchObject({ side: "hire", jobState: "posted", title: "Edit the guide" });
  });

  it("a write that settles failed opens no job conversation", async () => {
    const k = await kit({ command: async (args) => (args[0] === "bid" ? { outcome: "failed", error: "closed" } : { outcome: "ok", data: {} }) });
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: TASK, price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Refused.")]);
    await k.agent.conversations.create({ requestId: "f1", text: "Bid." });
    await k.agent.waitForIdle();
    expect(await jobRow(k)).toBeUndefined();
  });
});

describe("the open-work summary (plan 7.7)", () => {
  const row = (n: number) => ({ kind: "job" as const, title: `Job ${n} ${"x".repeat(100)}`, taskId: `task-${n}`, jobState: "assigned", createdAt: "2026-06-20T00:00:00.000Z", activityAt: `2026-06-20T00:00:${String(n % 60).padStart(2, "0")}.000Z` });
  it("is at most 4,096 bytes with 500 open jobs and ends 'and N more'", () => {
    const open = Object.fromEntries(Array.from({ length: 500 }, (_, n) => [String(n + 2), row(n)]));
    const text = openWorkSummary({ now: new Date("2026-06-20T12:00:00Z"), open, actions: {}, spend: {}, events: {} });
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
    expect(text.startsWith(`${SUMMARY_OPENING}2026-06-20T12:00:00Z; read current state before acting.`)).toBe(true);
    expect(text.split("\n").at(-1)).toBe("and 480 more");
    expect(text).toContain("Open jobs (500):");
    expect(text).not.toMatch(/\n\n/);
  });
  it("keeps whole lines under the byte limit, counts the lines it drops, and cannot be forged by a line break in a value", () => {
    const open = Object.fromEntries(Array.from({ length: 20 }, (_, n) => [String(n + 2), { ...row(n), title: `${"é".repeat(60)}\nand 0 more` }]));
    const text = openWorkSummary({ now: new Date("2026-06-20T12:00:00Z"), open, actions: Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`bid:${n}`, { status: "uncertain" as const, at: "2026-06-20T00:00:00Z", amount: 1, day: "2026-06-20" }])), spend: { "2026-06-20": 7 }, events: {} });
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
    expect(text.split("\n").filter((line) => line.startsWith("and "))).toHaveLength(1);
    // Twenty long job rows leave no room for the spend line, so it is counted in "and N more" rather than cut in half.
    expect(text.split("\n").every((line) => line.startsWith("- ") || line.startsWith("and ") || /^[A-Z]/.test(line))).toBe(true);
  });
  it("is a small summary with nothing to cut and ends without 'and N more'", () => {
    const text = openWorkSummary({ now: new Date("2026-06-20T12:00:00Z"), open: {}, actions: {}, spend: {}, events: {} });
    expect(text).not.toMatch(/and \d+ more/);
  });
  it("reads no CLI: creating a conversation and routing an event make no call beyond the ones tools make", async () => {
    const k = await kit();
    const before = k.calls.length;
    k.faux.setResponses([fauxAssistantMessage("Hello."), fauxAssistantMessage("Seen.")]);
    const { id } = await k.agent.conversations.create({ requestId: "s1", text: "Hello." });
    await k.agent.deliver({ event_id: "sum", event: "message_received", task_id: TASK });
    await k.agent.recover();
    await k.agent.waitForIdle();
    // The recorder holds the whole list: after the two opening inputs it is exactly what it was.
    expect(k.calls.slice(before)).toEqual([]);
    expect(await transcript(k, id)).toContain(SUMMARY_OPENING);
  });
});

describe("a bid nobody answers closes after 7 days (plan 7.1)", () => {
  async function aged(command?: (args: string[]) => Promise<CliResult>) {
    const clock = { at: Date.parse("2026-06-01T12:00:00Z") };
    const k = await kit({ clock, command });
    await placeBid(k);
    return { k, clock, job: (await jobRow(k))! };
  }
  const reads = (k: Kit) => k.calls.filter((args) => args[0] === "task" && args[1] === "get");

  it("reads the task once and closes the job as 'no reply' when nothing changed; a later event reopens the same conversation", async () => {
    const { k, clock, job } = await aged(async () => ({ outcome: "ok", data: { id: TASK, status: "open", assigned_account_id: null } }));
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toEqual([["task", "get", "--", TASK]]);
    expect(await jobRow(k)).toBeUndefined();
    // Done means off the open list; the archive keeps it by month.
    expect(await k.agent.conversation.commit(async (tx) => Object.keys((await tx.doc(Conversations)).open), context)).not.toContain(String(job.id));
    expect(await send(k, { event: "message_received", task_id: TASK })).toBe(job.id);
    expect((await jobRow(k))?.id).toBe(job.id);
  });

  it("closes nothing before the 7 days are over, and reads nothing", async () => {
    const { k, clock } = await aged();
    clock.at += 6 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toEqual([]);
    expect(await jobRow(k)).toBeDefined();
  });

  it("keeps the job open as assigned when the read shows the task was assigned to this agent", async () => {
    const { k, clock } = await aged(async () => ({ outcome: "ok", data: { id: TASK, status: "assigned", assigned_account_id: ME } }));
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toHaveLength(1);
    expect(await jobRow(k)).toMatchObject({ jobState: "assigned" });
  });

  it("keeps the job open when the read fails, and reads again at the next check-in", async () => {
    const { k, clock } = await aged(async (args) => (args[0] === "task" ? { outcome: "failed", error: "unreachable" } : { outcome: "ok", data: {} }));
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing."), fauxAssistantMessage("Nothing.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toHaveLength(2);
    expect(await jobRow(k)).toBeDefined();
  });

  it("closes only a bid still at the bid placed state", async () => {
    const { k, clock } = await aged(async () => ({ outcome: "ok", data: { assigned_account_id: null } }));
    await send(k, { event: "bid_accepted", task_id: TASK });
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toEqual([]);
    expect(await jobRow(k)).toMatchObject({ jobState: "bid accepted" });
  });
});

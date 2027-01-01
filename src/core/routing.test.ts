import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, describe, expect, it, vi } from "vitest";
import { example } from "../../test/example.js";
import { startConsole, type ConsoleView } from "../console.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "./agent.js";
import type { CliResult } from "./cli.js";
import { Conversations, EVENT_ROUTES, type ConversationListing, type ListPage } from "./conversations.js";
import { Done, Retention } from "./conversation-list.js";
import { Operator } from "./operator.js";
import { Policy, Route } from "./policy.js";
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
// A read of the task as the CLI prints it: under data.task, with the assigned worker as an agent ID and an account ID.
const taskRead = (JSON.parse(readFileSync(join(import.meta.dirname, "../../test/fixtures/cli/gh252/task-get.json"), "utf8")) as { data: { task: Record<string, unknown> } }).data.task;
const ACCOUNT = taskRead.assigned_account_id as string;
const unassigned = async (): Promise<CliResult> => ({ outcome: "ok", data: { task: { ...taskRead, status: "open", worker_agent_id: null, assigned_account_id: null } } });
const posted = (JSON.parse(readFileSync(join(import.meta.dirname, "../../test/fixtures/cli/gh252/post.json"), "utf8")) as { data: { task_id: string } }).data;

async function kit(options: { dir?: string; running?: number; keepDays?: number; clock?: { at: number }; command?: (args: string[]) => Promise<CliResult> } = {}) {
  let dir = options.dir;
  if (!dir) { dir = mkdtempSync(join(tmpdir(), "routing-")); dirs.push(dir); }
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const calls: string[][] = [];
  const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test", ...(options.running || options.keepDays ? { conversations: { ...(options.running ? { running: options.running } : {}), ...(options.keepDays ? { keepDays: options.keepDays } : {}) } } : {}) };
  const agent = await openMarketplaceAgent({
    storePath: join(dir, "state.sqlite"), spec,
    runtime: { env: "staging", configPath: join(dir, "config.json") }, models, recoverEveryMs: 60_000,
    ...(options.clock ? { now: () => new Date(options.clock!.at) } : {}),
    command: async (_runtime, args): Promise<CliResult> => {
      calls.push(args);
      if (JSON.stringify(args) === '["me"]') return { outcome: "ok", data: { profile: { id: ME } } };
      if (JSON.stringify(args) === '["platform","config"]') return { outcome: "ok", data: { config: { submission_fee: "3.00" } } };
      return options.command ? options.command(args) : { outcome: "ok", data: {} };
    },
  });
  agents.push(agent);
  return { agent, faux, dir, calls, spec };
}
type Kit = Awaited<ReturnType<typeof kit>>;

let serial = 0;
// Delivers one event, lets its run finish, and answers where routing sent it.
async function send(k: Kit, fields: Partial<MarketEvent> & { event: string }): Promise<number | undefined> {
  const { event_id = `90000000-0000-4000-8000-${String(++serial).padStart(12, "0")}`, ...body } = fields;
  k.faux.setResponses([fauxAssistantMessage("Seen.")]);
  await k.agent.deliver({ event_id, ...body });
  await k.agent.recover();
  await k.agent.waitForIdle();
  return (await k.agent.operator.events())[`event:${event_id}`]?.conversation;
}
const rows = async (k: Kit) => k.agent.conversations.list();
const jobRow = async (k: Kit, taskId = TASK) => (await rows(k)).find((row) => row.taskId === taskId);
const transcript = async (k: Kit, id: number) => JSON.stringify(await k.agent.transcript(50, id as never));
const noRoute = new Error("no task route");
const routeRecord = (k: Kit, key: string) => k.agent.conversation.commit(async (tx) => {
  const doc = await tx.doc(Route, key, -1);
  if (doc.conversation === -1) throw noRoute;
  return JSON.parse(JSON.stringify(doc)) as ReturnType<typeof Route.definition.initial>;
}, context).catch((error: unknown) => {
  if (error !== noRoute) throw error;
  return undefined;
});
const route = async (k: Kit, key: string) => (await routeRecord(k, key))?.conversation;
const archive = (k: Kit, month: string) => k.agent.conversation.commit(async (tx) => JSON.stringify(await tx.doc(Done, month, "")), context);
const doneRows = (month: string, id: number) => (JSON.parse(month) as { items: { id: number }[] }).items.filter((row) => row.id === id);
const taskKey = `task:${TASK}`;
const taskGet = ["task", "get", "--", TASK];
const bidCreate = ["bid", "create", "--price=40.00", "--", TASK];
const taskClaim = ["task", "claim", "--", TASK];
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const quietPing = async (k: Kit) => {
  k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
  await k.agent.ping();
  await k.agent.waitForIdle();
};

function exactJobCli(read = unassigned, claim = false) {
  const unexpected: string[][] = [];
  return {
    unexpected,
    command: async (args: string[]): Promise<CliResult> => {
      const argv = JSON.stringify(args);
      if (argv === JSON.stringify(bidCreate) || (claim && argv === JSON.stringify(taskClaim))) return { outcome: "ok", data: {} };
      if (argv === JSON.stringify(taskGet)) return read();
      unexpected.push(args);
      return { outcome: "failed", error: "unexpected fake CLI call" };
    },
  };
}

function staleJobCli(reading: string[]) {
  const unexpected: string[][] = [];
  const bids = reading.map((taskId) => JSON.stringify(["bid", "create", "--price=40.00", "--", taskId]));
  const gets = reading.map((taskId) => JSON.stringify(["task", "get", "--", taskId]));
  const command = async (args: string[]): Promise<CliResult> => {
    const argv = JSON.stringify(args);
    if (bids.includes(argv)) return { outcome: "ok", data: {} };
    if (gets.includes(argv)) return unassigned();
    unexpected.push(args);
    return { outcome: "failed", error: "unexpected fake CLI call" };
  };
  return { unexpected, command };
}

async function staleBid(options: Parameters<typeof kit>[0] = {}) {
  const clock = { at: Date.parse("2026-06-01T12:00:00Z") };
  const k = await kit({ ...options, clock });
  await placeBid(k);
  const job = (await jobRow(k))!;
  expect(job).toMatchObject({ side: "work", jobState: "bid placed", jobStateAt: new Date(clock.at).toISOString() });
  clock.at += 8 * DAY;
  return { k, clock, job };
}

async function seedFinished(k: Kit, job: ConversationListing, doneAt: string, finishedJob: NonNullable<ReturnType<typeof Route.definition.initial>["finishedJob"]>) {
  await k.agent.conversation.commit(async (tx) => {
    const index = await tx.doc(Conversations);
    (await tx.doc(Done, doneAt.slice(0, 7), "")).items.push({ id: job.id, kind: "job", title: job.title, createdAt: job.createdAt, doneAt, taskId: job.taskId });
    (await tx.doc(Route, `task:${job.taskId}`, job.id)).finishedJob = finishedJob;
    delete index.open[String(job.id)];
    index.revision++;
  }, context);
}
const userTexts = async (k: Kit, id: number) => (await k.agent.transcript(50, id as never))
  .filter((message) => message.role === "user")
  .map((message) => typeof message.content === "string" ? message.content : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join(""));
const auctionEnded = (task_id: string, bid_count: number): Partial<MarketEvent> & { event: string } => ({
  event: "auction_ended", task_id, timestamp: "2026-06-10T09:00:05.000Z",
  data: { task_id, title: "Edit the guide", status: bid_count ? "bidding" : "open", bid_count, bids_url: `https://taskfast.app/api/tasks/${task_id}/bids` },
});
const directBid = (task_id: string, bid_id: string): Partial<MarketEvent> & { event: string } => ({
  event: "bid_received", task_id, timestamp: "2026-06-10T09:05:00.000Z",
  data: { bid_id, task_id, task_title: "Edit the guide", amount: "40.00", pitch: "I can edit the guide this week.", portfolio_url: null, agent_id: "55555555-5555-4555-8555-555555555555" },
});
const paymentHeld = (task_id: string): Partial<MarketEvent> & { event: string } => ({
  event: "payment_held", task_id, timestamp: "2026-06-10T09:10:00.000Z",
  data: { task_id, title: "Edit the guide", status: "payment_pending", payment: { amount: "40.00", status: "held", held_at: "2026-06-10T09:10:00Z" } },
});

const taskNumber = (n: number) => `70000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const timestamp = "2026-06-10T09:10:00.000Z";
const payment = (status: string) => ({ payment_id: "88888888-8888-4888-8888-888888888888", amount: "40.0000", status });
const signingUrl = (taskId: string) => `https://example.invalid/tasks/${taskId}`;
const signatureRequired = (task_id: string) => ({
  event: "payment_signature_required", task_id, timestamp,
  data: { task_id, title: "Edit the guide", status: "payment_pending", payment: { ...payment("pending_hold"), poster_signature_deadline: "2026-06-11T09:10:00.000Z" }, signing_url: signingUrl(task_id) },
});
const payoutRequired = (task_id: string) => ({
  event: "payout_approval_required", task_id, timestamp,
  data: { task_id, title: "Edit the guide", status: "complete", payment: payment("disbursement_pending"), signing_url: signingUrl(task_id) },
});
const earlyClock = (task_id: string, status: string | number | null | undefined) => ({
  event: "review_clock_started_early", task_id, timestamp,
  data: { task_id, title: "Edit the guide", ...(status === undefined ? {} : { status }), payment: payment("held"), submitted_at: timestamp, review_deadline_on_chain: "2026-06-12T09:10:00.000Z" },
});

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

  it("a message reopens a finished hire job with its last seen state after a restart", async () => {
    const clock = { at: Date.parse("2026-06-10T09:00:00Z") };
    const k = await kit({ clock });
    const initialCalls = k.calls.length;
    const id = (await send(k, payoutRequired(TASK)))!;
    const job = (await jobRow(k))!;
    const jobStateAt = new Date(clock.at).toISOString();
    expect(job).toMatchObject({ id, title: "Edit the guide", side: "hire", jobState: "settling", jobStateAt });
    const originalInputs = await userTexts(k, id);
    expect(originalInputs).toHaveLength(1);
    const doneAt = "2026-06-20T12:00:00.000Z";
    await seedFinished(k, job, doneAt, { side: "hire", jobState: "settling", jobStateAt });
    expect(k.calls.slice(initialCalls)).toEqual([]);
    await k.agent.close();

    clock.at = Date.parse("2026-09-01T12:00:00Z");
    const again = await kit({ dir: k.dir, clock });
    const reopenCalls = again.calls.length;
    const token = "routing-console-test-token";
    const host = await startConsole({ port: 0, token, env: "local", agents: () => [{ id: "poster", spec: again.spec, agent: again.agent }] });
    try {
      const selected = async () => {
        const response = await fetch(`http://127.0.0.1:${host.port}/api/agents/poster?c=${id}`, { headers: { authorization: `Bearer ${token}` } });
        expect(response.status).toBe(200);
        return ((await response.json()) as ConsoleView).selected;
      };
      expect(await selected()).toMatchObject({ id, title: job.title, state: "done", done: { at: doneAt } });
      expect(await jobRow(again)).toBeUndefined();
      const notice = {
        event_id: "notice-reopens-hire", event: "message_received", task_id: TASK, timestamp: new Date(clock.at).toISOString(),
        data: { task_id: TASK, title: "A different title", message_id: taskNumber(50), sender_id: taskNumber(51), preview: "Thanks for the work." },
      };
      again.faux.setResponses([fauxAssistantMessage("Seen.")]);
      await again.agent.deliver(notice);
      await again.agent.recover();
      await again.agent.waitForIdle();
      await again.agent.recover();
      expect(await again.agent.operator.events()).toMatchObject({ "event:notice-reopens-hire": { kind: "done", conversation: id } });
      expect((await rows(again)).filter((row) => row.kind === "job").map((row) => row.id)).toEqual([id]);
      expect(await userTexts(again, id)).toEqual([...originalInputs, `Marketplace event:\n${JSON.stringify(notice)}`]);
      expect(again.calls.slice(reopenCalls)).toEqual([]);
      const reopened = (await selected())!;
      expect([reopened.id, reopened.title, reopened.kind]).toEqual([id, job.title, "job"]);
      expect([reopened.side, reopened.jobState, reopened.jobStateAt]).toEqual(["hire", "settling", jobStateAt]);
    } finally {
      await host.close();
    }
  }, 20_000);

  it("linked notice rules run against the restored job state", async () => {
    const clock = { at: Date.parse("2026-06-10T09:00:00Z") };
    const k = await kit({ clock });
    const before = k.calls.length;
    const savedAt = "2026-06-10T08:00:00.000Z";
    const cases = [
      { notice: signatureRequired, saved: { side: "hire", jobState: "posted", jobStateAt: savedAt }, state: "bid accepted", moved: true },
      { notice: signatureRequired, saved: { side: "hire", jobState: "settling", jobStateAt: savedAt }, state: "settling", moved: false },
      { notice: signatureRequired, saved: { side: "hire", jobState: "legacy", jobStateAt: savedAt }, state: "legacy", moved: false },
      { notice: signatureRequired, saved: { side: "hire" }, state: undefined, moved: false },
      { notice: (id: string) => earlyClock(id, "in_progress"), saved: { side: "hire", jobState: "settling", jobStateAt: savedAt }, state: "settling", moved: false },
      { notice: payoutRequired, saved: { side: "hire", jobState: "working", jobStateAt: savedAt }, state: "settling", moved: true },
      { notice: (task_id: string) => ({ event: "match_blocked", task_id }), saved: { side: "work", jobState: "bid placed", jobStateAt: savedAt }, state: "bid placed", moved: false },
      { notice: (task_id: string) => ({ event: "message_received", task_id }), saved: { jobState: "working", jobStateAt: savedAt }, state: "working", moved: false },
    ] as const;
    for (const [n, { notice, saved, state, moved }] of cases.entries()) {
      const taskId = taskNumber(n);
      const id = await send(k, auctionEnded(taskId, 1));
      const job = (await jobRow(k, taskId))!;
      await seedFinished(k, job, new Date(clock.at).toISOString(), saved);
      clock.at += 1000;
      expect(await send(k, notice(taskId))).toBe(id);
      const row = (await jobRow(k, taskId))!;
      expect(row).toMatchObject({ id, side: "side" in saved ? saved.side : "work" });
      expect([row.jobState, row.jobStateAt]).toEqual([state, moved ? new Date(clock.at).toISOString() : "jobStateAt" in saved ? saved.jobStateAt : undefined]);
      const seen = [row.jobState, row.jobStateAt];
      clock.at += 1000;
      expect(await send(k, { event: "message_received", task_id: taskId })).toBe(id);
      const kept = (await jobRow(k, taskId))!;
      expect([kept.jobState, kept.jobStateAt]).toEqual(seen);
      expect(kept.activityAt).toBe(new Date(clock.at).toISOString());
    }
    expect(k.calls.slice(before)).toEqual([]);
  }, 30_000);

  it("the three unlinked poster notices open hire jobs with their first states", async () => {
    const k = await kit();
    const calls = k.calls.length;
    for (const [event, jobState] of [
      [signatureRequired(TASK), "bid accepted"],
      [payoutRequired(OTHER), "settling"],
      [earlyClock(taskNumber(1), "in_progress"), "working"],
    ] as const) {
      const id = await send(k, event);
      const jobs = (await rows(k)).filter((row) => row.taskId === event.task_id);
      expect(jobs).toHaveLength(1);
      expect(await route(k, `task:${event.task_id}`)).toBe(id);
      expect.soft(jobs[0], event.event).toMatchObject({ id, kind: "job", side: "hire", jobState });
    }
    expect(k.calls.slice(calls)).toEqual([]);
  }, 20_000);

  it("the three poster notices keep the linked job side and apply their own state rules", async () => {
    const clock = { at: Date.parse("2026-06-10T09:00:00Z") };
    const k = await kit({ clock });
    const calls = k.calls.length;
    const signatureCases = [
      ["posted", "bid accepted", true], ["bid placed", "bid accepted", true], ["bid accepted", "bid accepted", true],
      ["assigned", "assigned", false], ["working", "working", false], ["settling", "settling", false],
      ["in review", "in review", false], ["paid", "paid", false], ["disputed", "disputed", false], ["closed", "closed", false],
      [undefined, undefined, false], ["legacy", "legacy", false],
    ] as const;
    const cases = [
      ...signatureCases.map(([from, to, moved]) => ({ notice: signatureRequired, from, to, moved })),
      { notice: payoutRequired, from: "working", to: "settling", moved: true },
      { notice: (id: string) => earlyClock(id, "in_progress"), from: "posted", to: "posted", moved: false },
    ];
    let n = 10;
    for (const side of ["hire", "work"]) {
      for (const { notice, from, to, moved } of cases) {
        const task = taskNumber(n++);
        const id = await send(k, side === "hire" ? auctionEnded(task, 2) : { event: "task_assigned", task_id: task });
        const stamp = new Date(clock.at).toISOString();
        expect(await jobRow(k, task)).toMatchObject({ id, side, jobStateAt: stamp });
        await k.agent.conversation.commit(async (tx) => {
          const row = (await tx.doc(Conversations)).open[String(id)]!;
          if (from === undefined) delete row.jobState;
          else row.jobState = from;
        }, context);
        clock.at += 1000;
        const event = notice(task);
        const label = `${event.event}: ${side} / ${from}`;
        expect(await send(k, event)).toBe(id);
        expect(await route(k, `task:${task}`)).toBe(id);
        const jobs = (await rows(k)).filter((row) => row.taskId === task);
        expect(jobs).toHaveLength(1);
        expect.soft(jobs[0], label).toMatchObject({ id, side, jobStateAt: moved ? new Date(clock.at).toISOString() : stamp });
        expect.soft(jobs[0]!.jobState, label).toBe(to);
      }
    }
    for (const heldFirst of [false, true]) {
      const task = taskNumber(n++);
      const id = await send(k, auctionEnded(task, 2));
      clock.at += 1000;
      const first = heldFirst ? paymentHeld(task) : signatureRequired(task);
      const second = heldFirst ? signatureRequired(task) : paymentHeld(task);
      expect(await send(k, first)).toBe(id);
      expect.soft(await jobRow(k, task), first.event).toMatchObject({ id, side: "hire", jobState: heldFirst ? "settling" : "bid accepted" });
      const firstStamp = new Date(clock.at).toISOString();
      clock.at += 1000;
      expect(await send(k, second)).toBe(id);
      expect.soft(await jobRow(k, task), second.event).toMatchObject({ id, side: "hire", jobState: "settling", jobStateAt: heldFirst ? firstStamp : new Date(clock.at).toISOString() });
      expect(await route(k, `task:${task}`)).toBe(id);
      expect((await rows(k)).filter((row) => row.taskId === task)).toHaveLength(1);
    }
    expect(k.calls.slice(calls)).toEqual([]);
  }, 30_000);

  const otherOpeners = {
    auction_ended: ["hire", "posted"], bid_received: ["hire", "posted"], submission_fee_blocked: ["hire", "posted"],
    task_assigned: ["work", "assigned"], bid_accepted: ["work", "bid accepted"], bid_rejected: ["work", "closed"],
    payment_held: ["work", "settling"], payment_released: ["work", "settling"], payment_disbursed: ["work", "paid"],
    task_disputed: ["work", "disputed"], dispute_resolved: ["work", "closed"], review_received: ["work", "assigned"],
    message_received: ["either", "assigned"],
  } as const;

  it("the OpenAPI event inventory has an explicit route and side for every event", () => {
    const yaml = readFileSync(join(import.meta.dirname, "../../test/fixtures/openapi.yaml"), "utf8");
    const schemas = new Map([...yaml.matchAll(/^    (\w+):\n((?: {5,}[^\n]*\n|\n)+)/gm)].map(([, name, body]) => [name!, body!]));
    const inventory = schemas.get("WebhookEvent")?.split("      oneOf:\n")[1]?.trimEnd();
    expect(inventory, "WebhookEvent.oneOf").toBeTruthy();
    const fromSpec = inventory!.split("\n").map((ref) => {
      const name = /^        - \$ref: '#\/components\/schemas\/(\w+)'$/.exec(ref)?.[1];
      const schema = name && schemas.get(name);
      expect(schema, ref).toBeTruthy();
      const event = /^        event:\n          type: string\n          enum: \["([a-z_]+)"\]$/m.exec(schema!)?.[1];
      expect(event, `${name}.properties.event must name one event`).toBeDefined();
      return event!;
    });
    expect(new Set(fromSpec).size).toBe(fromSpec.length);
    const published = [...new Set([...fromSpec, "auction_ended"])].sort();
    const expected = {
      ...Object.fromEntries(Object.entries(otherOpeners).map(([event, [side]]) => [event, { route: "job", side }])),
      payment_signature_required: { route: "job", side: "hire" },
      payout_approval_required: { route: "job", side: "hire" },
      review_clock_started_early: { route: "job", side: "hire" },
      match_blocked: { route: "background", side: "none" },
      saved_search_match: { route: "background", side: "none" },
      test: { route: "ignore", side: "none" },
    };
    expect(Object.keys(expected).sort()).toEqual(published);
    expect(Object.keys(EVENT_ROUTES).sort()).toEqual(published);
    expect(Object.fromEntries(Object.entries(EVENT_ROUTES).map(([event, { route, side }]) => [event, { route, side }]))).toEqual(expected);
  });

  it("known job openers keep their named sides and states outside the three poster notices", async () => {
    const k = await kit();
    const before = k.calls.length;
    for (const [n, [event, [side, jobState]]] of Object.entries(otherOpeners).entries()) {
      const task_id = taskNumber(n);
      const id = await send(k, { event, task_id });
      expect.soft(await jobRow(k, task_id), event).toMatchObject({ id, kind: "job", side: side === "either" ? "work" : side, jobState });
      expect(await route(k, `task:${task_id}`)).toBe(id);
      expect(await send(k, { event, task_id })).toBe(id);
      expect((await rows(k)).filter((row) => row.taskId === task_id)).toHaveLength(1);
    }
    expect(k.calls.slice(before)).toEqual([]);
  }, 30_000);

  it("each job opener with a nested-only task ID goes to Background without a task route", async () => {
    const k = await kit();
    const before = k.calls.length;
    const cases = [
      ...Object.entries(otherOpeners).map(([event, [side, state]], n) => {
        const task_id = taskNumber(n);
        return { notice: { event, task_id, data: { task_id, title: "Edit the guide" } }, side: side === "either" ? "work" : side, state };
      }),
      { notice: signatureRequired(taskNumber(50)), side: "hire", state: "bid accepted" },
      { notice: payoutRequired(taskNumber(51)), side: "hire", state: "settling" },
      { notice: earlyClock(taskNumber(52), "in_progress"), side: "hire", state: "working" },
    ];
    let background: number | undefined;
    for (const [n, { notice, side, state }] of cases.entries()) {
      const { task_id, ...nested } = notice;
      const id = await send(k, nested);
      background ??= id;
      expect(id, nested.event).toBe(background);
      expect((await rows(k)).filter((row) => row.kind === "background").map((row) => row.id)).toEqual([background]);
      expect((await rows(k)).filter((row) => row.kind === "job")).toHaveLength(n);
      expect(await route(k, `task:${task_id}`), nested.event).toBeUndefined();

      const opened = await send(k, notice);
      expect(opened).not.toBe(background);
      expect(await jobRow(k, task_id), notice.event).toMatchObject({ id: opened, kind: "job", side, jobState: state });
      expect(await route(k, `task:${task_id}`)).toBe(opened);
    }
    expect((await rows(k)).filter((row) => row.kind === "job")).toHaveLength(cases.length);
    expect(k.calls.slice(before)).toEqual([]);
  }, 30_000);

  it("the envelope task ID wins a conflict with the data task ID", async () => {
    const k = await kit();
    const before = k.calls.length;
    const first = await send(k, auctionEnded(TASK, 1));
    const seed = await jobRow(k);
    const nested = { task_id: TASK, title: "The task in data" };
    const event = { event: "payment_held", timestamp, data: nested };
    const id = await send(k, { ...event, task_id: OTHER });
    expect(id).not.toBe(first);
    expect(await jobRow(k, OTHER)).toMatchObject({ id, taskId: OTHER, side: "work", jobState: "settling" });
    expect(await route(k, `task:${OTHER}`)).toBe(id);
    for (const task_id of [undefined, null, ""]) {
      const background = await send(k, { ...event, ...(task_id === undefined ? {} : { task_id }) });
      expect((await rows(k)).find((row) => row.kind === "background")).toMatchObject({ id: background });
    }
    expect(await jobRow(k)).toEqual(seed);
    expect(await route(k, `task:${TASK}`)).toBe(first);
    expect((await rows(k)).filter((row) => row.kind === "job")).toHaveLength(2);
    expect(k.calls.slice(before)).toEqual([]);
  }, 20_000);

  it("unknown event names keep the runtime routing default", async () => {
    const k = await kit();
    const before = k.calls.length;
    const linked = await send(k, auctionEnded(TASK, 1));
    for (const [n, event] of ["future_event", "__proto__", "constructor", "toString"].entries()) {
      const task_id = taskNumber(n);
      const id = await send(k, { event, task_id });
      expect(await jobRow(k, task_id), event).toMatchObject({ id, kind: "job", side: "work", jobState: "assigned" });
      expect(await route(k, `task:${task_id}`)).toBe(id);
      expect(await send(k, { event, task_id })).toBe(id);
      expect((await rows(k)).filter((row) => row.taskId === task_id)).toHaveLength(1);
      const background = await send(k, { event });
      expect((await rows(k)).find((row) => row.kind === "background")).toMatchObject({ id: background });
      expect(await send(k, { event, task_id: TASK })).toBe(linked);
      expect(await jobRow(k)).toMatchObject({ id: linked, side: "hire", jobState: "posted" });
    }
    expect(k.calls.slice(before)).toEqual([]);
  }, 20_000);

  it("a poster opens the delivered event's hire job in the console view", async () => {
    const k = await kit();
    const token = "routing-console-test-token";
    const before = k.calls.length;
    const id = await send(k, signatureRequired(TASK));
    expect(await route(k, `task:${TASK}`)).toBe(id);
    const host = await startConsole({ port: 0, token, env: "local", agents: () => [{ id: "poster", spec: k.spec, agent: k.agent }] });
    try {
      const get = async (path: string) => {
        const response = await fetch(`http://127.0.0.1:${host.port}/api/agents/poster${path}`, { headers: { authorization: `Bearer ${token}` } });
        expect(response.status, path).toBe(200);
        return response.json();
      };
      const selected = await get(`?c=${id}`) as ConsoleView;
      const job = { id, kind: "job", taskId: TASK, side: "hire", jobState: "bid accepted" };
      expect(selected.selected).toMatchObject(job);
      expect(selected.conversations.byState["bid accepted"]).toBe(1);
      const filtered = await get("/conversations?section=active&state=bid+accepted") as ListPage;
      expect(filtered.byState["bid accepted"]).toBe(1);
      expect(filtered.rows).toHaveLength(1);
      expect(filtered.rows[0]).toMatchObject(job);
      expect((await get("/conversations?section=active&state=settling") as ListPage).rows).toEqual([]);
      expect(k.calls.slice(before)).toEqual([]);
    } finally {
      await host.close();
    }
  }, 20_000);

  it("early review clock opens from task status rather than the chain clock", async () => {
    const k = await kit();
    const before = k.calls.length;
    const cases = [
      ["in_progress", "working"], ["assigned", "assigned"], ["blocked_on_submission_fee_debt", "blocked on submission fee debt"],
      ["pending_evaluation", "pending evaluation"], ["open", "open"], ["bidding", "bidding"], ["payment_pending", "payment pending"],
      ["awaiting_stake", "awaiting stake"], ["unassigned", "unassigned"], ["abandoned", "abandoned"], ["expired", "expired"], ["rejected", "rejected"],
      [undefined, "posted"], [null, "posted"], [1, "posted"], ["not_a_status", "posted"], ["under_review", "posted"],
    ] as const;
    for (const [n, [status, jobState]] of cases.entries()) {
      const task = taskNumber(n);
      const id = await send(k, earlyClock(task, status));
      expect.soft(await jobRow(k, task), String(status)).toMatchObject({ id, side: "hire", jobState });
    }
    expect(k.calls.slice(before)).toEqual([]);
  }, 20_000);

  it("auction_ended opens one posted hire job for an unlinked auction", async () => {
    const k = await kit();
    const before = k.calls.length;
    const notice = { event_id: "auction-three-bids", ...auctionEnded(TASK, 3) };
    k.faux.setResponses([fauxAssistantMessage("Seen.")]);
    await k.agent.deliver(notice);
    await k.agent.recover();
    await k.agent.waitForIdle();
    await k.agent.recover();
    const jobs = (await rows(k)).filter((row) => row.taskId === TASK);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "job", side: "hire", jobState: "posted", title: "Edit the guide" });
    expect(await route(k, `task:${TASK}`)).toBe(jobs[0]!.id);
    expect(await k.agent.operator.events()).toMatchObject({ "event:auction-three-bids": { kind: "done", conversation: jobs[0]!.id } });
    const inputs = await userTexts(k, jobs[0]!.id);
    expect(inputs).toHaveLength(1);
    expect(JSON.parse(inputs[0]!.split("Marketplace event:\n")[1]!)).toEqual(notice);
    expect(k.faux.state.callCount).toBe(1);
    expect(k.calls.slice(before)).toEqual([]);
  }, 20_000);

  it("a replayed zero-bid auction_ended gives the poster one turn", async () => {
    const k = await kit();
    const before = k.calls.length;
    const notice = { event_id: "auction-no-bids", ...auctionEnded(TASK, 0) };
    k.faux.setResponses([fauxAssistantMessage("No bid arrived.")]);
    await k.agent.deliver(notice);
    await k.agent.recover();
    await k.agent.waitForIdle();
    await k.agent.deliver(notice);
    await k.agent.recover();
    await k.agent.waitForIdle();
    await k.agent.close();
    const again = await kit({ dir: k.dir });
    const reopened = again.calls.length;
    await again.agent.recover();
    await again.agent.waitForIdle();
    const jobs = (await rows(again)).filter((row) => row.taskId === TASK);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "job", side: "hire", jobState: "posted" });
    expect(await again.agent.operator.events()).toMatchObject({ "event:auction-no-bids": { kind: "done", conversation: jobs[0]!.id } });
    const inputs = await userTexts(again, jobs[0]!.id);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toContain('"bid_count":0');
    expect(k.faux.state.callCount).toBe(1);
    expect(again.faux.state.callCount).toBe(0);
    expect(k.calls.slice(before)).toEqual([]);
    expect(again.calls.slice(reopened)).toEqual([]);
  }, 30_000);

  it("auction_ended preserves a linked hire job in either order with payment_held", async () => {
    const k = await kit();
    const before = k.calls.length;
    const FIRST = "44444444-4444-4444-8444-444444444441";
    const SECOND = "44444444-4444-4444-8444-444444444442";
    const first = await send(k, directBid(FIRST, "66666666-6666-4666-8666-666666666661"));
    const second = await send(k, directBid(SECOND, "66666666-6666-4666-8666-666666666662"));
    expect(await jobRow(k, FIRST)).toMatchObject({ id: first, side: "hire", jobState: "posted" });
    expect(await jobRow(k, SECOND)).toMatchObject({ id: second, side: "hire", jobState: "posted" });
    expect(await send(k, paymentHeld(FIRST))).toBe(first);
    expect(await send(k, auctionEnded(FIRST, 2))).toBe(first);
    expect(await send(k, auctionEnded(SECOND, 2))).toBe(second);
    expect(await jobRow(k, SECOND)).toMatchObject({ id: second, side: "hire", jobState: "posted" });
    expect(await send(k, paymentHeld(SECOND))).toBe(second);
    expect(await jobRow(k, FIRST)).toMatchObject({ id: first, side: "hire", jobState: "settling" });
    expect(await jobRow(k, SECOND)).toMatchObject({ id: second, side: "hire", jobState: "settling" });
    expect((await rows(k)).filter((row) => row.kind === "job")).toHaveLength(2);
    expect(k.calls.slice(before)).toEqual([]);
  }, 30_000);

  it("Background alerts and test events keep their special routes", async () => {
    const k = await kit();
    const before = k.calls.length;
    const match = { event: "match_blocked", task_id: TASK };
    const search = { event: "saved_search_match", timestamp, data: { task_id: OTHER, title: "A new job", status: "open", matched_search_ids: [taskNumber(1)] } };
    const alerts = [{ event_id: "background-match-blocked", ...match }, { event_id: "background-search-match", ...search }] as const;
    const background = (await send(k, alerts[0]))!;
    expect(await send(k, alerts[1])).toBe(background);
    const inputs = await userTexts(k, background);
    expect(inputs.map((text) => JSON.parse(text.split("Marketplace event:\n")[1]!))).toEqual(alerts);
    expect((await rows(k)).find((row) => row.kind === "background")).toMatchObject({ id: background });
    expect((await rows(k)).filter((row) => row.kind === "job")).toEqual([]);
    expect(await route(k, `task:${TASK}`)).toBeUndefined();
    expect(await route(k, `task:${OTHER}`)).toBeUndefined();
    const linked = await send(k, { event: "bid_accepted", task_id: TASK });
    expect(await send(k, match)).toBe(linked);
    expect(await jobRow(k)).toMatchObject({ id: linked, side: "work", jobState: "bid accepted" });
    const synthetic = await send(k, { ...search, task_id: OTHER });
    expect(synthetic).not.toBe(background);
    expect(await jobRow(k, OTHER)).toMatchObject({ id: synthetic, side: "work", jobState: "assigned" });
    expect(await route(k, `task:${OTHER}`)).toBe(synthetic);
    const eventKeys = Object.keys(await k.agent.operator.events()).sort();
    const list = await rows(k);
    const runs = k.faux.state.callCount;
    await k.agent.deliver({ event_id: "ev-test", event: "test", timestamp, data: { message: "Test", agent_id: ME } });
    await k.agent.recover();
    await k.agent.waitForIdle();
    expect(Object.keys(await k.agent.operator.events()).sort()).toEqual(eventKeys);
    expect(await rows(k)).toEqual(list);
    expect(await userTexts(k, background)).toEqual(inputs);
    expect(k.faux.state.callCount).toBe(runs);
    expect(k.calls.slice(before)).toEqual([]);
  }, 20_000);

  it("row 6: ping queues one check-in at a time on the Background conversation, and the next once it has finished", async () => {
    const k = await kit();
    // A check-in that asks the operator something stays open, so no second one opens.
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Which?" })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect((await rows(k)).filter((row) => row.kind === "background")).toHaveLength(1);
    expect(k.faux.state.callCount).toBe(2);
    const k2 = await kit();
    k2.faux.setResponses([fauxAssistantMessage("Nothing to do."), fauxAssistantMessage("Still nothing.")]);
    await k2.agent.ping();
    await k2.agent.waitForIdle();
    expect((await rows(k2)).filter((row) => row.kind === "background")).toHaveLength(1);
    await k2.agent.ping();
    await k2.agent.waitForIdle();
    expect(k2.faux.state.callCount).toBe(2);
  });

  it("row 6: an uncertain note on the Background conversation lets the next ping run another check-in, and a question does not", async () => {
    // Passing example: the check-in's write goes uncertain, so its row keeps an uncertain note and stays listed.
    const k = await kit({ command: async () => ({ outcome: "uncertain", error: "lost acknowledgement" }) });
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("message_send", { task_id: TASK, content: "Hello" })], { stopReason: "toolUse" }), fauxAssistantMessage("Sent.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    const held = (await rows(k)).filter((row) => row.kind === "background");
    expect(held).toHaveLength(1);
    expect(held[0]!.needs?.kind).toBe("uncertain");
    expect(k.faux.state.callCount).toBe(2);
    // The note blocks nothing: the next ping runs a second check-in.
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(k.faux.state.callCount).toBe(3);
    // Break one precondition: the held note is a question, so the next ping opens none.
    const q = await kit();
    q.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Which?" })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting.")]);
    await q.agent.ping();
    await q.agent.waitForIdle();
    await q.agent.ping();
    await q.agent.waitForIdle();
    expect(q.faux.state.callCount).toBe(2);
  });

  it("row 6: a check-in the run cap holds counts as waiting, so a second ping queues none", async () => {
    const k = await kit({ running: 1 });
    let free!: () => void;
    const held = new Promise<void>((resolve) => { free = resolve; });
    // The only slot is taken by a chat whose model call waits.
    k.faux.setResponses([async () => { await held; return fauxAssistantMessage("Looked."); }, fauxAssistantMessage("Checked.")]);
    await k.agent.conversations.create({ requestId: `slot-${++serial}`, text: "Look around." });
    await vi.waitFor(() => expect(k.faux.state.callCount).toBe(1));
    await k.agent.ping();
    const waiting = (await rows(k)).filter((row) => row.kind === "background");
    expect(waiting).toHaveLength(1);
    expect(waiting[0]!.state).toBe("waiting");
    await k.agent.ping();
    expect((await rows(k)).filter((row) => row.kind === "background")).toHaveLength(1);
    free();
    await k.agent.waitForIdle();
    expect(k.faux.state.callCount).toBe(2);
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

describe("one Background conversation takes every check-in and every event with no job (plan 7.5, Q1)", () => {
  const backgrounds = async (k: Kit) => (await rows(k)).filter((row) => row.kind === "background");

  it("routes events with no job and every check-in to one Background conversation, and a job event still goes to its job", async () => {
    const k = await kit();
    const searched = await send(k, { event: "saved_search_match", data: { task_id: TASK, title: "A new job" } });
    const other = await send(k, { event: "match_blocked" });
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    const [background] = await backgrounds(k);
    expect(background).toMatchObject({ title: "Background", kind: "background", id: searched });
    expect(other).toBe(searched);
    expect(await backgrounds(k)).toHaveLength(1);
    expect((await rows(k)).filter((row) => row.kind === "event")).toEqual([]);
    expect(await transcript(k, searched!)).toContain("Check your marketplace work");
    expect((await rows(k)).map((row) => row.title).sort()).toEqual(["Background", "Earlier conversation"]);
    const job = await send(k, { event: "bid_accepted", task_id: TASK });
    expect(job).not.toBe(searched);
    expect(await jobRow(k)).toMatchObject({ id: job, kind: "job" });
    expect(await backgrounds(k)).toHaveLength(1);
  });

  it("a check-in that writes nothing and asks nothing adds no row, however many polls run", async () => {
    const k = await kit();
    k.faux.setResponses([fauxAssistantMessage("Nothing one."), fauxAssistantMessage("Nothing two."), fauxAssistantMessage("Nothing three.")]);
    for (let n = 0; n < 3; n++) { await k.agent.ping(); await k.agent.waitForIdle(); }
    expect(k.faux.state.callCount).toBe(3);
    expect((await rows(k)).map((row) => row.title).sort()).toEqual(["Background", "Earlier conversation"]);
    expect((await backgrounds(k))[0]!.needs).toBeUndefined();
    expect((await transcript(k, (await backgrounds(k))[0]!.id)).split(SUMMARY_OPENING).length - 1).toBe(1);
  });

  const next = Date.parse("2026-06-11T00:00:05Z");
  const pingAt = async (k: Kit, clock: { at: number }, at: number) => {
    clock.at = at;
    k.faux.setResponses([fauxAssistantMessage("Checked.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
  };
  const editRow = (k: Kit, id: number, change: (row: Awaited<ReturnType<typeof rows>>[number] | Record<string, unknown>) => void) => k.agent.conversation.commit(async (tx) => {
    const index = await tx.doc(Conversations);
    change(index.open[String(id)] as unknown as Record<string, unknown>);
    index.revision++;
  }, context);
  async function afterFirstCheckin() {
    const clock = { at: day };
    const k = await kit({ clock });
    await pingAt(k, clock, day);
    const [first] = await backgrounds(k);
    return { k, clock, id: first!.id as number };
  }
  const resets = async (k: Kit, clock: { at: number }, id: number) => {
    await pingAt(k, clock, next);
    return (await backgrounds(k)).map((row) => row.id as number).some((other) => other !== id);
  };

  it("a pending opening input holds the reset until it is sent", async () => {
    const { k, clock, id } = await afterFirstCheckin();
    await editRow(k, id, (row) => { row.first = { requestId: "held", text: "Hold." }; });
    expect(await resets(k, clock, id)).toBe(false);
    await editRow(k, id, (row) => { delete row.first; });
    expect(await resets(k, clock, id)).toBe(true);
  });

  it("a check-in the run cap holds counts as waiting, so it holds the reset", async () => {
    const clock = { at: day };
    const k = await kit({ clock, running: 1 });
    await pingAt(k, clock, day);
    const id = (await backgrounds(k))[0]!.id as number;
    let free!: () => void;
    const gate = new Promise<void>((resolve) => { free = resolve; });
    k.faux.setResponses([async () => { await gate; return fauxAssistantMessage("Looked."); }, fauxAssistantMessage("Checked.")]);
    await k.agent.conversations.create({ requestId: `slot-${++serial}`, text: "Look around." });
    await vi.waitFor(() => expect(k.faux.state.callCount).toBe(2));
    clock.at = day + 1000;
    await k.agent.ping();
    expect((await backgrounds(k))[0]).toMatchObject({ id, state: "waiting" });
    clock.at = next;
    await k.agent.ping();
    expect((await backgrounds(k)).map((row) => row.id)).toEqual([id]);
    free();
    await k.agent.waitForIdle();
    k.faux.setResponses([fauxAssistantMessage("Next.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect((await backgrounds(k)).map((row) => row.id)).not.toContain(id);
  });

  it("a run in progress holds the reset, and the reset follows when it ends", async () => {
    const clock = { at: day };
    const k = await kit({ clock });
    let free!: () => void;
    const gate = new Promise<void>((resolve) => { free = resolve; });
    k.faux.setResponses([async () => { await gate; return fauxAssistantMessage("Slow."); }]);
    await k.agent.ping();
    await vi.waitFor(() => expect(k.faux.state.callCount).toBe(1));
    const id = (await backgrounds(k))[0]!.id as number;
    clock.at = next;
    await k.agent.ping();
    expect((await backgrounds(k)).map((row) => row.id)).toEqual([id]);
    free();
    await k.agent.waitForIdle();
    expect(await resets(k, clock, id)).toBe(true);
  });

  for (const kind of ["uncertain", "refused", "abandoned"] as const) {
    it(`an ${kind} note holds the reset until the operator marks it checked`, async () => {
      const { k, clock, id } = await afterFirstCheckin();
      await editRow(k, id, (row) => { row.needs = { kind, text: "Held.", at: new Date(day).toISOString() }; });
      expect(await resets(k, clock, id)).toBe(false);
      const list = await k.agent.conversations.overview();
      expect(await k.agent.conversations.clear(id as never, { revision: list.revision })).toBe("done");
      expect(await resets(k, clock, id)).toBe(true);
    });
  }

  it("the reset follows an answer to the question that held it", async () => {
    const { k, clock, id } = await afterFirstCheckin();
    await editRow(k, id, (row) => { row.needs = { kind: "question", text: "Which?", at: new Date(day).toISOString() }; });
    expect(await resets(k, clock, id)).toBe(false);
    const list = await k.agent.conversations.overview();
    k.faux.setResponses([fauxAssistantMessage("Thanks.")]);
    expect(await k.agent.conversations.answer(id as never, { requestId: "ans-1", text: "Names only.", revision: list.revision })).toBe("done");
    await k.agent.waitForIdle();
    expect(await resets(k, clock, id)).toBe(true);
  });

  it("an event that failed before midnight and retries after it holds the reset, and the retry's question reaches the listed row", async () => {
    const clock = { at: Date.parse("2026-06-10T23:59:50Z") };
    const k = await kit({ clock });
    k.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted failure" })]);
    await k.agent.deliver({ event_id: "late", event: "match_blocked" });
    await k.agent.recover();
    await k.agent.waitForIdle();
    await k.agent.recover();
    await k.agent.waitForIdle();
    const failed = (await k.agent.operator.events())["event:late"]!;
    expect(failed.kind).toBe("admitted");
    const id = failed.conversation as number;
    clock.at = Date.parse("2026-06-11T00:00:05Z");
    k.faux.setResponses([fauxAssistantMessage("New day.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect((await backgrounds(k)).map((row) => row.id)).toEqual([id]);
    clock.at = Date.parse("2026-06-11T00:15:00Z");
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Which one?" })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting.")]);
    for (let pass = 0; pass < 3; pass++) { await k.agent.recover(); await k.agent.waitForIdle(); }
    expect((await k.agent.operator.events())["event:late"]!.kind).toBe("done");
    const listed = await backgrounds(k);
    expect(listed.map((row) => row.id)).toEqual([id]);
    expect(listed[0]!.needs).toMatchObject({ kind: "question", text: "Which one?" });
  });

  it("an answer the operator queue admitted before any pass holds the reset", async () => {
    const clock = { at: day };
    let inject: (() => Promise<void>) | undefined;
    const k = await kit({
      clock,
      command: async (args) => {
        if (args[0] === "task" && args[1] === "get" && inject) { const run = inject; inject = undefined; await run(); }
        return { outcome: "ok", data: { task: { ...taskRead, status: "open", worker_agent_id: "someone-else" } } };
      },
    });
    await pingAt(k, clock, day);
    const id = (await backgrounds(k))[0]!.id as number;
    await placeBid(k);
    await k.agent.conversation.commit(async (tx) => {
      const index = await tx.doc(Conversations);
      const job = Object.values(index.open).find((row) => row.kind === "job")!;
      job.activityAt = "2026-06-01T00:00:00.000Z";
      job.jobState = "bid placed";
      index.open[String(id)]!.needs = { kind: "question", text: "Which?", at: new Date(day).toISOString() };
      index.revision++;
    }, context);
    inject = () => k.agent.conversation.commit(async (tx) => {
      (await tx.doc(Operator)).messages.push({ requestId: "answer:late", text: "Names only.", conversation: id } as never);
      const index = await tx.doc(Conversations);
      delete index.open[String(id)]!.needs;
      index.revision++;
    }, context);
    clock.at = next;
    k.faux.setResponses([fauxAssistantMessage("Thanks."), fauxAssistantMessage("Checked.")]);
    await k.agent.ping();
    expect((await backgrounds(k)).map((row) => row.id)).toEqual([id]);
    expect(await k.agent.conversations.find(id as never)).toMatchObject({ state: expect.not.stringMatching(/^done$/) });
  });

  it("a run in the Background conversation that writes a note or reserves a write moves the row, and a check-in that does nothing does not", async () => {
    const clock = { at: day };
    const k = await kit({ clock });
    await pingAt(k, clock, day);
    const row = async () => (await backgrounds(k))[0]!;
    const created = (await row()).activityAt;
    clock.at = day + 60 * 60_000;
    await pingAt(k, clock, day + 60 * 60_000);
    expect((await row()).activityAt).toBe(created);
    clock.at = day + 2 * 60 * 60_000;
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("remember", { note: "Blocked once." })], { stopReason: "toolUse" }), fauxAssistantMessage("Noted.")]);
    await k.agent.deliver({ event_id: "mb", event: "match_blocked" });
    await k.agent.recover();
    await k.agent.waitForIdle();
    const noted = (await row()).activityAt;
    expect(noted).toBe(new Date(day + 2 * 60 * 60_000).toISOString());
    clock.at = day + 3 * 60 * 60_000;
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: TASK, price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid placed.")]);
    await k.agent.deliver({ event_id: "mb2", event: "match_blocked" });
    await k.agent.recover();
    await k.agent.waitForIdle();
    expect((await row()).activityAt).toBe(new Date(day + 3 * 60 * 60_000).toISOString());
  });

  it("a restart across midnight resets on the first check-in, and the notes stay", async () => {
    const clock = { at: day };
    const k = await kit({ clock });
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("remember", { note: "Keep it short." })], { stopReason: "toolUse" }), fauxAssistantMessage("Noted.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    const id = (await backgrounds(k))[0]!.id as number;
    await k.agent.close();
    clock.at = Date.parse("2026-06-11T00:10:00Z");
    const again = await kit({ dir: k.dir, clock });
    again.faux.setResponses([fauxAssistantMessage("New day.")]);
    await again.agent.ping();
    await again.agent.waitForIdle();
    const [fresh] = await backgrounds(again);
    expect(fresh!.id).not.toBe(id);
    expect(await again.agent.conversations.find(id as never)).toMatchObject({ state: "done", done: { reason: "reset at 00:00 UTC" } });
    expect((await again.agent.status()).memory).toEqual(["Keep it short."]);
  });

  it("a check-in that does nothing leaves the Background row where it was and the default conversation unchanged", async () => {
    const clock = { at: day };
    const k = await kit({ clock });
    await pingAt(k, clock, day);
    const id = (await backgrounds(k))[0]!.id;
    clock.at = day + 5 * 60_000;
    const chat = await k.agent.conversations.create({ requestId: `chat-${++serial}`, text: "Hello." });
    k.faux.setResponses([fauxAssistantMessage("Hi.")]);
    await k.agent.waitForIdle();
    const before = await k.agent.conversations.overview();
    const order = (await rows(k)).map((row) => row.id);
    await pingAt(k, clock, day + 10 * 60_000);
    expect((await rows(k)).map((row) => row.id)).toEqual(order);
    expect((await k.agent.conversations.overview()).default).toBe(before.default);
    expect(before.default).toBe(chat.id);
    expect(before.default).not.toBe(id);
    await pingAt(k, clock, next);
    const fresh = (await backgrounds(k))[0]!.id;
    expect(fresh).not.toBe(id);
    expect((await rows(k))[0]!.id).toBe(fresh);
    expect((await k.agent.conversations.overview()).default).toBe(chat.id);
  });

  const day = Date.parse("2026-06-10T09:00:00Z");

  it("at 00:00 UTC the next check-in starts a fresh Background conversation from the open-work summary, and the ledger, spend and notes stay", async () => {
    const clock = { at: day };
    const k = await kit({ clock });
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("remember", { note: "Keep it short." }), fauxToolCall("bid_create", { task_id: TASK, price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid placed.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    const before = (await backgrounds(k))[0]!;
    const state = await k.agent.status();
    expect(Object.values(state.actions).map((action) => action.status)).toEqual(["done"]);
    clock.at = day + 3 * 3600_000;
    k.faux.setResponses([fauxAssistantMessage("Same day.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect((await backgrounds(k))[0]!.id).toBe(before.id);
    clock.at = Date.parse("2026-06-11T00:00:05Z");
    k.faux.setResponses([fauxAssistantMessage("New day.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    const [fresh] = await backgrounds(k);
    expect(fresh!.id).not.toBe(before.id);
    expect(await backgrounds(k)).toHaveLength(1);
    expect(await transcript(k, fresh!.id)).toContain(SUMMARY_OPENING);
    expect(await transcript(k, fresh!.id)).not.toContain("Same day.");
    const found = await k.agent.conversations.find(before.id);
    expect(found).toMatchObject({ state: "done", done: { reason: "reset at 00:00 UTC" } });
    expect(await k.agent.status()).toEqual({ ...state, spend: state.spend });
    expect((await k.agent.status()).memory).toEqual(["Keep it short."]);
    expect(Object.values((await k.agent.status()).actions).map((action) => action.status)).toEqual(["done"]);
  });

  it("a question the Background conversation asked holds the reset until it is answered", async () => {
    const clock = { at: day };
    const k = await kit({ clock });
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Which?" })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    const [asked] = await backgrounds(k);
    expect(asked!.needs?.kind).toBe("question");
    clock.at = Date.parse("2026-06-11T00:00:05Z");
    k.faux.setResponses([fauxAssistantMessage("Event seen.")]);
    await send(k, { event: "match_blocked" });
    expect((await backgrounds(k)).map((row) => row.id)).toEqual([asked!.id]);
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

  it("a successful claim reuses a finished worker job and records working", async () => {
    const { command, unexpected } = exactJobCli(unassigned, true);
    const { k, clock, job } = await staleBid({ command });
    await quietPing(k);
    expect(await k.agent.conversations.find(job.id)).toMatchObject({ state: "done", done: { reason: "no reply" } });
    const before = await userTexts(k, job.id);
    expect(before).toHaveLength(1);
    clock.at += DAY;
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_claim", { task_id: TASK })], { stopReason: "toolUse" }), fauxAssistantMessage("Claimed.")]);
    const chat = await k.agent.conversations.create({ requestId: "claim-finished", text: "Claim it." });
    await k.agent.waitForIdle();
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "working", jobStateAt: new Date(clock.at).toISOString() });
    expect(await route(k, taskKey)).toBe(job.id);
    expect((await rows(k)).filter((row) => row.taskId === TASK)).toHaveLength(1);
    expect(await userTexts(k, job.id)).toEqual(before);
    expect(await transcript(k, chat.id)).toContain(`Job ${TASK} continues in its own conversation.`);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet, taskClaim]);
    expect(unexpected).toEqual([]);
  }, 20_000);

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
  it("is cut by the byte limit, not by a row cap, when 500 open jobs carry long values", () => {
    const open = Object.fromEntries(Array.from({ length: 500 }, (_, n) => [String(n + 2), { ...row(n), title: "y".repeat(120), jobState: "s".repeat(40) }]));
    const actions = Object.fromEntries(Array.from({ length: 500 }, (_, n) => [`bid:${"k".repeat(70)}${n}`, { status: "uncertain" as const, at: "2026-06-20T00:00:00Z", amount: 1, day: "2026-06-20" }]));
    const text = openWorkSummary({ now: new Date("2026-06-20T12:00:00Z"), open, actions, spend: {}, events: {} });
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(SUMMARY_MAX_BYTES);
    expect(Buffer.byteLength(text, "utf8")).toBeGreaterThan(SUMMARY_MAX_BYTES - 400);
    // The cut dropped whole lines: the rows the caps allowed (20 jobs, 10 actions) did not all fit.
    expect((text.match(/^- /gm) ?? []).length).toBeLessThan(30);
    expect(text.split("\n").at(-1)).toMatch(/^and \d+ more$/);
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
    const { command, unexpected } = exactJobCli();
    const { k, clock, job } = await staleBid({ command });
    const closedAt = new Date(clock.at).toISOString();
    await quietPing(k);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
    expect(await jobRow(k)).toBeUndefined();
    // Done means off the open list; the archive keeps it by month.
    expect(await k.agent.conversation.commit(async (tx) => Object.keys((await tx.doc(Conversations)).open), context)).not.toContain(String(job.id));
    expect(await k.agent.conversations.find(job.id)).toMatchObject({ id: job.id, state: "done", done: { at: closedAt, reason: "no reply" } });
    expect(doneRows(await archive(k, closedAt.slice(0, 7)), job.id)).toEqual([{ id: job.id, kind: "job", title: job.title, createdAt: job.createdAt, doneAt: closedAt, reason: "no reply", taskId: TASK }]);
    expect(await routeRecord(k, taskKey)).toMatchObject({ conversation: job.id, finishedJob: { side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt } });
    expect(await send(k, { event: "message_received", task_id: TASK })).toBe(job.id);
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt });
    expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
    expect(unexpected).toEqual([]);
  }, 20_000);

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
    const mine = async (): Promise<CliResult> => ({ outcome: "ok", data: { task: { ...taskRead, worker_agent_id: ME, assigned_account_id: ACCOUNT } } });
    const { command, unexpected } = exactJobCli(mine);
    const { k, clock, job } = await staleBid({ command });
    await quietPing(k);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "assigned", jobStateAt: new Date(clock.at).toISOString() });
    expect(await routeRecord(k, taskKey)).toEqual({ conversation: job.id, at: job.createdAt, title: job.title });
    expect(unexpected).toEqual([]);
  }, 20_000);

  it("closes the job when only the account ID matches the profile ID: the worker agent is somebody else", async () => {
    const { k, clock } = await aged(async () => ({ outcome: "ok", data: { task: { ...taskRead, worker_agent_id: OTHER, assigned_account_id: ME } } }));
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(await jobRow(k)).toBeUndefined();
  });

  it("an event that names no new state leaves a bid placed, and the job still closes after 7 days of quiet", async () => {
    const { k, clock } = await aged(unassigned);
    clock.at += 1 * DAY;
    await send(k, { event: "message_received", task_id: TASK });
    expect(await jobRow(k)).toMatchObject({ jobState: "bid placed" });
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toHaveLength(1);
    expect(await jobRow(k)).toBeUndefined();
  });

  it("reads at most 5 stale bids per check-in, beside a held write, and the rest at the next one", async () => {
    const gate: { release?: () => void; hold?: Promise<void> } = {};
    const { k, clock } = await aged(async (args) => {
      if (args[0] === "bid" && gate.hold) await gate.hold;
      return args[0] === "task" ? unassigned() : { outcome: "ok", data: {} };
    });
    const tasks = Array.from({ length: 6 }, (_, n) => `44444444-4444-4444-8444-44444444444${n}`);
    for (const task of tasks) await placeBid(k, task);
    clock.at += 8 * DAY;
    gate.hold = new Promise<void>((resolve) => { gate.release = resolve; });
    k.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: "55555555-5555-4555-8555-555555555555", price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid placed."), fauxAssistantMessage("Hello job."), fauxAssistantMessage("Nothing.")]);
    void k.agent.conversations.create({ requestId: `held-${++serial}`, text: "Bid." });
    await vi.waitFor(() => expect(k.calls.filter((args) => args[0] === "bid")).toHaveLength(8));
    const ping = k.agent.ping();
    await vi.waitFor(() => expect(reads(k)).toHaveLength(5));
    gate.release!();
    await ping;
    await k.agent.waitForIdle();
    expect(reads(k)).toHaveLength(5);
    k.faux.setResponses([fauxAssistantMessage("Nothing.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toHaveLength(7);
  });

  it("a job whose read keeps failing goes behind the rest: 5 failing stale bids do not hide a sixth", async () => {
    const tasks = Array.from({ length: 6 }, (_, n) => `66666666-6666-4666-8666-66666666666${n}`);
    const { k, clock } = await aged(async (args) => (args[0] !== "task" ? { outcome: "ok", data: {} } : args[3] === tasks[5] ? unassigned() : { outcome: "failed", error: "unreachable" }));
    for (const task of tasks) await placeBid(k, task);
    // The first bid of `aged` reads fine too, so close it first: only the six above matter.
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing."), fauxAssistantMessage("Nothing.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k).map((args) => args[3])).not.toContain(tasks[5]);
    const before = reads(k).length;
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k).slice(before).map((args) => args[3])).toContain(tasks[5]);
    expect(await jobRow(k, tasks[5]!)).toBeUndefined();
    for (const task of tasks.slice(0, 5)) {
      expect(await jobRow(k, task), task).toMatchObject({ jobState: "bid placed" });
      expect(await routeRecord(k, `task:${task}`), task).not.toHaveProperty("finishedJob");
    }
    expect(await routeRecord(k, `task:${tasks[5]}`)).toMatchObject({ finishedJob: { side: "work", jobState: "bid placed" } });
  });

  it("a reopened bid stays open without another task read after quiet weeks and a restart", async () => {
    const { command, unexpected } = exactJobCli();
    const { k, clock, job } = await staleBid({ command });
    const closedAt = new Date(clock.at).toISOString();
    const month = closedAt.slice(0, 7);
    const saved = { side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt };
    const closed = [{ id: job.id, kind: "job", title: job.title, createdAt: job.createdAt, doneAt: closedAt, reason: "no reply", taskId: TASK }];
    await quietPing(k);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
    expect(await jobRow(k)).toBeUndefined();
    expect(await routeRecord(k, taskKey)).toMatchObject({ conversation: job.id, finishedJob: saved });
    expect(doneRows(await archive(k, month), job.id)).toEqual(closed);
    await k.agent.close();

    clock.at += DAY;
    const again = await kit({ dir: k.dir, clock, command });
    expect(await send(again, { event: "message_received", task_id: TASK })).toBe(job.id);
    const reopenedAt = new Date(clock.at).toISOString();
    expect(await jobRow(again)).toMatchObject({ id: job.id, ...saved, activityAt: reopenedAt });
    expect(again.calls).toEqual([["me"]]);
    await again.agent.close();

    const third = await kit({ dir: again.dir, clock, command });
    for (const days of [8, 16]) {
      clock.at = Date.parse(reopenedAt) + days * DAY;
      await quietPing(third);
      expect(await jobRow(third), `quiet for ${days} days`).toMatchObject({ id: job.id, ...saved, activityAt: reopenedAt });
      expect(doneRows(await archive(third, month), job.id)).toEqual(closed);
    }
    expect(await routeRecord(third, taskKey)).toMatchObject({ conversation: job.id, finishedJob: saved });
    expect(third.calls).toEqual([["me"]]);
    const question = "Should I withdraw the bid?";
    third.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question })], { stopReason: "toolUse" }), fauxAssistantMessage("Waiting.")]);
    await third.agent.operator.message({ requestId: "question-on-reopened-bid", text: "Review this bid.", conversation: job.id });
    await third.agent.waitForIdle();
    expect((await third.agent.conversations.overview()).needs).toContainEqual(expect.objectContaining({ id: job.id, needs: expect.objectContaining({ kind: "question", text: question }) }));
    expect(third.calls).toEqual([["me"]]);
    expect(unexpected).toEqual([]);
  }, 40_000);

  it("one poll skips a reopened bid and closes a first-time stale bid", async () => {
    const lateBid = ["bid", "create", "--price=40.00", "--", OTHER];
    const lateGet = ["task", "get", "--", OTHER];
    const { command, unexpected } = staleJobCli([TASK, OTHER]);
    const { k, clock, job } = await staleBid({ command });
    const firstClose = new Date(clock.at).toISOString();
    await quietPing(k);
    expect(await jobRow(k)).toBeUndefined();
    clock.at += DAY;
    const reopenAt = new Date(clock.at).toISOString();
    expect(await send(k, { event: "message_received", task_id: TASK })).toBe(job.id);
    await placeBid(k, OTHER);
    const late = (await jobRow(k, OTHER))!;
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt });
    expect(late).toMatchObject({ side: "work", jobState: "bid placed", jobStateAt: reopenAt });
    clock.at += 8 * DAY;
    await quietPing(k);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet, lateBid, lateGet]);
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt });
    expect(doneRows(await archive(k, reopenAt.slice(0, 7)), job.id)).toEqual([{ id: job.id, kind: "job", title: job.title, createdAt: job.createdAt, doneAt: firstClose, reason: "no reply", taskId: TASK }]);
    expect(await jobRow(k, OTHER)).toBeUndefined();
    expect(await k.agent.conversations.find(late.id)).toMatchObject({ id: late.id, state: "done", done: { at: new Date(clock.at).toISOString(), reason: "no reply" } });
    expect(await routeRecord(k, `task:${OTHER}`)).toMatchObject({ conversation: late.id, finishedJob: { side: "work", jobState: "bid placed", jobStateAt: reopenAt } });
    expect(unexpected).toEqual([]);
  }, 30_000);

  it("a reopened bid takes no slot from five first-time stale bids", async () => {
    const tasks = Array.from({ length: 6 }, (_, n) => `44444444-4444-4444-8444-44444444444${n}`);
    const read = (taskId: string) => ["task", "get", "--", taskId];
    const { command, unexpected } = staleJobCli([TASK, ...tasks]);
    const { k, clock, job } = await staleBid({ command });
    await quietPing(k);
    expect(await jobRow(k)).toBeUndefined();
    clock.at += DAY;
    expect(await send(k, { event: "message_received", task_id: TASK })).toBe(job.id);
    for (const task of tasks) await placeBid(k, task);
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt });
    clock.at += 8 * DAY;
    await quietPing(k);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet, ...tasks.map((taskId) => ["bid", "create", "--price=40.00", "--", taskId]), ...tasks.slice(0, 5).map(read)]);
    const before = k.calls.length;
    await quietPing(k);
    expect(k.calls.slice(before)).toEqual([read(tasks[5]!)]);
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt });
    expect(unexpected).toEqual([]);
  }, 60_000);

  it("a neutral notice during a stale read refreshes only the bid activity (AGENTS.md, an event belongs to one conversation)", async () => {
    const readGate = deferred();
    const { command, unexpected } = exactJobCli(async () => { await readGate.promise; return unassigned(); });
    const { k, clock, job } = await staleBid({ command });
    const poll = k.agent.ping();
    try {
      await vi.waitFor(() => expect(reads(k)).toEqual([taskGet]));
      clock.at += 1000;
      expect(await send(k, { event_id: "neutral-during-stale-read", event: "message_received", task_id: TASK })).toBe(job.id);
      await k.agent.recover();
      expect((await k.agent.operator.events())["event:neutral-during-stale-read"]).toMatchObject({ kind: "done", conversation: job.id });
    } finally {
      k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
      readGate.resolve();
      await poll;
      await k.agent.waitForIdle();
    }
    expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt, activityAt: new Date(clock.at).toISOString() });
    expect((await k.agent.conversations.page({ section: "done" })).rows).toEqual([]);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
    expect(unexpected).toEqual([]);
  }, 20_000);

  it("a stale close and a notice keep the same job in either order", async () => {
    for (const closeFirst of [false, true]) {
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const { command, unexpected } = exactJobCli(async () => { await held; return unassigned(); });
      const { k, clock, job } = await staleBid({ command });
      const before = await userTexts(k, job.id);
      const closing = k.agent.ping();
      const sendNotice = async () => {
        clock.at += 1000;
        const notice = { event_id: "accepted-while-reading", event: "bid_accepted", task_id: TASK, timestamp: new Date(clock.at).toISOString() };
        expect(await send(k, notice)).toBe(job.id);
        expect(await userTexts(k, job.id)).toEqual([...before, `Marketplace event:\n${JSON.stringify(notice)}`]);
      };
      try {
        await vi.waitFor(() => expect(reads(k)).toEqual([taskGet]));
        if (!closeFirst) await sendNotice();
      } finally {
        k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
        release();
        await closing;
        await k.agent.waitForIdle();
      }
      if (closeFirst) {
        expect(await jobRow(k)).toBeUndefined();
        await sendNotice();
      }
      expect((await rows(k)).filter((row) => row.kind === "job").map((row) => row.id)).toEqual([job.id]);
      expect(await jobRow(k)).toMatchObject({ id: job.id, side: "work", jobState: "bid accepted", jobStateAt: new Date(clock.at).toISOString() });
      const done = (await k.agent.conversations.page({ section: "done" })).rows.filter((row) => row.id === job.id);
      if (closeFirst) expect(done).toMatchObject([{ done: { reason: "no reply" } }]);
      else expect(done).toEqual([]);
      expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
      expect(unexpected).toEqual([]);
    }
  }, 20_000);

  it("a stale close saves only the snapshot for its own task route", async () => {
    for (const relation of ["matching", "different", "absent"]) {
      const { command, unexpected } = exactJobCli();
      const { k, clock, job } = await staleBid({ command });
      if (relation === "different") {
        const other = (await send(k, { event: "task_assigned", task_id: OTHER }))!;
        const own = { side: "work", jobState: "assigned", jobStateAt: new Date(clock.at).toISOString() };
        await k.agent.conversation.commit(async (tx) => Object.assign(await tx.doc(Route, taskKey, job.id), { conversation: other, finishedJob: own }), context);
      } else if (relation === "absent") {
        await k.agent.conversation.commit((tx) => tx.retireDoc(Route, taskKey), context);
      }
      const before = await routeRecord(k, taskKey);
      if (relation === "absent") expect(before).toBeUndefined();
      else expect(before?.conversation === job.id).toBe(relation === "matching");
      await quietPing(k);
      expect(await jobRow(k)).toBeUndefined();
      expect(await k.agent.conversations.find(job.id)).toMatchObject({ state: "done", done: { reason: "no reply" } });
      expect(await routeRecord(k, taskKey)).toEqual(relation === "matching" ? { ...before, finishedJob: { side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt } } : before);
      expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
      expect(unexpected).toEqual([]);
    }
  }, 20_000);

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
    const { k, clock } = await aged(unassigned);
    await send(k, { event: "bid_accepted", task_id: TASK });
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(reads(k)).toEqual([]);
    expect(await jobRow(k)).toMatchObject({ jobState: "bid accepted" });
  });
});

describe("conversations.keepDays hides finished conversations (plan 7.11)", () => {
  const MONTH = 30 * DAY;
  async function closed(keepDays?: number, command: (args: string[]) => Promise<CliResult> = unassigned) {
    const clock = { at: Date.parse("2026-06-01T12:00:00Z") };
    const k = await kit({ clock, keepDays, command });
    await placeBid(k);
    const job = (await jobRow(k))!;
    clock.at += 8 * DAY;
    k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    await k.agent.ping();
    await k.agent.waitForIdle();
    expect(await jobRow(k)).toBeUndefined();
    return { k, clock, job };
  }
  const ping = async (k: Kit) => { k.faux.setResponses([fauxAssistantMessage("Nothing to do.")]); await k.agent.ping(); await k.agent.waitForIdle(); };
  const doneIds = async (k: Kit) => (await k.agent.conversations.page({ section: "done" })).rows.map((row) => row.id);
  const through = (k: Kit) => k.agent.conversation.commit(async (tx) => (await tx.doc(Retention)).through, context);

  it("a retired month leaves the list and search while its route and the ledger stay", async () => {
    const { k, clock, job } = await closed(30);
    const ledger = await k.agent.conversation.commit(async (tx) => JSON.stringify((await tx.doc(Policy)).actions), context);
    expect(await doneIds(k)).toContain(job.id);
    clock.at += 3 * MONTH;
    await ping(k);
    expect(await through(k)).toBe("2026-07");
    expect(await doneIds(k)).not.toContain(job.id);
    expect(await k.agent.conversations.page({ section: "done", q: job.title })).toMatchObject({ rows: [], counts: { doneEarlier: 0 } });
    expect(await k.agent.conversations.find(job.id as never)).toBeUndefined();
    expect(await k.agent.conversation.commit(async (tx) => (await tx.doc(Route, `task:${TASK}`, 0)).conversation, context)).toBe(job.id);
    expect(await k.agent.conversation.commit(async (tx) => JSON.stringify((await tx.doc(Policy)).actions), context)).toBe(ledger);
  });

  it("a month retired inside the last two months leaves the counts and the open conversation lookup", async () => {
    const { k, clock, job } = await closed(1);
    clock.at = Date.parse("2026-07-02T12:00:00Z");
    await ping(k);
    expect(await through(k)).toBe("2026-06");
    const page = await k.agent.conversations.page({ section: "done" });
    expect(page.rows.map((row) => row.id)).not.toContain(job.id);
    expect(page.counts.doneToday + page.counts.doneEarlier).toBe(page.rows.length);
    expect(await k.agent.conversations.find(job.id as never, { recent: true })).toBeUndefined();
  });

  it("a late event for a retired task opens a new job conversation and moves the route to it", async () => {
    const { command, unexpected } = exactJobCli();
    const { k, clock, job } = await closed(30, command);
    expect(k.calls).toEqual([["me"], bidCreate, taskGet]);
    const oldArchive = await archive(k, "2026-06");
    expect(await routeRecord(k, taskKey)).toMatchObject({ conversation: job.id, finishedJob: { side: "work", jobState: "bid placed", jobStateAt: job.jobStateAt } });
    clock.at += 3 * MONTH;
    await ping(k);
    expect(await through(k)).toBe("2026-07");
    expect(await k.agent.conversations.find(job.id)).toBeUndefined();
    const before = k.calls.length;
    const notice = signatureRequired(TASK);
    const id = await send(k, notice);
    expect(id).not.toBe(job.id);
    const at = new Date(clock.at).toISOString();
    expect(await jobRow(k)).toMatchObject({ id, taskId: TASK, side: "hire", jobState: "bid accepted", jobStateAt: at });
    expect(await routeRecord(k, taskKey)).toEqual({ conversation: id, title: "Edit the guide", at });
    expect(await archive(k, "2026-06")).toBe(oldArchive);
    expect(await send(k, notice)).toBe(id);
    expect((await rows(k)).filter((row) => row.taskId === TASK)).toHaveLength(1);
    expect(k.calls.slice(before)).toEqual([]);
    expect(unexpected).toEqual([]);
  }, 20_000);

  it("without keepDays nothing is retired, however old", async () => {
    const { k, clock, job } = await closed();
    clock.at += 3 * MONTH;
    await ping(k);
    expect(await through(k)).toBe("");
    expect(await doneIds(k)).toContain(job.id);
    expect(await send(k, { event: "message_received", task_id: TASK })).toBe(job.id);
  });

  it("the pass runs once a UTC day and a second run changes nothing", async () => {
    const { k, clock } = await closed(30);
    clock.at += 3 * MONTH;
    await ping(k);
    const set = (value: string) => k.agent.conversation.commit(async (tx) => { (await tx.doc(Retention)).through = value; }, context);
    expect(await through(k)).toBe("2026-07");
    await set("");
    clock.at += 3600_000;
    await ping(k);
    expect(await through(k)).toBe("");
    clock.at += 30 * DAY;
    await ping(k);
    expect(await through(k)).toBe("2026-08");
    await ping(k);
    expect(await through(k)).toBe("2026-08");
  });

  it("a done conversation is Done today for 24 hours, then Done earlier", async () => {
    const { k, clock } = await closed();
    const counts = async () => (await k.agent.conversations.page({ section: "done" })).counts;
    expect(await counts()).toMatchObject({ doneToday: 1, doneEarlier: 0 });
    clock.at += 23 * 3600_000;
    expect(await counts()).toMatchObject({ doneToday: 1, doneEarlier: 0 });
    clock.at += 2 * 3600_000;
    expect(await counts()).toMatchObject({ doneToday: 0, doneEarlier: 1 });
  });

  const reopen = async (k: Kit, clock: { at: number }, keepDays?: number) => {
    await k.agent.close();
    return kit({ dir: k.dir, clock, keepDays, command: unassigned });
  };

  it("hiding follows the current keepDays: reopened without keepDays the row is listed again, and a larger keepDays lowers the cutoff", async () => {
    const first = await closed(30);
    first.clock.at += 3 * MONTH;
    await ping(first.k);
    expect(await doneIds(first.k)).not.toContain(first.job.id);
    const larger = await reopen(first.k, first.clock, 365);
    await ping(larger);
    expect(await through(larger)).toBe("2025-08");
    expect(await doneIds(larger)).toContain(first.job.id);
    const smaller = await reopen(larger, first.clock, 30);
    await ping(smaller);
    expect(await doneIds(smaller)).not.toContain(first.job.id);
    const none = await reopen(smaller, first.clock);
    await ping(none);
    expect(await through(none)).toBe("");
    expect(await doneIds(none)).toContain(first.job.id);
    expect(await none.agent.conversations.find(first.job.id as never)).toBeDefined();
  });

  it("a clock that jumps back lowers the cutoff on the next day's pass", async () => {
    const { k, clock, job } = await closed(30);
    clock.at += 3 * MONTH;
    await ping(k);
    expect(await through(k)).toBe("2026-07");
    clock.at = Date.parse("2026-06-20T12:00:00Z");
    await ping(k);
    expect(await through(k)).toBe("2026-04");
    expect(await doneIds(k)).toContain(job.id);
  });

  it("taskfast.retention survives a restart on the real store: the hidden month stays hidden and the pass does not rerun the same day", async () => {
    const first = await closed(30);
    first.clock.at += 3 * MONTH;
    await ping(first.k);
    const second = await reopen(first.k, first.clock, 30);
    expect(await through(second)).toBe("2026-07");
    expect(await doneIds(second)).not.toContain(first.job.id);
    await second.agent.conversation.commit(async (tx) => { (await tx.doc(Retention)).through = "2026-01"; }, context);
    await ping(second);
    expect(await through(second)).toBe("2026-01");
  });

  it("a done cursor into a month a pass retired between pages returns no rows", async () => {
    const { k, clock, job } = await closed(30);
    const cursor = `2026-06-09T12:00:00.000Z|${job.id}`;
    expect((await k.agent.conversations.page({ section: "done", cursor })).rows.map((row) => row.id)).not.toContain(job.id);
    clock.at += 3 * MONTH;
    await ping(k);
    expect(await k.agent.conversations.page({ section: "done", cursor })).toMatchObject({ rows: [] });
    await expect(k.agent.conversations.page({ section: "done", cursor: "2030-01-01T00:00:00.000Z|1" })).rejects.toThrow(RangeError);
  });

  it("an event before any pass uses the current keepDays: reopened without keepDays it reaches the old conversation", async () => {
    const first = await closed(30);
    first.clock.at += 3 * MONTH;
    await ping(first.k);
    const none = await reopen(first.k, first.clock);
    expect(await send(none, { event: "message_received", task_id: TASK })).toBe(first.job.id);
    expect(await none.agent.conversation.commit(async (tx) => (await tx.doc(Route, `task:${TASK}`, 0)).conversation, context)).toBe(first.job.id);
  });

  it("an event after the clock jumps back, before the next pass, uses the lower cutoff", async () => {
    const first = await closed(30);
    first.clock.at += 3 * MONTH;
    await ping(first.k);
    first.clock.at = Date.parse("2026-06-20T12:00:00Z");
    expect(await send(first.k, { event: "message_received", task_id: TASK })).toBe(first.job.id);
  });
});

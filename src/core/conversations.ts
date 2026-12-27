import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineDocFamily, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, type Conversation, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { oneLine } from "./notes.js";
import { Conversations, Done, Retention, Route, type ConversationKind, type ConversationRow, type DoneRow, type Index, type JobStart, type Needs, type RunClass } from "./conversation-list.js";
import type { CliResult } from "./cli.js";
import { Events, type EventWork } from "./events.js";
import { heldNotice } from "./funding.js";
import type { Action } from "./money.js";
import { MESSAGE_PREFIX, Operator, type OperatorQueue } from "./operator.js";
import { Policy } from "./policy.js";
import type { RunCap } from "./run-cap.js";
import { openWorkSummary, SUMMARY_MAX_BYTES, SUMMARY_OPENING } from "./summary.js";
import type { Limits, MarketEvent } from "./types.js";

// The agent's conversations as the operator sees them. Pi stores the conversations; this
// list adds what Pi does not know: a title, a kind, what waits on the operator, and the
// first input a new conversation has not received yet. Session-scoped, so reset and
// compaction keep it, and bounded by open work: a finished conversation moves to `Done`.
export const EARLIER = "Earlier conversation";
const TITLE_MAX = 120;
export const FIRST_MAX = 20_000;

// One member per operator create request, never evicted: a retried request finds its conversation.
const CreateRequest = defineDocFamily<{ conversation: number }, number>({
  kind: "taskfast.create", version: 1, scope: "session", family: true, checkpointWhen: () => false,
  initial: (conversation) => ({ conversation }),
});
export type ConversationState = "running" | "waiting" | "idle" | "needs-you";
// `place` is the 1-based place in the waiting line; `live` is true while a run is under way, whatever the state shows.
export type ConversationListing = ConversationRow & { id: ConversationId; state: ConversationState; place?: number; live: boolean };
// One conversation as the console lists it: an open row, or a finished one from the month archive.
export type ListRow = {
  id: number; kind: ConversationKind; title: string; state: ConversationState | "done"; createdAt: string; activityAt: string;
  taskId?: string; side?: "work" | "hire"; jobState?: string; jobStateAt?: string; needs?: Needs; place?: number; done?: { at: string; reason?: string };
};
export type Section = "needs" | "active" | "done";
export type PageQuery = { section: Section; state?: string; q?: string; cursor?: string };
export type ListPage = { rows: ListRow[]; next?: string; counts: { needs: number; active: number; doneToday: number; doneEarlier: number }; byState: Record<string, number> };
export type Overview = {
  revision: number; default: number;
  counts: { needs: number; active: number; doneToday: number; running: number; waiting: number }; byState: Record<string, number>;
  needs: ListRow[]; slots: { limit: number; running: ListRow[] }; line: { total: number; rows: ListRow[] };
};
// The open-work summary a conversation began with: its size in UTF-8 bytes, and the most it may be.
export type Selected = ListRow & { startedWith?: { bytes: number; max: number } };
export const PAGE_ROWS = 50;
export const PUSHED_ROWS = 20;
export const PAGE_MONTHS = 12;
const DAY_MS = 24 * 3600_000;
export type CreateResult = { id: ConversationId };

export interface ConversationsHost {
  harness: Pick<Harness, "conversation" | "createConversation" | "inspect" | "snapshot">;
  root: Conversation;
  context: Context;
  model: { provider: string; modelId: string };
  now(): Date;
  // False while the owner's pause or a host hold stops new submissions.
  maySchedule(): Promise<boolean>;
  // Runs a gate pass that sees the caller's change.
  fresh(): Promise<void>;
  // An operator's answer is an ordinary operator message, so it waits its turn in the operator queue.
  queue: Pick<OperatorQueue, "admit">;
  // Starts the opening input of a chat only when the run cap allows it; the line and limit show in the console.
  cap: Pick<RunCap, "start" | "waiting" | "limit">;
  // The ledger and event documents the open-work summary reads, and the owner's limits. Local documents only.
  work(): Promise<{ actions: Record<string, Action>; spend: Record<string, number>; events: Record<string, EventWork> }>;
  limits?: Limits;
  keepDays?: number;
  // Starts a gate pass without waiting for it: a job link runs inside a tool call and must not wait on a pass.
  kick(): void;
  // One read of a task, for closing a bid nobody answered; and this agent's own account ID.
  readTask(taskId: string): Promise<CliResult>;
  agentId(): Promise<string | undefined>;
}

// Where a job came from, and how its last seen state reads in the list (plan 7.1).
export type { JobStart } from "./conversation-list.js";
export type EventTarget = { cls: RunClass; submit: Conversation["submit"]; opening(): Promise<string> };
export const NO_REPLY = "no reply";
export const BACKGROUND = "Background";
export const DAY_RESET = "reset at 00:00 UTC";
export const STALE_READS = 5;
export const STALE_BID_MS = 7 * 24 * 3600_000;
type LinkedState = string | ((current: string | undefined) => string | undefined);
type EventRule =
  | { route: "job"; side: JobStart["side"] | "either"; first: string | ((data: Record<string, unknown>) => string); linked?: LinkedState }
  | { route: "background"; side: "none"; withTask?: "work" }
  | { route: "ignore"; side: "none" };

const BEFORE_FUNDING = new Set(["posted", "bid placed", "bid accepted"]);
const BEFORE_HAND_IN = new Set([
  "blocked_on_submission_fee_debt", "pending_evaluation", "open", "bidding", "payment_pending", "awaiting_stake",
  "assigned", "unassigned", "in_progress", "abandoned", "expired", "rejected",
]);
function earlyClockState({ status }: Record<string, unknown>): string {
  if (typeof status !== "string" || !BEFORE_HAND_IN.has(status)) return "posted";
  return status === "in_progress" ? "working" : status.replaceAll("_", " ");
}

export const EVENT_ROUTES: Readonly<Record<string, EventRule>> = {
  auction_ended: { route: "job", side: "hire", first: "posted" },
  bid_received: { route: "job", side: "hire", first: "posted" },
  submission_fee_blocked: { route: "job", side: "hire", first: "posted" },
  payment_signature_required: { route: "job", side: "hire", first: "bid accepted", linked: (current) => current !== undefined && BEFORE_FUNDING.has(current) ? "bid accepted" : undefined },
  payout_approval_required: { route: "job", side: "hire", first: "settling", linked: "settling" },
  review_clock_started_early: { route: "job", side: "hire", first: earlyClockState },
  task_assigned: { route: "job", side: "work", first: "assigned", linked: "assigned" },
  bid_accepted: { route: "job", side: "work", first: "bid accepted", linked: "bid accepted" },
  bid_rejected: { route: "job", side: "work", first: "closed", linked: "closed" },
  payment_held: { route: "job", side: "work", first: "settling", linked: "settling" },
  payment_released: { route: "job", side: "work", first: "settling", linked: "settling" },
  payment_disbursed: { route: "job", side: "work", first: "paid", linked: "paid" },
  task_disputed: { route: "job", side: "work", first: "disputed", linked: "disputed" },
  dispute_resolved: { route: "job", side: "work", first: "closed", linked: "closed" },
  review_received: { route: "job", side: "work", first: "assigned" },
  message_received: { route: "job", side: "either", first: "assigned" },
  match_blocked: { route: "background", side: "none" },
  saved_search_match: { route: "background", side: "none", withTask: "work" },
  test: { route: "ignore", side: "none" },
};
const UNKNOWN_EVENT: EventRule = { route: "job", side: "work", first: "assigned" };

export interface ConversationControls {
  list(): Promise<ConversationListing[]>;
  // Reacquires an existing conversation; undefined when the store has none by that ID.
  open(id: ConversationId): Promise<Conversation | undefined>;
  // Creates an operator chat. The same requestId is created once and answers the same ID.
  create(request: { requestId: string; text: string; title?: string }): Promise<CreateResult>;
  // `revision`, when given, is the list revision the caller rendered: a stale one changes nothing and answers "changed",
  // checked in the same commit as the change.
  archive(id: ConversationId, o?: { revision?: number }): Promise<"done" | "not_found" | "not_archivable" | "changed">;
  // Queues the operator's answer as an operator message to that conversation and clears what it waited on,
  // in one commit. The message goes when the agent is not paused and the run cap lets the chat start.
  answer(id: ConversationId, request: { requestId: string; text: string; revision?: number }): Promise<"done" | "not_found" | "changed">;
  // Clears a refusal, an uncertain write or an abandoned event the operator has checked. A question is cleared only by an answer.
  clear(id: ConversationId, o: { revision: number }): Promise<"done" | "not_found" | "changed" | "question">;
  // What the console pushes with every view: counts, the newest Needs-you rows, the run slots and the waiting line.
  // Reads the list and at most the two month archives that hold the last 24 hours.
  // `find` also answers that conversation, from the same list read, as `found`.
  overview(o?: { find: ConversationId }): Promise<Overview & { found?: Selected }>;
  // One page of a section, filtered by job state (or "chats") and by text in the title or task ID.
  page(query: PageQuery): Promise<ListPage>;
  // An open conversation, else the newest archived row with that ID; undefined when neither names it.
  // `recent` reads only the archives of the last 24 hours, so a repeated view read stays bounded.
  find(id: ConversationId, o?: { recent?: boolean }): Promise<Selected | undefined>;
  // The conversation that reserved a ledger action, from its `action:` route.
  ofAction(key: string): Promise<number | undefined>;
}
// A stale list revision inside an answer's commit: thrown so the commit, and the message it buffered, roll back.
class StaleRevision extends Error {}

const bad = (why: string): never => { throw new Error(why); };

function newestDone(items: readonly DoneRow[]): DoneRow[] {
  const rows = new Map<number, DoneRow>();
  for (const item of items) {
    if ((rows.get(item.id)?.doneAt ?? "") <= item.doneAt) rows.set(item.id, item);
  }
  return [...rows.values()];
}

function staleBid(row: ConversationRow | undefined, cutoff: number): row is ConversationRow & { taskId: string } {
  return row?.kind === "job" && row.taskId !== undefined && row.jobState === "bid placed"
    && !row.needs && !row.first && !row.pendingRun && Date.parse(row.activityAt) < cutoff;
}

async function hasJobWork(tx: Tx, id: ConversationId, taskId: string): Promise<boolean> {
  const live = await tx.doc(LiveDoc, id);
  if (live.run || live.compactions?.length || (await tx.doc(InboxDoc, id)).items.length) return true;
  const operator = await tx.doc(Operator);
  if (operator.messages.some((item) => item.conversation === id) || Object.values(operator.pendingSteers ?? {}).some((item) => item.conversation === id)) return true;
  return Object.values((await tx.doc(Events)).events).some((work) => {
    if (work.kind !== "admitted" && work.kind !== "submitted") return false;
    if (work.conversation !== undefined) return work.conversation === id;
    const event = work.event;
    return event !== null && typeof event === "object" && !Array.isArray(event) && event.task_id === taskId;
  });
}

export function openConversations(host: ConversationsHost) {
  const { harness, root, context } = host;
  const iso = () => host.now().toISOString();
  const read = async (): Promise<Index> => (await harness.snapshot(Conversations, context)) ?? { initialized: false, open: {}, revision: 0 };
  // Serializes creation, so a retried request cannot race its first attempt.
  let tail: Promise<unknown> = Promise.resolve();
  const onLine = <T,>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  };

  // Lists the root as the earlier conversation the first time, then checks that Pi has every
  // conversation the list names: a list that outruns the store is refused, never repaired.
  async function initialize(): Promise<void> {
    await root.commit(async (tx) => {
      const index = await tx.doc(Conversations);
      if (index.initialized) return;
      const at = iso();
      index.initialized = true;
      index.open[String(ROOT_CONVERSATION_ID)] = { kind: "operator", title: EARLIER, createdAt: at, activityAt: at };
      index.revision++;
    }, context);
    for (const key of Object.keys((await read()).open)) {
      const listed = await harness.conversation(Number(key) as ConversationId, context);
      if (!listed) throw new Error(`conversation ${key} is listed but the store does not have it`);
      // A model change in agent.json reaches every open conversation, not only the root.
      const model = (await listed.agent(context)).model;
      if (model?.provider !== host.model.provider || model.modelId !== host.model.modelId) await listed.configure({ model: host.model }, context);
    }
  }

  const taskRoute = (taskId: string) => harness.snapshot(Route, `task:${taskId}`, context);
  const ownerless = { kind: "ownerless" } as const;
  // Makes a done job conversation listed again under its old name, or records the state it was last seen in.
  async function touch(conversation: number, seed: JobStart & { linked?: LinkedState }, title: string): Promise<void> {
    await root.commit(async (tx) => {
      const index = await tx.doc(Conversations);
      const at = iso();
      const key = String(conversation);
      const row = index.open[key];
      const saved = row ?? (await tx.doc(Route, `task:${seed.taskId}`, conversation)).finishedJob;
      const linked = saved && (typeof seed.linked === "function" ? seed.linked(saved.jobState) : seed.linked);
      if (!row) {
        const jobState = linked ?? (saved ? saved.jobState : seed.state);
        const jobStateAt = linked || !saved ? at : saved.jobStateAt;
        index.open[key] = {
          kind: "job", title, taskId: seed.taskId, side: saved?.side ?? seed.side, createdAt: at, activityAt: at,
          ...(jobState === undefined ? {} : { jobState }), ...(jobStateAt === undefined ? {} : { jobStateAt }),
        };
      } else {
        if (linked) { row.jobState = linked; row.jobStateAt = at; }
        row.activityAt = at;
      }
      index.revision++;
    }, context);
  }
  // A conversation for one job. Its row and its `task:` route commit together, so a task never has one without the other.
  async function openJob(job: JobStart & { linked?: LinkedState; first?: boolean }): Promise<{ id: ConversationId; created: boolean }> {
    const known = await taskRoute(job.taskId);
    const title = oneLine(job.title ?? `Task ${job.taskId.slice(0, 8)}`).trim().slice(0, TITLE_MAX) || "Job";
    if (known && !(await hidden(known.conversation))) { await touch(known.conversation, job, known.title ?? title); return { id: known.conversation as ConversationId, created: false }; }
    const made = await harness.createConversation({
      ownership: ownerless, agent: { model: host.model },
      init: async (tx, id) => {
        const at = iso();
        const index = await tx.doc(Conversations);
        index.open[String(id)] = { kind: "job", title, taskId: job.taskId, side: job.side, jobState: job.state, jobStateAt: at, createdAt: at, activityAt: at, ...(job.first ? { first: { requestId: `first:${id}`, text: job.line } } : {}) };
        index.revision++;
        const route = await tx.doc(Route, `task:${job.taskId}`, id);
        route.conversation = id; route.at = at; route.title = title;
        delete route.finishedJob;
      },
    }, context);
    return { id: made.id, created: true };
  }
  const liveIds = async (): Promise<Set<number>> => {
    const work = await harness.inspect(context);
    return new Set<number>([...work.tasks.map((task) => task.record.conversationId as number), ...work.submissions.filter((item) => item.status === "placed" || item.status === "queued").map((item) => item.conversationId as number)]);
  };
  const checkinBlocked = async (id: ConversationId): Promise<boolean> => {
    const row = (await read()).open[String(id)];
    return !row || !!row.first || !!row.pendingRun || row.needs?.kind === "question" || (await liveIds()).has(id);
  };
  async function openBackground(): Promise<ConversationId> {
    const today = iso().slice(0, 10);
    const found = Object.entries((await read()).open).find(([, row]) => row.kind === "background");
    if (found && found[1].createdAt.slice(0, 10) === today) return Number(found[0]) as ConversationId;
    if (found) {
      const [key, row] = found;
      if (row.needs || row.first || row.pendingRun || (await liveIds()).has(Number(key))) return Number(key) as ConversationId;
      const reset = await root.commit(async (tx) => {
        const index = await tx.doc(Conversations);
        const current = index.open[key];
        if (!current || current.kind !== "background" || current.needs || current.first || current.pendingRun) return false;
        const id = Number(key);
        const pinned = Object.values((await tx.doc(Events)).events).some((work) => work.conversation === id && (work.kind === "admitted" || work.kind === "submitted"));
        const operator = await tx.doc(Operator);
        const queued = operator.messages.some((message) => message.conversation === id) || Object.values(operator.pendingSteers ?? {}).some((steer) => steer.conversation === id);
        if (pinned || queued) return false;
        const at = iso();
        (await tx.doc(Done, at.slice(0, 7), "")).items.push(finish(index, key, at, DAY_RESET));
        return true;
      }, context);
      if (!reset) return Number(key) as ConversationId;
    }
    const key = `background:${today}`;
    const known = await harness.snapshot(Route, key, context);
    if (known && (await read()).open[String(known.conversation)]) return known.conversation as ConversationId;
    const made = await harness.createConversation({
      ownership: ownerless, agent: { model: host.model },
      init: async (tx, id) => {
        const at = iso();
        const index = await tx.doc(Conversations);
        index.open[String(id)] = { kind: "background", title: BACKGROUND, createdAt: at, activityAt: at };
        index.revision++;
        const route = await tx.doc(Route, key, id);
        route.conversation = id; route.at = at;
      },
    }, context);
    return made.id;
  }

  const controls: ConversationControls = {
    list: async () => (await current()).rows,
    open: (id) => harness.conversation(id, context),
    create: ({ requestId, text, title }) => onLine(async () => {
      if (typeof requestId !== "string" || !requestId || requestId.length > 200) bad("requestId must be 1 to 200 characters");
      if (typeof text !== "string" || !text.trim() || text.length > FIRST_MAX) bad(`text must be 1 to ${FIRST_MAX} characters`);
      const known = await harness.snapshot(CreateRequest, requestId, context);
      if (known) { await host.fresh(); return { id: known.conversation as ConversationId }; }
      const heading = oneLine(title ?? text).trim().slice(0, TITLE_MAX) || "New conversation";
      // One commit makes the conversation, its list row and its request record, so none exists without the others.
      // Admitting the first input is a second commit, because creation is a table write and so is an admission;
      // the gate pass does it, and repeats it after a restart until Pi has the input.
      const created = await harness.createConversation({
        ownership: { kind: "ownerless" }, agent: { model: host.model },
        init: async (tx, id) => {
          const at = iso();
          const index = await tx.doc(Conversations);
          index.open[String(id)] = { kind: "operator", title: heading, createdAt: at, activityAt: at, first: { requestId: `first:${id}`, text } };
          index.revision++;
          (await tx.doc(CreateRequest, requestId, id)).conversation = id;
        },
      }, context);
      await host.fresh();
      return { id: created.id };
    }),
    archive: async (id, o = {}) => root.commit(async (tx) => {
      const index = await tx.doc(Conversations);
      const row = index.open[String(id)];
      if (!row) return "not_found" as const;
      // The earlier conversation holds the store's own commit line and the history from before conversations were routed; it stays listed.
      if (row.kind !== "operator" || id === ROOT_CONVERSATION_ID) return "not_archivable" as const;
      if (o.revision !== undefined && o.revision !== index.revision) return "changed" as const;
      const at = iso();
      (await tx.doc(Done, at.slice(0, 7), "")).items.push({ id, kind: row.kind, title: row.title, createdAt: row.createdAt, doneAt: at });
      delete index.open[String(id)];
      index.revision++;
      return "done" as const;
    }, context),
    answer: async (id, { requestId, text, revision }) => {
      if (typeof requestId !== "string" || !requestId || requestId.length > 200) bad("requestId must be 1 to 200 characters");
      if (typeof text !== "string" || !text.trim() || text.length > FIRST_MAX) bad(`text must be 1 to ${FIRST_MAX} characters`);
      if (!(await read()).open[String(id)]) return "not_found";
      // The same commit buffers the message and clears the question, so neither happens alone. A stale revision
      // throws inside that commit, so the buffered message rolls back with it.
      try {
        await host.queue.admit({
          requestId: `answer:${requestId}`, text, conversation: id,
          alsoCommit: async (tx) => {
            const index = await tx.doc(Conversations);
            const row = index.open[String(id)];
            if (!row) return;
            if (revision !== undefined && revision !== index.revision) throw new StaleRevision();
            // Writes that went uncertain while the question was open still wait on the operator, unchecked.
            const held = row.needs?.kind === "question" ? row.needs.keys : undefined;
            const at = iso();
            if (held?.length) row.needs = { ...heldNotice(held, (await tx.doc(Policy)).actions), at, keys: held };
            else delete row.needs;
            row.activityAt = at;
            index.revision++;
          },
        });
      } catch (error) { if (error instanceof StaleRevision) return "changed"; throw error; }
      await host.fresh();
      return "done";
    },
    clear: async (id, { revision }) => root.commit(async (tx) => {
      const index = await tx.doc(Conversations);
      const row = index.open[String(id)];
      if (!row) return "not_found" as const;
      if (revision !== index.revision) return "changed" as const;
      if (row.needs?.kind === "question") return "question" as const;
      if (!row.needs) return "done" as const;
      // The row and the agent-level checked list change together: checking the one is checking the other.
      const checked = (await tx.doc(Operator)).checked;
      for (const key of row.needs.keys ?? []) checked[key] = iso();
      delete row.needs;
      row.activityAt = iso();
      index.revision++;
      return "done" as const;
    }, context),
    overview: async (o) => {
      const read = await current();
      const { index, rows, line } = read;
      const since = host.now().getTime() - DAY_MS;
      const { needs, active, byState } = sections(rows);
      const doneToday = newestDone(await doneRows(recentMonths())).filter((row) => Date.parse(row.doneAt) >= since).length;
      const running = rows.filter((row) => row.live);
      const shown = new Map(rows.map((row) => [row.id as number, row]));
      const waiting = line.flatMap((item) => shown.get(item.id as number) ?? []);
      return {
        revision: index.revision, default: needs[0]?.id ?? active.find((row) => row.kind !== "background")?.id ?? active[0]?.id ?? (root.id as number),
        counts: { needs: needs.length, active: active.length, doneToday, running: running.length, waiting: line.length }, byState,
        needs: needs.slice(0, PUSHED_ROWS).map(listRow), slots: { limit: host.cap.limit, running: running.map(listRow) },
        line: { total: line.length, rows: waiting.slice(0, PUSHED_ROWS).map(listRow) },
        ...(o ? { found: await findIn(rows, o.find, { recent: true }) } : {}),
      };
    },
    page: async ({ section, state, q, cursor }) => {
      const { rows } = await current();
      const since = host.now().getTime() - DAY_MS;
      const { needs, active, byState } = sections(rows);
      const all = await allMonths();
      const latest = pageMonths();
      const recent = newestDone(await doneRows(latest));
      const older = all.filter((key) => !latest.includes(key));
      await Promise.all(older.filter((key) => !pastDoneIds.has(key)).map(async (key) => {
        pastDoneIds.set(key, new Set((await doneRows([key])).map((row) => row.id)));
      }));
      const latestMonth = new Map(recent.map((row) => [row.id, row.doneAt.slice(0, 7)]));
      for (const key of older) {
        for (const id of pastDoneIds.get(key)!) if (!latestMonth.has(id)) latestMonth.set(id, key);
      }
      const doneToday = recent.filter((row) => Date.parse(row.doneAt) >= since).length;
      const counts = { needs: needs.length, active: active.length, doneToday, doneEarlier: latestMonth.size - doneToday };
      const text = q?.toLowerCase();
      const match = (row: { kind: ConversationKind; title: string; taskId?: string; jobState?: string }) =>
        (!state || (state === "chats" ? row.kind === "operator" : row.jobState === state))
        && (!text || row.title.toLowerCase().includes(text) || (row.taskId?.toLowerCase().includes(text) ?? false));
      // A cursor is the sort key of the last row given, `<time>|<id>`: the next page starts strictly after it, so a row
      // that moves or leaves between pages cannot repeat or skip another.
      const key = cursor === undefined ? undefined : /^(\d{4}-\d{2}-\d{2}T[\d:.]{8,12}Z)\|(\d{1,9})$/.exec(cursor);
      if (cursor !== undefined && !key) throw new RangeError("cursor is not one this list gave");
      const after = (time: string, id: number) => !key || time < key[1]! || (time === key[1] && id < Number(key[2]));
      if (section !== "done") {
        const stamp = (row: { activityAt: string; needs?: Needs }) => (section === "needs" ? row.needs!.at : row.activityAt);
        const found = (section === "needs" ? needs : active).filter((row) => match(row) && after(stamp(row), row.id as number));
        const shown = found.slice(0, PAGE_ROWS).map(listRow);
        const last = shown.at(-1);
        return { rows: shown, ...(found.length > PAGE_ROWS && last ? { next: `${stamp(last)}|${last.id}` } : {}), counts, byState };
      }
      // Done goes newest month first, newest row first, at most 12 months a request.
      const start = key ? all.indexOf(key[1]!.slice(0, 7)) : 0;
      if (start < 0 && key && key[1]!.slice(0, 7) <= await retiredThrough()) return { rows: [], counts, byState };
      if (start < 0) throw new RangeError("cursor is not one this list gave");
      const found: ListRow[] = [];
      for (const key of all.slice(start, start + PAGE_MONTHS)) {
        const items = newestDone((await harness.snapshot(Done, key, context))?.items ?? []).sort((a, b) => (a.doneAt < b.doneAt ? 1 : a.doneAt > b.doneAt ? -1 : b.id - a.id));
        for (const item of items) {
          if (latestMonth.get(item.id) !== key || !match(item) || !after(item.doneAt, item.id)) continue;
          if (found.length === PAGE_ROWS) return { rows: found, next: `${found.at(-1)!.done!.at}|${found.at(-1)!.id}`, counts, byState };
          found.push(doneRow(item));
        }
      }
      // Twelve months passed with room left: resume at the end of the next month, which is after nothing in it but before every older row.
      const more = all[start + PAGE_MONTHS];
      return { rows: found, ...(more ? { next: `${more}-31T23:59:59.999Z|999999999` } : {}), counts, byState };
    },
    find: async (id, o = {}) => findIn((await current()).rows, id, o),
    ofAction: async (key) => (await harness.snapshot(Route, `action:${key}`, context))?.conversation,
  };

  async function findIn(rows: ConversationListing[], id: ConversationId, o: { recent?: boolean }): Promise<Selected | undefined> {
    const listed = rows.find((row) => row.id === id);
    let found: ListRow | undefined = listed && listRow(listed);
    // A job listed again keeps its old archive row, so the open row wins, then the newest archived one.
    for (const month of found ? [] : o.recent ? await kept(recentMonths()) : await allMonths()) {
      const item = newestDone(((await harness.snapshot(Done, month, context))?.items ?? []).filter((row) => row.id === id))[0];
      if (item) { found = doneRow(item); break; }
    }
    if (!found) return undefined;
    const bytes = await startedWith(id);
    return { ...found, ...(bytes === undefined ? {} : { startedWith: { bytes, max: SUMMARY_MAX_BYTES } }) };
  }
  // The list with each row's state, newest activity first. Running means a live task or a placed input; a queued input
  // left by a failed run is a stall, not a run.
  async function current() {
    const [index, work, line] = await Promise.all([read(), harness.inspect(context), host.cap.waiting()]);
    const live = new Set<number>([...work.tasks.map((task) => task.record.conversationId as number), ...work.submissions.filter((submission) => submission.status === "placed").map((submission) => submission.conversationId as number)]);
    const place = new Map(line.map((item, n) => [item.id as number, n + 1]));
    const rows = Object.entries(index.open)
      .map(([key, row]): ConversationListing => {
        const id = Number(key);
        return { ...row, id: id as ConversationId, state: row.needs ? "needs-you" : live.has(id) ? "running" : row.pendingRun ? "waiting" : "idle", live: live.has(id), ...(place.has(id) ? { place: place.get(id) } : {}) };
      })
      .sort((a, b) => (a.activityAt < b.activityAt ? 1 : a.activityAt > b.activityAt ? -1 : b.id - a.id));
    return { index, rows, line };
  }
  // Needs you, newest question or refusal first; Active, newest activity first; and Active counted by last seen job state, operator chats as "chats".
  function sections(rows: ConversationListing[]) {
    const needs = rows.filter((row) => row.needs).sort((a, b) => (a.needs!.at < b.needs!.at ? 1 : a.needs!.at > b.needs!.at ? -1 : b.id - a.id));
    const active = rows.filter((row) => !row.needs);
    const byState: Record<string, number> = {};
    for (const row of active) {
      const key = row.kind === "operator" ? "chats" : row.jobState;
      if (key) byState[key] = (byState[key] ?? 0) + 1;
    }
    return { needs, active, byState };
  }
  const listRow = (row: ConversationListing): ListRow => ({
    id: row.id as number, kind: row.kind, title: row.title, state: row.state, createdAt: row.createdAt, activityAt: row.activityAt,
    ...(row.taskId ? { taskId: row.taskId } : {}), ...(row.side ? { side: row.side } : {}), ...(row.jobState ? { jobState: row.jobState } : {}),
    ...(row.jobStateAt ? { jobStateAt: row.jobStateAt } : {}), ...(row.needs ? { needs: { kind: row.needs.kind, text: row.needs.text, at: row.needs.at, ...(row.needs.options ? { options: row.needs.options } : {}) } } : {}), ...(row.place ? { place: row.place } : {}),
  });
  const doneRow = (row: DoneRow): ListRow => ({
    id: row.id, kind: row.kind, title: row.title, state: "done", createdAt: row.createdAt, activityAt: row.doneAt,
    ...(row.taskId ? { taskId: row.taskId } : {}), done: { at: row.doneAt, ...(row.reason ? { reason: row.reason } : {}) },
  });
  // Archive months from this one back to the one the list began in, newest first. Pi lists no family members,
  // and nothing is archived before the list began, so the earlier conversation's row bounds the walk.
  const month = (ms: number) => new Date(ms).toISOString().slice(0, 7);
  async function allMonths(): Promise<string[]> {
    const now = host.now();
    const through = await retiredThrough();
    const first = (await read()).open[String(root.id)]?.createdAt.slice(0, 7) ?? month(now.getTime());
    const out: string[] = [];
    for (let y = now.getUTCFullYear(), m = now.getUTCMonth(); ; m--) {
      if (m < 0) { m = 11; y--; }
      const key = `${String(y).padStart(4, "0")}-${String(m + 1).padStart(2, "0")}`;
      if (key <= through) return out;
      out.push(key);
      if (key <= first) return out;
    }
  }
  // The month archives that can hold a row finished in the last 24 hours: this month, and the last one early on its first day.
  const pastDoneIds = new Map<string, Set<number>>();
  // This month and the one before it, always: the only months a page reads again.
  const pageMonths = (): string[] => [month(host.now().getTime()), month(Date.UTC(host.now().getUTCFullYear(), host.now().getUTCMonth() - 1, 1))];
  const recentMonths = (): string[] => [...new Set([month(host.now().getTime()), month(host.now().getTime() - DAY_MS)])];
  const storedThrough = async (): Promise<string> => (await harness.snapshot(Retention, context))?.through ?? "";
  const cutoffMonth = (keep: number): string => {
    const cutoff = new Date(host.now().getTime() - keep * DAY_MS);
    return month(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() - 1, 1));
  };
  const retiredThrough = async (): Promise<string> => {
    const stored = await storedThrough();
    if (!host.keepDays || !stored) return "";
    const bound = cutoffMonth(host.keepDays);
    return stored < bound ? stored : bound;
  };
  const kept = async (months: string[]): Promise<string[]> => { const through = await retiredThrough(); return months.filter((key) => key > through); };
  const doneRows = async (months: string[]): Promise<DoneRow[]> => (await Promise.all((await kept(months)).map((key) => harness.snapshot(Done, key, context)))).flatMap((doc) => doc?.items ?? []);
  async function hidden(id: number): Promise<boolean> {
    if (!(await retiredThrough()) || (await read()).open[String(id)]) return false;
    for (const key of await allMonths()) if ((await harness.snapshot(Done, key, context))?.items.some((row) => row.id === id)) return false;
    return true;
  }
  // The UTF-8 size of the open-work summary that opened the conversation: its first input starts with the summary,
  // then a blank line. The summary is lines joined by single line breaks, so the first blank line ends it.
  async function startedWith(id: ConversationId): Promise<number | undefined> {
    if (id === root.id) return undefined;
    const target = await harness.conversation(id, context);
    if (!target) return undefined;
    for (const entry of (await target.entries({ order: "ascending" }, 3, undefined, context)).items) {
      for (const message of entry.model ?? []) {
        if (message.role !== "user") continue;
        const text = typeof message.content === "string" ? message.content : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
        if (!text.startsWith(SUMMARY_OPENING)) return undefined;
        const end = text.indexOf("\n\n");
        return Buffer.byteLength(end < 0 ? text : text.slice(0, end), "utf8");
      }
    }
    return undefined;
  }

  const summary = async (): Promise<string> => {
    const [index, work] = await Promise.all([read(), host.work()]);
    return openWorkSummary({ now: host.now(), open: index.open, actions: work.actions, spend: work.spend, limits: host.limits, events: work.events });
  };
  const CLASS: Record<ConversationKind, RunClass> = { operator: "operator", job: "job", event: "event", background: "background" };

  // Hands every conversation its opening input once the gate allows model work. The input starts with the open-work
  // summary, which names no operator and no event, so it reads as the kit's own. Pi keeps one
  // submission per request ID, so a pass that repeats after a restart adds nothing.
  async function advance(): Promise<void> {
    for (const [key, row] of Object.entries((await read()).open)) {
      if (!row.first) continue;
      if (!(await host.maySchedule())) return;
      const target = await harness.conversation(Number(key) as ConversationId, context);
      if (!target) throw new Error(`conversation ${key} is listed but the store does not have it`);
      // A chat the run cap holds keeps its opening input, and the next pass offers it again.
      const body = row.kind === "operator" ? MESSAGE_PREFIX + row.first.text : row.first.text;
      // The earlier conversation has history already; it keeps the operator's words alone.
      const history = Number(key) === root.id || (row.kind === "background" && (await target.entries({ order: "ascending" }, 1, undefined, context)).items.length > 0);
      const content = history ? body : `${await summary()}\n\n${body}`;
      const sent = await host.cap.start(Number(key) as ConversationId, CLASS[row.kind], () => target.submit({ type: "input", requestId: row.first!.requestId, content }, context));
      if (!sent.started) continue;
      await root.commit(async (tx) => {
        const current = (await tx.doc(Conversations)).open[key];
        if (current?.first?.requestId === row.first!.requestId) delete current.first;
      }, context);
    }
  }

  // The conversations that want a run as soon as one may start, with the class of work each carries.
  const wanting = async (): Promise<[number, RunClass][]> => Object.entries((await read()).open).flatMap(([key, row]): [number, RunClass][] => row.first ? [[Number(key), CLASS[row.kind]]] : []);

  // Moves a conversation from the list to the month's archive, in one commit.
  const finish = (index: Index, key: string, at: string, reason?: string): DoneRow => {
    const row = index.open[key]!;
    delete index.open[key];
    index.revision++;
    return { id: Number(key), kind: row.kind, title: row.title, createdAt: row.createdAt, doneAt: at, ...(reason ? { reason } : {}), ...(row.taskId ? { taskId: row.taskId } : {}) };
  };

  const routing = {
    // Where one event goes, and nothing else: the caller pins the answer on the event record before it submits (plan 7.5).
    // Every route is committed with its conversation, so asking twice for the same event or task answers the same ID.
    route: (event: MarketEvent): Promise<ConversationId> => onLine(async () => {
      // Only the top-level task_id counts: a saved search match names its task in `data`, and that is a task to consider, not a job.
      const taskId = typeof event.task_id === "string" && event.task_id ? event.task_id : undefined;
      const data = typeof event.data === "object" && event.data !== null && !Array.isArray(event.data) ? event.data : {};
      const title = typeof data.title === "string" && data.title.trim() ? data.title : undefined;
      const rule = Object.hasOwn(EVENT_ROUTES, event.event) ? EVENT_ROUTES[event.event]! : UNKNOWN_EVENT;
      if (taskId && rule.route === "job") {
        const side = rule.side === "hire" ? "hire" : "work";
        const state = typeof rule.first === "function" ? rule.first(data) : rule.first;
        return (await openJob({ taskId, side, state, linked: rule.linked, title, line: "" })).id;
      }
      if (taskId && rule.route === "background" && (rule.withTask || await taskRoute(taskId))) {
        return (await openJob({ taskId, side: "work", state: "assigned", title, line: "" })).id;
      }
      return openBackground();
    }),
    // The conversation an event submits to: its run class, a submit, and the summary that opens a conversation with no history.
    target: async (id: ConversationId): Promise<EventTarget> => {
      const conversation = await harness.conversation(id, context);
      if (!conversation) throw new Error(`conversation ${String(id)} is listed but the store does not have it`);
      const kind = (await read()).open[String(id)]?.kind ?? "event";
      return {
        cls: CLASS[kind], submit: (draft, ctx) => conversation.submit(draft, ctx),
        opening: async () => (await conversation.entries({ order: "ascending" }, 1, undefined, context)).items.length ? "" : `${await summary()}\n\n`,
      };
    },
    // A job started inside a conversation: it gets its own conversation unless it has one. Never waits on a gate pass.
    link: (job: JobStart, from: ConversationId): Promise<{ id: ConversationId; created: boolean; own: boolean }> => onLine(async () => {
      const made = await openJob({ ...job, linked: job.state, first: true });
      if (made.created) host.kick();
      return { ...made, own: made.id === from };
    }),
    checkinReady: (): Promise<boolean> => onLine(async () => !(await checkinBlocked(await openBackground()))),
    checkin: (text: string, within?: (tx: Tx) => Promise<void>): Promise<ConversationId | undefined> => onLine(async () => {
      const id = await openBackground();
      if (await checkinBlocked(id)) return undefined;
      let delivered = false;
      await root.commit(async (tx) => {
        const index = await tx.doc(Conversations);
        const current = index.open[String(id)];
        if (!current || current.first) return;
        current.first = { requestId: `checkin:${randomUUID()}`, text };
        index.revision++;
        await within?.(tx);
        delivered = true;
      }, context);
      if (!delivered) return undefined;
      host.kick();
      return id;
    }),
    closeFinished: async (): Promise<void> => {
      const [work, state] = await Promise.all([harness.inspect(context), host.work()]);
      const live = new Set<number>([...work.tasks.map((task) => task.record.conversationId as number), ...work.submissions.filter((item) => item.status === "placed" || item.status === "queued").map((item) => item.conversationId as number)]);
      const busy = new Set(Object.values(state.events).filter((item) => item.kind !== "done" && item.conversation !== undefined).map((item) => item.conversation as number));
      await root.commit(async (tx) => {
        const index = await tx.doc(Conversations);
        const at = iso();
        for (const [key, row] of Object.entries(index.open)) {
          if (row.kind !== "event" || row.first || row.needs || row.pendingRun || live.has(Number(key)) || busy.has(Number(key))) continue;
          (await tx.doc(Done, at.slice(0, 7), "")).items.push(finish(index, key, at));
        }
      }, context);
    },
    retire: async (): Promise<void> => {
      const keep = host.keepDays;
      if (!keep && !(await storedThrough())) return;
      await root.commit(async (tx) => {
        const doc = await tx.doc(Retention);
        const today = iso().slice(0, 10);
        if (keep && doc.ranOn === today && doc.keep === keep) return;
        const through = keep ? cutoffMonth(keep) : "";
        if (doc.through !== through) doc.through = through;
        if (keep) { doc.ranOn = today; doc.keep = keep; }
      }, context);
    },
    // A bid with no answer for 7 days is read once; if the server shows nothing for us, it is done as "no reply".
    closeStale: async (): Promise<void> => {
      const cutoff = host.now().getTime() - STALE_BID_MS;
      // Never read first, then the longest since a read, so a few jobs whose read keeps failing cannot take every slot.
      const stale = Object.entries((await read()).open).flatMap(([key, row]) => staleBid(row, cutoff) ? [{ key, taskId: row.taskId, readAt: row.readAt ?? "" }] : [])
        .sort((a, b) => a.readAt < b.readAt ? -1 : a.readAt > b.readAt ? 1 : 0);
      if (!stale.length) return;
      const live = await liveIds();
      const me = await host.agentId();
      // A few reads per check-in; the rest wait for the next one.
      for (const { key, taskId } of stale.filter(({ key }) => !live.has(Number(key))).slice(0, STALE_READS)) {
        const id = Number(key) as ConversationId;
        const result = await host.readTask(taskId);
        const body = typeof result.data === "object" && result.data !== null && !Array.isArray(result.data) ? (result.data as Record<string, unknown>) : {};
        // `task get` prints the task under `data.task`.
        const task = typeof body.task === "object" && body.task !== null ? (body.task as Record<string, unknown>) : body;
        // A failed read changes nothing but the order: the job is read again after the ones not read yet.
        if (result.outcome !== "ok") {
          await root.commit(async (tx) => { const current = (await tx.doc(Conversations)).open[key]; if (current) current.readAt = iso(); }, context);
          continue;
        }
        // `worker_agent_id` is the assigned worker agent; `assigned_account_id` is an account, which is not the profile ID `me` reports.
        const mine = me !== undefined && task.worker_agent_id === me;
        const known = !mine && await taskRoute(taskId);
        await root.commit(async (tx) => {
          const index = await tx.doc(Conversations);
          const current = index.open[key];
          if (!staleBid(current, cutoff)) return;
          const at = iso();
          if (mine) { current.jobState = "assigned"; current.jobStateAt = at; current.activityAt = at; index.revision++; return; }
          if (await hasJobWork(tx, id, taskId)) return;
          if (known) {
            const route = await tx.doc(Route, `task:${taskId}`, id);
            if (route.conversation === id) {
              const { side, jobState, jobStateAt } = current;
              route.finishedJob = { jobState, ...(side === undefined ? {} : { side }), ...(jobStateAt === undefined ? {} : { jobStateAt }) };
            }
          }
          (await tx.doc(Done, at.slice(0, 7), "")).items.push(finish(index, key, at, NO_REPLY));
        }, context);
      }
    },
  };
  return { controls, initialize, advance, wanting, ...routing };
}

export { Conversations, Route, setNeeds, type ConversationKind, type ConversationRow, type Needs, type RunClass } from "./conversation-list.js";

import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, ROOT_CONVERSATION_ID, type Conversation, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { oneLine } from "./notes.js";
import { Conversations, Route, type ConversationKind, type ConversationRow, type Index, type Needs, type RunClass } from "./conversation-list.js";
import type { CliResult } from "./cli.js";
import type { EventWork } from "./events.js";
import type { Action } from "./money.js";
import { MESSAGE_PREFIX, type OperatorQueue } from "./operator.js";
import type { RunCap } from "./run-cap.js";
import { openWorkSummary } from "./summary.js";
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
type DoneRow = { id: number; kind: ConversationKind; title: string; createdAt: string; doneAt: string; reason?: string; taskId?: string };
// Finished conversations by UTC month, written once each and never touched after the month ends.
const Done = defineDocFamily<{ items: DoneRow[] }, string>({
  kind: "taskfast.done", version: 1, scope: "session", family: true,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
  initial: () => ({ items: [] }),
});

export type ConversationState = "running" | "waiting" | "idle" | "needs-you";
export type ConversationListing = ConversationRow & { id: ConversationId; state: ConversationState };
export type CreateResult = { id: ConversationId };

// Records what waits on the operator, in the caller's commit. A conversation the list does not name
// has nobody to show it to, so nothing is written and the caller hears false.
export async function setNeeds(tx: Tx, conversation: ConversationId, needs: Needs): Promise<boolean> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(conversation)];
  if (!row) return false;
  // One slot: an unanswered question stays until the operator answers it, so a later note or question never replaces it.
  if (row.needs?.kind === "question") return true;
  row.needs = needs;
  row.activityAt = needs.at;
  index.revision++;
  return true;
}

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
  // Starts the opening input of a chat only when the run cap allows it.
  cap: Pick<RunCap, "start">;
  // The ledger and event documents the open-work summary reads, and the owner's limits. Local documents only.
  work(): Promise<{ actions: Record<string, Action>; spend: Record<string, number>; events: Record<string, EventWork> }>;
  limits?: Limits;
  // Starts a gate pass without waiting for it: a job link runs inside a tool call and must not wait on a pass.
  kick(): void;
  // One read of a task, for closing a bid nobody answered; and this agent's own account ID.
  readTask(taskId: string): Promise<CliResult>;
  agentId(): Promise<string | undefined>;
}

// Where a job came from, and how its last seen state reads in the list (plan 7.1).
export type JobStart = { taskId: string; side: "work" | "hire"; state: string; title?: string; line: string };
export type EventTarget = { cls: RunClass; submit: Conversation["submit"]; opening(): Promise<string> };
export const CHECKIN = "Check-in";
export const NO_REPLY = "no reply";
export const STALE_READS = 5;
export const STALE_BID_MS = 7 * 24 * 3600_000;
// The events that leave a task without a job conversation until a bid or an assignment gives it one.
const NO_JOB = new Set(["match_blocked"]);
// Poster events: the agent hired on the task, so its job conversation is the hire side.
const HIRE = new Set(["bid_received", "submission_fee_blocked"]);
// The last seen state each event leaves a job in; an event not listed leaves it as it was.
const STATE_AFTER: Record<string, string> = {
  bid_accepted: "bid accepted", task_assigned: "assigned", payment_held: "settling", payment_released: "settling", payment_signature_required: "settling",
  payout_approval_required: "settling", payment_disbursed: "paid", task_disputed: "disputed", dispute_resolved: "closed", bid_rejected: "closed",
  review_clock_started_early: "in review",
};

export interface ConversationControls {
  list(): Promise<ConversationListing[]>;
  // Reacquires an existing conversation; undefined when the store has none by that ID.
  open(id: ConversationId): Promise<Conversation | undefined>;
  // Creates an operator chat. The same requestId is created once and answers the same ID.
  create(request: { requestId: string; text: string; title?: string }): Promise<CreateResult>;
  archive(id: ConversationId): Promise<"done" | "not_found" | "not_archivable">;
  // Queues the operator's answer as an operator message to that conversation and clears what it waited on,
  // in one commit. The message goes when the agent is not paused and the run cap lets the chat start.
  answer(id: ConversationId, request: { requestId: string; text: string }): Promise<"done" | "not_found">;
}

const bad = (why: string): never => { throw new Error(why); };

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
  async function touch(taskId: string, conversation: number, seed: { title: string; side: "work" | "hire"; state?: string }): Promise<void> {
    await root.commit(async (tx) => {
      const index = await tx.doc(Conversations);
      const at = iso();
      const made = !index.open[String(conversation)];
      // A row listed again has no state of its own, so it gets the one a new job would: an event that names none still shows one.
      const state = seed.state ?? (made ? (seed.side === "hire" ? "posted" : "assigned") : undefined);
      // The new row carries its state in the literal: Pi tracks the stored node, not the object assigned to it.
      if (made) index.open[String(conversation)] = { kind: "job", title: seed.title, taskId, side: seed.side, createdAt: at, activityAt: at, ...(state ? { jobState: state, jobStateAt: at } : {}) };
      const row = index.open[String(conversation)]!;
      if (!made && state) { row.jobState = state; row.jobStateAt = at; }
      row.activityAt = at;
      index.revision++;
    }, context);
  }
  // A conversation for one job. Its row and its `task:` route commit together, so a task never has one without the other.
  async function openJob(job: Omit<JobStart, "state"> & { state?: string; first?: boolean }): Promise<{ id: ConversationId; created: boolean }> {
    const known = await taskRoute(job.taskId);
    const title = oneLine(job.title ?? `Task ${job.taskId.slice(0, 8)}`).trim().slice(0, TITLE_MAX) || "Job";
    if (known) { await touch(job.taskId, known.conversation, { title: known.title ?? title, side: job.side, state: job.state }); return { id: known.conversation as ConversationId, created: false }; }
    const made = await harness.createConversation({
      ownership: ownerless, agent: { model: host.model },
      init: async (tx, id) => {
        const at = iso();
        const index = await tx.doc(Conversations);
        index.open[String(id)] = { kind: "job", title, taskId: job.taskId, side: job.side, jobState: job.state, jobStateAt: at, createdAt: at, activityAt: at, ...(job.first ? { first: { requestId: `first:${id}`, text: job.line } } : {}) };
        index.revision++;
        const route = await tx.doc(Route, `task:${job.taskId}`, id);
        route.conversation = id; route.at = at; route.title = title;
      },
    }, context);
    return { id: made.id, created: true };
  }
  // A short conversation for an event or check-in with no job, once per `key` however often it is asked.
  async function openShort(key: string, title: string, first?: string): Promise<{ id: ConversationId; created: boolean }> {
    const known = await harness.snapshot(Route, key, context);
    if (known) {
      // The conversation may have been archived between its creation and the event that names it reaching it.
      await root.commit(async (tx) => {
        const index = await tx.doc(Conversations);
        if (index.open[String(known.conversation)]) return;
        const at = iso();
        index.open[String(known.conversation)] = { kind: "event", title: oneLine(title).slice(0, TITLE_MAX), createdAt: at, activityAt: at };
        index.revision++;
      }, context);
      return { id: known.conversation as ConversationId, created: false };
    }
    const made = await harness.createConversation({
      ownership: ownerless, agent: { model: host.model },
      init: async (tx, id) => {
        const at = iso();
        const index = await tx.doc(Conversations);
        index.open[String(id)] = { kind: "event", title: oneLine(title).slice(0, TITLE_MAX), createdAt: at, activityAt: at, ...(first === undefined ? {} : { first: { requestId: `first:${id}`, text: first } }) };
        index.revision++;
        const route = await tx.doc(Route, key, id);
        route.conversation = id; route.at = at;
      },
    }, context);
    return { id: made.id, created: true };
  }

  const controls: ConversationControls = {
    list: async () => {
      const [index, work] = await Promise.all([read(), harness.inspect(context)]);
      // Running means a live task or a placed input; a queued input left by a failed run is a stall, not a run.
      const live = new Set<number>([...work.tasks.map((task) => task.record.conversationId as number), ...work.submissions.filter((submission) => submission.status === "placed").map((submission) => submission.conversationId as number)]);
      return Object.entries(index.open)
        .map(([key, row]): ConversationListing => ({ ...row, id: Number(key) as ConversationId, state: row.needs ? "needs-you" : live.has(Number(key)) ? "running" : row.pendingRun ? "waiting" : "idle" }))
        .sort((a, b) => (a.activityAt < b.activityAt ? 1 : a.activityAt > b.activityAt ? -1 : b.id - a.id));
    },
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
    archive: async (id) => root.commit(async (tx) => {
      const index = await tx.doc(Conversations);
      const row = index.open[String(id)];
      if (!row) return "not_found" as const;
      // The earlier conversation holds the store's own commit line and the history from before conversations were routed; it stays listed.
      if (row.kind !== "operator" || id === ROOT_CONVERSATION_ID) return "not_archivable" as const;
      const at = iso();
      (await tx.doc(Done, at.slice(0, 7), "")).items.push({ id, kind: row.kind, title: row.title, createdAt: row.createdAt, doneAt: at });
      delete index.open[String(id)];
      index.revision++;
      return "done" as const;
    }, context),
    answer: async (id, { requestId, text }) => {
      if (typeof requestId !== "string" || !requestId || requestId.length > 200) bad("requestId must be 1 to 200 characters");
      if (typeof text !== "string" || !text.trim() || text.length > FIRST_MAX) bad(`text must be 1 to ${FIRST_MAX} characters`);
      if (!(await read()).open[String(id)]) return "not_found";
      // The same commit buffers the message and clears the question, so neither happens alone.
      await host.queue.admit({
        requestId: `answer:${requestId}`, text, conversation: id,
        alsoCommit: async (tx) => {
          const index = await tx.doc(Conversations);
          const row = index.open[String(id)];
          if (!row) return;
          delete row.needs;
          row.activityAt = iso();
          index.revision++;
        },
      });
      await host.fresh();
      return "done";
    },
  };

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
      const content = Number(key) === root.id ? body : `${await summary()}\n\n${body}`;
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
      if (taskId) {
        const known = await taskRoute(taskId);
        if (known || !NO_JOB.has(event.event)) {
          const side = HIRE.has(event.event) ? "hire" : "work";
          // A known job keeps its state unless the event names a new one; only a new job conversation gets a default.
          const state = STATE_AFTER[event.event] ?? (known ? undefined : side === "hire" ? "posted" : "assigned");
          return (await openJob({ taskId, side, state, title, line: "" })).id;
        }
      }
      const name = event.event === "saved_search_match" ? "New job to consider" : `Event: ${event.event}`;
      return (await openShort(`event:${event.event_id}`, name)).id;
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
      const made = await openJob({ ...job, first: true });
      if (made.created) host.kick();
      return { ...made, own: made.id === from };
    }),
    // One check-in conversation at most: none opens while one is open or waiting.
    checkin: (text: string): Promise<ConversationId | undefined> => onLine(async () => {
      if (Object.values((await read()).open).some((row) => row.kind === "event" && row.title === CHECKIN)) return undefined;
      const made = await openShort(`checkin:${randomUUID()}`, CHECKIN, text);
      host.kick();
      return made.id;
    }),
    // Archives the short conversations whose work ended: idle, nothing waiting on the operator, and no event of theirs
    // still to run. A check-in or an event that wrote or asked nothing leaves the list at once.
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
    // A bid with no answer for 7 days is read once; if the server shows nothing for us, it is done as "no reply".
    closeStale: async (): Promise<void> => {
      const cutoff = host.now().getTime() - STALE_BID_MS;
      // Never read first, then the longest since a read, so a few jobs whose read keeps failing cannot take every slot.
      const stale = Object.entries((await read()).open).filter(([, row]) => row.kind === "job" && row.jobState === "bid placed" && !row.needs && !row.first && Date.parse(row.activityAt) < cutoff)
        .sort(([, a], [, b]) => (a.readAt ?? "") < (b.readAt ?? "") ? -1 : (a.readAt ?? "") > (b.readAt ?? "") ? 1 : 0);
      if (!stale.length) return;
      const me = await host.agentId();
      // A few reads per check-in; the rest wait for the next one.
      for (const [key, row] of stale.slice(0, STALE_READS)) {
        const result = await host.readTask(row.taskId!);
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
        await root.commit(async (tx) => {
          const index = await tx.doc(Conversations);
          const current = index.open[key];
          if (!current || current.jobState !== "bid placed" || Date.parse(current.activityAt) >= cutoff) return;
          const at = iso();
          if (mine) { current.jobState = "assigned"; current.jobStateAt = at; current.activityAt = at; index.revision++; return; }
          (await tx.doc(Done, at.slice(0, 7), "")).items.push(finish(index, key, at, NO_REPLY));
        }, context);
      }
    },
  };
  return { controls, initialize, advance, wanting, ...routing };
}

export { Conversations, Route, type ConversationKind, type ConversationRow, type Needs, type RunClass } from "./conversation-list.js";

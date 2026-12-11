import type { Context } from "@earendil-works/chord/context";
import { defineDoc, defineDocFamily, ROOT_CONVERSATION_ID, type Conversation, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { oneLine } from "./notes.js";
import { MESSAGE_PREFIX, type OperatorQueue } from "./operator.js";
import type { RunCap } from "./run-cap.js";

// The agent's conversations as the operator sees them. Pi stores the conversations; this
// list adds what Pi does not know: a title, a kind, what waits on the operator, and the
// first input a new conversation has not received yet. Session-scoped, so reset and
// compaction keep it, and bounded by open work: a finished conversation moves to `Done`.
export type ConversationKind = "operator" | "job" | "event" | "background";
// What kind of work waits for a model run; the waiting line serves operator work first (run-cap.ts).
export type RunClass = ConversationKind;
export type Needs = { kind: "question" | "refused" | "uncertain" | "abandoned"; text: string; options?: string[]; at: string };
export type ConversationRow = {
  kind: ConversationKind;
  title: string;
  createdAt: string;
  activityAt: string;
  needs?: Needs;
  // Set while the conversation has work the run cap has not let start; the waiting line.
  pendingRun?: { class: RunClass; since: string };
  // The opening input, kept until the gate pass has handed it to Pi.
  first?: { requestId: string; text: string };
};
type Index = { initialized: boolean; open: Record<string, ConversationRow>; revision: number };
export const EARLIER = "Earlier conversation";
const TITLE_MAX = 120;
export const FIRST_MAX = 20_000;

export const Conversations = defineDoc<Index>({
  kind: "taskfast.conversations", version: 1, scope: "session",
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
  initial: () => ({ initialized: false, open: {}, revision: 0 }),
});
// One member per operator create request, never evicted: a retried request finds its conversation.
const CreateRequest = defineDocFamily<{ conversation: number }, number>({
  kind: "taskfast.create", version: 1, scope: "session", family: true, checkpointWhen: () => false,
  initial: (conversation) => ({ conversation }),
});
type DoneRow = { id: number; kind: ConversationKind; title: string; createdAt: string; doneAt: string };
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
}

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
      // Until slice 5 routes events elsewhere, the earlier conversation is where every event, check-in and refusal runs.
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

  // Hands every conversation its opening input once the gate allows model work. Pi keeps one
  // submission per request ID, so a pass that repeats after a restart adds nothing.
  async function advance(): Promise<void> {
    for (const [key, row] of Object.entries((await read()).open)) {
      if (!row.first) continue;
      if (!(await host.maySchedule())) return;
      const target = await harness.conversation(Number(key) as ConversationId, context);
      if (!target) throw new Error(`conversation ${key} is listed but the store does not have it`);
      // A chat the run cap holds keeps its opening input, and the next pass offers it again.
      const sent = await host.cap.start(Number(key) as ConversationId, "operator", () => target.submit({ type: "input", requestId: row.first!.requestId, content: MESSAGE_PREFIX + row.first!.text }, context));
      if (!sent.started) continue;
      await root.commit(async (tx) => {
        const current = (await tx.doc(Conversations)).open[key];
        if (current?.first?.requestId === row.first!.requestId) delete current.first;
      }, context);
    }
  }

  // The chats whose opening input has not gone yet: they want a run as soon as one may start.
  const wanting = async (): Promise<number[]> => Object.entries((await read()).open).flatMap(([key, row]) => row.first ? [Number(key)] : []);
  return { controls, initialize, advance, wanting };
}

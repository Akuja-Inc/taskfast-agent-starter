import type { Context } from "@earendil-works/chord/context";
import { defineDoc, InboxDoc, ROOT_CONVERSATION_ID, type Conversation, type ConversationId, type Harness, type InboxItem, type SubmissionId, type Tx } from "@earendil-works/pi-durable";
import { Conversations } from "./conversation-list.js";
import type { Started } from "./run-cap.js";
import { MESSAGE_PREFIX } from "./timeline-markers.js";

// `conversation` is the chat the words go to; absent means the root.
export type QueuedOperatorMessage = { requestId: string; conversation?: ConversationId; text: string; mode: "followUp" | "steer" };
export type SteerResult = "steered" | "already_placed" | "not_found";
export type WithdrawResult = "withdrawn" | "already_placed" | "not_found";

// What the user has told the host to do with this agent. Session-scoped like Policy,
// so reset and compaction keep it; kept apart from Policy, whose version never moves.
export type OperatorState = {
  // No money tool may reserve.
  frozen: boolean;
  // Events are still admitted and acknowledged; no new model work starts.
  paused: boolean;
  // Messages not yet handed to the conversation, oldest first.
  messages: { requestId: string; text: string; mode?: "followUp" | "steer"; conversation?: ConversationId }[];
  // Additive v1 fields: older documents can omit them. Intents precede Pi abort.
  pendingSteers?: Record<string, { submission: SubmissionId; text: string; conversation?: ConversationId }>;
  // Original admission order survives replacement with a new Pi submission ID.
  queuedOrder?: string[];
  // Permanent, never-pruned tombstones: retrying a withdrawn send cannot re-admit it.
  withdrawn?: Record<string, true>;
  // Standing orders, read into every system prompt. Only the user changes them.
  orders: string[];
  orderRevision?: number;
  // Alerts the user has looked into, by action key or event id, with when. Never
  // changes the ledger: an uncertain action stays uncertain.
  checked: Record<string, string>;
};
export const initialOperator = (): OperatorState & { orderRevision: number } => ({ frozen: false, paused: false, messages: [], orders: [], orderRevision: 0, checked: {} });
// How the conversation tells the user's words from the host's own inputs.
export { MESSAGE_PREFIX };
export const Operator = defineDoc<OperatorState>({
  kind: "taskfast.operator", version: 1, scope: "session", checkpointWhen: () => false, initial: initialOperator,
});
export const FROZEN = "spending is frozen by your operator";

// Re-aborting returns `settled`. Only this persisted, unplaced abort plus a durable
// steer intent grants permission to admit the replacement after a restart.
export const unplacedAbort = (record: { status: string; reason?: string; entry?: unknown }): boolean =>
  record.status === "unanswered" && record.reason === "aborted" && record.entry === undefined;

// The user's words in a Pi inbox item; undefined for host inputs and entry writes.
function operatorInput(item: InboxItem): Pick<QueuedOperatorMessage, "text" | "mode"> | undefined {
  if (item.mode === "write" || typeof item.content !== "string" || !item.content.startsWith(MESSAGE_PREFIX)) return undefined;
  return { text: item.content.slice(MESSAGE_PREFIX.length), mode: item.mode };
}

// What the queue machine needs from its host: the conversation it submits to and
// commits through, the committed-read handle for documents and submissions, and the
// host's answer to "may new submissions start?" while paused or held.
export interface OperatorQueueHost {
  // Commits the Operator document; the root's commit is the session's.
  root: Pick<Conversation, "id" | "commit">;
  // The conversation to submit to, or undefined when the store has none by that ID.
  conversation(id: ConversationId): Promise<Pick<Conversation, "id" | "submit"> | undefined>;
  // Every conversation whose inbox the queue reads: the root and the open chats.
  ids(): Promise<ConversationId[]>;
  // Submits when the run cap lets the conversation start (or it already runs), as an operator-class input.
  start<S>(id: ConversationId, submit: () => Promise<S>): Promise<Started<S>>;
  read: Pick<Harness, "snapshot" | "inspect" | "submission">;
  context: Context;
  // False while the owner's pause or a host scheduling hold stops new submissions;
  // buffered work and promotion replacements wait for true.
  maySchedule(): Promise<boolean>;
  // Recovery failures after durable admission are logged, never reported as the action's result.
  log(line: string): void;
}

// The operator message state machine: serialized admission, request-ID dedupe, the
// merged queue view, promotion intents, withdrawal tombstones, pending-steer recovery
// and the drain. The host keeps pause/resume orchestration, event recovery, holds.
export interface OperatorQueue {
  // Resolves when every line change queued so far has settled; quiesce and close wait here.
  idle(): Promise<void>;
  // The merged queue: Pi inbox placements, buffered messages and pending steer
  // intents, oldest first by admission order.
  read(): Promise<QueuedOperatorMessage[]>;
  // Finish every pending promotion intent, on the line, before any other submission.
  recoverSteers(): Promise<void>;
  // Submit buffered messages, steers first; stops before the first one whose
  // scheduling check fails. A message whose conversation the run cap holds stays buffered.
  // Prunes queue order entries left without a submission.
  drain(): Promise<void>;
  // The conversations with words still waiting: buffered, being promoted, or queued in Pi.
  wanting(): Promise<Set<number>>;
  // Admit the words once per request ID: a tombstone or an earlier submission for the
  // same request ID wins, then a buffered entry with that ID.
  // `conversation` defaults to the root; `alsoCommit` runs in the same commit (an answer clears what it answers).
  admit(message: { requestId: string; text: string; steer?: true; conversation?: ConversationId; alsoCommit?: (tx: Tx) => Promise<void> }): Promise<boolean>;
  // Promote an unplaced message to a steer: an in-place buffer edit when still
  // buffered, otherwise a durable intent committed before the original is aborted.
  promote(requestId: string): Promise<SteerResult>;
  // Withdraw before placement, in one transaction with its permanent tombstone.
  withdraw(requestId: string): Promise<WithdrawResult>;
}
export function openOperatorQueue(host: OperatorQueueHost): OperatorQueue {
  const { root, read, context } = host;
  const home = (item: { conversation?: ConversationId }): ConversationId => item.conversation ?? ROOT_CONVERSATION_ID;
  // Serializes operator admission, promotion, withdrawal and drains, not model/tool work.
  let tail: Promise<void> = Promise.resolve();
  const onLine = <T,>(change: () => Promise<T>): Promise<T> => {
    const next = tail.then(change);
    tail = next.then(() => {}, () => {});
    return next;
  };
  const target = async (id: ConversationId) => (await host.conversation(id)) ?? (() => { throw new Error(`conversation ${String(id)} is not in the store`); })();
  const mergeQueue = async (tx: Tx, requests: ReadonlyMap<SubmissionId, string>, ids: readonly ConversationId[]): Promise<QueuedOperatorMessage[]> => {
    const state = await tx.doc(Operator);
    const messages = new Map<string, QueuedOperatorMessage>();
    for (const id of ids) {
      const inbox = await tx.doc(InboxDoc, id);
      for (const item of inbox.items) {
        const input = operatorInput(item);
        if (!input) continue;
        const request = requests.get(item.id);
        const record = request === undefined ? undefined : await tx.submissionByRequest(id, request);
        const prefix = request?.startsWith("operator-steer:") ? "operator-steer:" : "operator:";
        if (record?.id !== item.id || record.status !== "queued" || !request?.startsWith(prefix)) continue;
        const requestId = request.slice(prefix.length);
        messages.set(requestId, { requestId, ...(id === ROOT_CONVERSATION_ID ? {} : { conversation: id }), ...input });
      }
    }
    for (const message of state.messages) {
      if (!messages.has(message.requestId)) messages.set(message.requestId, { requestId: message.requestId, ...(message.conversation === undefined ? {} : { conversation: message.conversation }), text: message.text, mode: message.mode ?? "followUp" });
    }
    for (const [requestId, intent] of Object.entries(state.pendingSteers ?? {})) {
      const original = await tx.submissionByRequest(home(intent), `operator:${requestId}`);
      if (original?.id !== intent.submission) throw new Error("operator steer submission identity changed");
      if (original.status === "queued" || unplacedAbort(original)) {
        messages.set(requestId, { requestId, ...(intent.conversation === undefined ? {} : { conversation: intent.conversation }), text: intent.text, mode: "steer" });
      }
    }
    const order = new Map((state.queuedOrder ?? []).map((id, index) => [id, index]));
    return [...messages.values()].sort((a, b) => (order.get(a.requestId) ?? -1) - (order.get(b.requestId) ?? -1));
  };
  const readQueue = async (): Promise<QueuedOperatorMessage[]> => {
    const ids = await host.ids();
    const records = (await read.inspect(context)).submissions;
    const requests = new Map(records.flatMap((record): [SubmissionId, string][] => record.requestId === undefined ? [] : [[record.id, record.requestId]]));
    return root.commit((tx) => mergeQueue(tx, requests, ids), context);
  };
  // The conversation a request ID belongs to: its buffered message, its promotion intent, or the
  // conversation holding a submission made for it. Request IDs are unique across conversations.
  const locate = async (tx: Tx, state: OperatorState, requestId: string, ids: readonly ConversationId[]): Promise<ConversationId> => {
    const held = state.messages.find((message) => message.requestId === requestId) ?? (state.pendingSteers && Object.hasOwn(state.pendingSteers, requestId) ? state.pendingSteers[requestId] : undefined);
    if (held) return home(held);
    for (const id of ids) {
      if (await tx.submissionByRequest(id, `operator:${requestId}`) || await tx.submissionByRequest(id, `operator-steer:${requestId}`)) return id;
    }
    return ROOT_CONVERSATION_ID;
  };
  // Complete one promotion intent: abort the queued original, resubmit it as a steer
  // when scheduling allows, and clear the intent in the same durability as the answer.
  const finishSteer = async (requestId: string): Promise<SteerResult> => {
    const pending = (await read.snapshot(Operator, context))?.pendingSteers;
    const intent = pending && Object.hasOwn(pending, requestId) ? pending[requestId] : undefined;
    if (!intent) return "steered";
    const original = await read.submission(intent.submission, context);
    if (!original) throw new Error("operator steer submission is missing from storage");
    let record = await original.status(context);
    if (record.type !== "input" || record.conversationId !== home(intent) || record.requestId !== `operator:${requestId}`) throw new Error("operator steer submission identity changed");
    if (record.status === "queued") {
      await original.abort(context);
      record = await original.status(context);
    }
    const aborted = unplacedAbort(record);
    if (aborted) {
      if (!(await host.maySchedule())) return "steered";
      const conversation = await target(home(intent));
      // A replacement the run cap holds waits with its intent, and the next pass offers it again.
      const sent = await host.start(conversation.id, () => conversation.submit({ type: "input", requestId: `operator-steer:${requestId}`, content: MESSAGE_PREFIX + intent.text, whenBusy: "steer" }, context));
      if (!sent.started) return "steered";
    }
    await root.commit(async (tx) => { delete (await tx.doc(Operator)).pendingSteers?.[requestId]; }, context);
    return aborted ? "steered" : "already_placed";
  };
  const finishPendingSteers = async (): Promise<void> => {
    for (const requestId of Object.keys((await read.snapshot(Operator, context))?.pendingSteers ?? {})) await finishSteer(requestId);
  };
  return {
    idle: () => tail,
    read: readQueue,
    recoverSteers: () => onLine(finishPendingSteers),
    wanting: () => onLine(async () => {
      const state = await read.snapshot(Operator, context);
      const queued = (await read.inspect(context)).submissions.filter((item) => item.status === "queued" && /^operator(-steer)?:/.test(item.requestId ?? ""));
      return new Set([...(state?.messages ?? []).map((message) => home(message) as number), ...Object.values(state?.pendingSteers ?? {}).map((intent) => home(intent) as number), ...queued.map((item) => item.conversationId as number)]);
    }),
    drain: () => onLine(async () => {
      await finishPendingSteers();
      const messages = (await read.snapshot(Operator, context))?.messages ?? [];
      // The first idle submission starts a run, so Pi cannot reorder this buffer.
      messages.sort((a, b) => Number(b.mode === "steer") - Number(a.mode === "steer"));
      for (const { requestId, text, mode, conversation: at } of messages) {
        if (!(await host.maySchedule())) return;
        const conversation = await target(home({ conversation: at }));
        const sent = await host.start(conversation.id, () => conversation.submit({ type: "input", requestId: `operator:${requestId}`, content: MESSAGE_PREFIX + text, whenBusy: mode ?? "followUp" }, context));
        // The run cap holds this conversation: the message stays buffered, and later ones may still go elsewhere.
        if (!sent.started) continue;
        await root.commit(async (tx) => {
          const state = await tx.doc(Operator);
          state.messages = state.messages.filter((item) => item.requestId !== requestId);
        }, context);
      }
      const placed = new Set((await readQueue()).map((message) => message.requestId));
      await root.commit(async (tx) => {
        const state = await tx.doc(Operator);
        if (state.queuedOrder) state.queuedOrder = state.queuedOrder.filter((id) => placed.has(id));
      }, context);
    }),
    admit: ({ requestId, text, steer, conversation = ROOT_CONVERSATION_ID, alsoCommit }) => onLine(async () => {
      const ids = [...await host.ids(), conversation];
      return root.commit(async (tx) => {
      const state = await tx.doc(Operator);
      if (state.withdrawn && Object.hasOwn(state.withdrawn, requestId)) return true;
      // Request IDs are unique across conversations: one already sent to any of them is the same message.
      for (const id of ids) {
        if (await tx.submissionByRequest(id, `operator:${requestId}`) || await tx.submissionByRequest(id, `operator-steer:${requestId}`)) return true;
      }
      if (!state.messages.some((item) => item.requestId === requestId)) {
        if (conversation !== ROOT_CONVERSATION_ID && !(await tx.doc(Conversations)).open[String(conversation)]) return false;
        // A stored message with no conversation is the root's, so the root's own entries stay as they were.
        state.messages.push({ requestId, text, mode: steer ? "steer" : "followUp", ...(conversation === ROOT_CONVERSATION_ID ? {} : { conversation }) });
        state.queuedOrder = [...(state.queuedOrder ?? []), requestId];
        await alsoCommit?.(tx);
      }
      return true;
      }, context);
    }),
    promote: (requestId) => onLine(async (): Promise<SteerResult> => {
      const ids = await host.ids();
      // Capture legacy inbox order before withdrawal replaces its oldest ID.
      const order = (await readQueue()).map((message) => message.requestId);
      const admission = await root.commit(async (tx): Promise<SteerResult | "pending"> => {
        const state = await tx.doc(Operator);
        if (state.pendingSteers && Object.hasOwn(state.pendingSteers, requestId)) return "pending";
        const at = await locate(tx, state, requestId, ids);
        const replacement = await tx.submissionByRequest(at, `operator-steer:${requestId}`);
        if (replacement) return replacement.status === "queued" ? "steered" : "not_found";
        const original = await tx.submissionByRequest(at, `operator:${requestId}`);
        if (!original) {
          const buffered = state.messages.find((item) => item.requestId === requestId);
          if (!buffered) return "not_found";
          buffered.mode = "steer";
          state.queuedOrder = [...new Set([...order, ...(state.queuedOrder ?? [])])];
          return "steered";
        }
        if (original.status !== "queued") return "not_found";
        const item = (await tx.doc(InboxDoc, at)).items.find((queued) => queued.id === original.id);
        const input = item && operatorInput(item);
        if (!input) return "not_found";
        if (input.mode === "steer") return "steered";
        state.queuedOrder = [...new Set([...order, ...(state.queuedOrder ?? [])])];
        state.pendingSteers = { ...(state.pendingSteers ?? {}), [requestId]: { submission: original.id, text: input.text, ...(at === ROOT_CONVERSATION_ID ? {} : { conversation: at }) } };
        // Death after submit but before removing a buffer item may leave both.
        state.messages = state.messages.filter((message) => message.requestId !== requestId);
        return "pending";
      }, context);
      if (admission !== "pending") return admission;
      // The intent is durable. A transient recovery error cannot retract ACK.
      try { return await finishSteer(requestId); }
      catch (error) { host.log(`operator steer recovery: ${String(error)}`); return "steered"; }
    }),
    withdraw: (requestId) => onLine(async () => {
      const ids = await host.ids();
      return root.commit(async (tx): Promise<WithdrawResult> => {
        const state = await tx.doc(Operator);
        if (state.withdrawn && Object.hasOwn(state.withdrawn, requestId)) return "withdrawn";
        const at = await locate(tx, state, requestId, ids);
        const original = await tx.submissionByRequest(at, `operator:${requestId}`);
        const replacement = await tx.submissionByRequest(at, `operator-steer:${requestId}`);
        const intent = state.pendingSteers && Object.hasOwn(state.pendingSteers, requestId) ? state.pendingSteers[requestId] : undefined;
        if (intent && original?.id !== intent.submission) throw new Error("operator steer submission identity changed");
        // An aborted original is withdrawable only with its durable promotion
        // intent or replacement. Any placed/settled input wins the race.
        const records = [original, replacement].filter((record) => record !== undefined);
        if (records.some((record) => record.status !== "queued" && !(record === original && (intent || replacement) && unplacedAbort(record)))) return "already_placed";
        if (!records.length && !state.messages.some((message) => message.requestId === requestId)) return "not_found";
        // This is Pi's queued-abort transition, inside the SAME session transaction
        // as buffer/intent cleanup and the tombstone. Placement uses this line too.
        const inbox = await tx.doc(InboxDoc, at);
        const taken = new Set(records.map((record) => record.id));
        for (const record of records) if (record.status === "queued") tx.settleSubmission(record.id, { status: "unanswered", reason: "aborted" });
        inbox.items = inbox.items.filter((item) => !taken.has(item.id));
        state.messages = state.messages.filter((message) => message.requestId !== requestId);
        delete state.pendingSteers?.[requestId];
        if (state.queuedOrder) state.queuedOrder = state.queuedOrder.filter((id) => id !== requestId);
        state.withdrawn = { ...(state.withdrawn ?? {}), [requestId]: true };
        return "withdrawn";
      }, context);
    }),
  };
}

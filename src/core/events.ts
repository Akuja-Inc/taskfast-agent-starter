import type { Context } from "@earendil-works/chord/context";
import { defineDoc, type Conversation, type ConversationId, type Harness, type SubmissionId } from "@earendil-works/pi-durable";
import { createTimeout } from "retry";
import { eventProblem } from "./event.js";
import { Conversations, setNeeds, type RunClass } from "./conversation-list.js";
import { heldNotice } from "./funding.js";
import { Policy } from "./policy.js";
import type { Started } from "./run-cap.js";
import type { Json, MarketEvent } from "./types.js";

// `conversation` is where routing sent the event. It is committed before the first submit and kept through every
// retry, so a retry after a crash goes to the same conversation. A record admitted before routing has none, and is routed on its first pass.
export type EventWork = { event: Json; attempt: number; conversation?: ConversationId } & (
  | { kind: "admitted"; notBefore?: number }
  | { kind: "submitted" | "done" | "abandoned"; submission: SubmissionId }
);
// A failed event run is resubmitted after a jittered exponential delay, at most
// `retries` times, then abandoned. The due time is stored, so restarts keep it.
export const EVENT_RETRY = { retries: 5, factor: 2, minTimeout: 30_000, maxTimeout: 10 * 60_000, randomize: true };
export const Events = defineDoc<{ events: Record<string, EventWork> }>({
  kind: "taskfast.events", version: 1, scope: "session", checkpointWhen: () => false, initial: () => ({ events: {} }),
});

export interface EventWorkHost {
  conversation: Pick<Conversation, "commit" | "submit" | "id">;
  read: Pick<Harness, "snapshot" | "submission">;
  context: Context;
  now(): number;
  log(line: string): void;
  maySchedule(): Promise<boolean>;
  // Submits when the run cap lets the conversation start a run (or it already runs).
  start<S>(id: ConversationId, cls: RunClass, submit: () => Promise<S>): Promise<Started<S>>;
  // Where an event goes (plan 7.5), asked once per event and then kept on its record; absent, every event goes to `conversation`.
  route?(event: MarketEvent): Promise<ConversationId>;
  // The conversation a pinned event submits to, its run class and the text that opens one with no history.
  target?(id: ConversationId): Promise<{ cls: RunClass; submit: Conversation["submit"]; opening(): Promise<string> }>;
}

// Admission is durable before ACK. The host serializes advance passes through
// its scheduling gate; admission and owner retry commit independently of a pass.
export async function openEventWork(host: EventWorkHost) {
  const { conversation, read, context, now, log } = host;
  await conversation.commit(async (tx) => { await tx.doc(Events); }, context);
  return {
    admit: async (event: MarketEvent): Promise<void> => {
      const problem = eventProblem(event);
      if (problem) throw new Error(`event refused: ${problem}`);
      // A test delivery proves the endpoint works and is not work: acknowledged, never stored or routed.
      if (event.event === "test") return;
      await conversation.commit(async (tx) => {
        const state = await tx.doc(Events);
        const key = `event:${event.event_id}`;
        if (!Object.hasOwn(state.events, key)) {
          const json: Json = JSON.parse(JSON.stringify(event));
          state.events[key] = { kind: "admitted", event: json, attempt: 0 };
        }
      }, context);
    },
    advance: async (): Promise<void> => {
      const pending = await read.snapshot(Events, context);
      for (const [id, work] of Object.entries(pending?.events ?? {})) {
        if (work.kind === "done" || work.kind === "abandoned") continue;
        // Only this pass changes active work; retry changes abandoned records only.
        let current: EventWork = work;
        if (work.kind === "submitted") {
          const submission = await read.submission(work.submission, context);
          if (!submission) throw new Error("event submission is missing from storage");
          const result = await submission.status(context);
          if (result.status === "queued" || result.status === "placed") continue;
          current = await conversation.commit(async (tx): Promise<EventWork> => {
            const state = await tx.doc(Events);
            const event = state.events[id];
            if (result.status === "done") return state.events[id] = { ...event, kind: "done", submission: work.submission };
            if (event.attempt >= EVENT_RETRY.retries) {
              // The operator sees it on the conversation the event ran in; `retry` or Mark checked clears it.
              if (event.conversation !== undefined) await setNeeds(tx, event.conversation, { kind: "abandoned", text: `Event ${(event.event as { event?: unknown }).event ?? id} failed ${event.attempt + 1} model runs and was abandoned.`, at: new Date(now()).toISOString(), keys: [id] });
              return state.events[id] = { ...event, kind: "abandoned", submission: work.submission };
            }
            return state.events[id] = { kind: "admitted", event: event.event, attempt: event.attempt + 1, notBefore: now() + createTimeout(event.attempt, EVENT_RETRY), ...(event.conversation === undefined ? {} : { conversation: event.conversation }) };
          }, context);
          if (current.kind === "abandoned") log(`${id} abandoned after ${current.attempt + 1} failed model runs`);
        }
        if (current.kind !== "admitted" || (current.notBefore ?? 0) > now()) continue;
        if (!(await host.maySchedule())) continue;
        // The target is committed on the record before the first submit, so a crash between the two leaves the
        // event pinned to the conversation that has it, even if routing would answer differently by then.
        if (current.conversation === undefined && host.route) {
          const routed = await host.route(current.event as unknown as MarketEvent);
          await conversation.commit(async (tx) => {
            const event = (await tx.doc(Events)).events[id];
            if (event.kind === "admitted" && event.conversation === undefined) event.conversation = routed;
          }, context);
          current = { ...current, conversation: routed };
        }
        const target = host.target && current.conversation !== undefined ? await host.target(current.conversation) : undefined;
        const body = `Marketplace event:\n${JSON.stringify(current.event)}`;
        const content = target ? `${await target.opening()}${body}` : body;
        const draft = { type: "input" as const, requestId: `event:${id}:${current.attempt}`, content };
        // Request dedupe covers death between submit() and saving its ID here. An event the run cap holds
        // stays admitted, and the next pass offers it again.
        const sent = await host.start(current.conversation ?? conversation.id, target?.cls ?? "event", () => (target ? target.submit(draft, context) : conversation.submit(draft, context)));
        if (!sent.started) continue;
        const submission = sent.value;
        await conversation.commit(async (tx) => { (await tx.doc(Events)).events[id] = { kind: "submitted", event: current.event, attempt: current.attempt, submission: submission.id, ...(current.conversation === undefined ? {} : { conversation: current.conversation }) }; }, context);
      }
    },
    retry: async (eventId: string): Promise<void> => {
      await conversation.commit(async (tx) => {
        const state = await tx.doc(Events);
        const work = state.events[`event:${eventId}`];
        if (work?.kind !== "abandoned") throw new Error(`event ${eventId} is not abandoned`);
        // A new attempt number is a new request ID, not the failed run's dedupe key.
        // A retried event is no longer abandoned: its row stops asking about it, and keeps any other key it still holds.
        const index = await tx.doc(Conversations);
        const needs = work.conversation === undefined ? undefined : index.open[String(work.conversation)]?.needs;
        if (needs?.keys?.includes(`event:${eventId}`)) {
          const left = needs.keys.filter((key) => key !== `event:${eventId}`);
          // A question or a refusal waits on its own text, so only the key goes.
          if (needs.kind === "question" || needs.kind === "refused") {
            if (left.length) needs.keys = left; else delete needs.keys;
          } else if (!left.length) delete index.open[String(work.conversation)]!.needs;
          else {
            needs.keys = left;
            // A write that went uncertain later has its own, fuller text, which names no event and stays.
            if (needs.kind === "abandoned" || needs.text.includes(`Event ${eventId} failed its model runs`)) Object.assign(needs, heldNotice(left, (await tx.doc(Policy)).actions));
          }
          index.revision++;
        }
        state.events[`event:${eventId}`] = { kind: "admitted", event: work.event, attempt: work.attempt + 1, ...(work.conversation === undefined ? {} : { conversation: work.conversation }) };
      }, context);
    },
    // The conversations that have an admitted event due and still no run; an unrouted event names the root,
    // which is where a record from before routing goes.
    due: async (): Promise<ConversationId[]> => Object.values((await read.snapshot(Events, context))?.events ?? {}).filter((work) => work.kind === "admitted" && (work.notBefore ?? 0) <= now()).flatMap((work) => work.conversation === undefined && host.route ? [] : [work.conversation ?? conversation.id]),
    read: async (): Promise<Record<string, EventWork>> => (await read.snapshot(Events, context))?.events ?? {},
  };
}

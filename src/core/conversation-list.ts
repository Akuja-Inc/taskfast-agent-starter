import { defineDoc, defineDocFamily } from "@earendil-works/pi-durable";

// The conversation list document and its row types, apart from conversations.ts so the run cap can read it.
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
  // The opening input, kept until the gate pass has handed it to Pi. For a job or event conversation `text`
  // is the one line the code wrote; for an operator chat it is the operator's own words.
  first?: { requestId: string; text: string };
  // Job conversations only: the task, which side of it the agent is on, and the last state seen.
  taskId?: string;
  side?: "work" | "hire";
  jobState?: string;
  jobStateAt?: string;
  // When the 7-day close last tried to read this job's task, so one that keeps failing goes behind the rest.
  readAt?: string;
};
// A finished conversation as the month's archive keeps it. Written once; `doneAt` is when it left the list.
export type DoneRow = { id: number; kind: ConversationKind; title: string; createdAt: string; doneAt: string; reason?: string; taskId?: string };
export type Index = { initialized: boolean; open: Record<string, ConversationRow>; revision: number };

export const Conversations = defineDoc<Index>({
  kind: "taskfast.conversations", version: 1, scope: "session",
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
  initial: () => ({ initialized: false, open: {}, revision: 0 }),
});

// Which conversation holds a task or reserved a ledger action, one small document per key, so a write
// touches only its own key. `task:<task_id>` is the task's job conversation, set once and never moved;
// `action:<key>` is the conversation that reserved the action. Session-scoped and never evicted, like the
// ledger. `title` lets a done job conversation reopen under its old name.
export const Route = defineDocFamily<{ conversation: number; at: string; title?: string }, number>({
  kind: "taskfast.route", version: 1, scope: "session", family: true, checkpointWhen: () => false,
  initial: (conversation) => ({ conversation, at: "" }),
});

// Finished conversations by UTC month (`YYYY-MM`), written once each and never touched after the month ends.
export const Done = defineDocFamily<{ items: DoneRow[] }, string>({
  kind: "taskfast.done", version: 1, scope: "session", family: true,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
  initial: () => ({ items: [] }),
});

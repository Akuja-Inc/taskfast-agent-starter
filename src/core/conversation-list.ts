import { defineDoc, defineDocFamily, type ConversationId, type Tx } from "@earendil-works/pi-durable";

// The conversation list document and its row types, apart from conversations.ts so the run cap can read it.
export type ConversationKind = "operator" | "job" | "event" | "background";
export type JobStart = { taskId: string; side: "work" | "hire"; state: string; title?: string; line: string };
// What kind of work waits for a model run; the waiting line serves operator work first (run-cap.ts).
export type RunClass = ConversationKind;
// `keys` are the `operator.checked` keys the note stands for (a ledger action key, or `event:<id>`): checking the
// row marks them all checked, and checking one of them from the agent-level list clears the row.
export type Needs = { kind: "question" | "refused" | "uncertain" | "abandoned"; text: string; options?: string[]; at: string; keys?: string[] };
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
export const Route = defineDocFamily<{
  conversation: number; at: string; title?: string;
  finishedJob?: Pick<ConversationRow, "side" | "jobState" | "jobStateAt">;
}, number>({
  kind: "taskfast.route", version: 1, scope: "session", family: true, checkpointWhen: () => false,
  initial: (conversation) => ({ conversation, at: "" }),
});

// Finished conversations by UTC month (`YYYY-MM`), written once each and never touched after the month ends.
export const Done = defineDocFamily<{ items: DoneRow[] }, string>({
  kind: "taskfast.done", version: 1, scope: "session", family: true,
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
  initial: () => ({ items: [] }),
});

export const Retention = defineDoc<{ through: string; ranOn: string; keep: number }>({
  kind: "taskfast.retention", version: 1, scope: "session", checkpointWhen: () => false,
  initial: () => ({ through: "", ranOn: "", keep: 0 }),
});

// Records what waits on the operator, in the caller's commit. A conversation the list does not name
// has nobody to show it to, so nothing is written and the caller hears false.
export async function setNeeds(tx: Tx, conversation: ConversationId, needs: Needs): Promise<boolean> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(conversation)];
  if (!row) return false;
  // A note it replaces keeps its keys, so checking the row still checks what the earlier note stood for.
  const keys = [...new Set([...(row.needs?.keys ?? []), ...(needs.keys ?? [])])];
  // One slot: an unanswered question stays until the operator answers it, so a later note or question never replaces it.
  // The later note's keys wait on the question, and the answer puts them back as an uncertain note.
  if (row.needs?.kind === "question") {
    if (keys.length > (row.needs.keys?.length ?? 0)) { row.needs.keys = keys; index.revision++; }
    return true;
  }
  row.needs = { ...needs, ...(keys.length ? { keys } : {}) };
  row.activityAt = needs.at;
  index.revision++;
  return true;
}

// Removes a key that no longer waits on anyone. An uncertain note with no other key goes with it; a question stays.
export async function resolveNeed(tx: Tx, conversation: ConversationId, key: string): Promise<void> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(conversation)];
  if (!row?.needs?.keys?.includes(key)) return;
  const keys = row.needs.keys.filter((other) => other !== key);
  if (keys.length) row.needs.keys = keys;
  else if (row.needs.kind === "uncertain") delete row.needs;
  else delete row.needs.keys;
  index.revision++;
}

export async function stampBackground(tx: Tx, conversation: ConversationId, at: string): Promise<void> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(conversation)];
  if (row?.kind !== "background") return;
  row.activityAt = at;
  index.revision++;
}

import { defineDoc } from "@earendil-works/pi-durable";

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
  // The opening input, kept until the gate pass has handed it to Pi.
  first?: { requestId: string; text: string };
};
export type Index = { initialized: boolean; open: Record<string, ConversationRow>; revision: number };

export const Conversations = defineDoc<Index>({
  kind: "taskfast.conversations", version: 1, scope: "session",
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 50,
  initial: () => ({ initialized: false, open: {}, revision: 0 }),
});

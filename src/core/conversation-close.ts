import { ROOT_CONVERSATION_ID, type Tx } from "@earendil-works/pi-durable";
import { Conversations, Done, Route } from "./conversation-list.js";
import { Events } from "./events.js";
import { Operator } from "./operator.js";

export const NO_REPLY = "no reply";
export const DAY_RESET = "reset at 00:00 UTC";
export type Closing =
  | { why: "archive"; revision?: number }
  | { why: "finished"; busy: ReadonlySet<number> }
  | { why: "day reset"; busy: ReadonlySet<number> }
  | { why: "no reply"; before: number; routed: boolean };
export type Blocked = "not_found" | "not_archivable" | "changed" | "unsent" | "held";

export async function blocked(tx: Tx, id: number, how: Closing): Promise<Blocked | undefined> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(id)];
  if (!row) return "not_found";
  const waits = !!(row.first || row.needs || row.pendingRun);
  switch (how.why) {
    case "archive":
      // The earlier conversation holds the store's own commit line and the history from before conversations were routed; it stays listed.
      if (row.kind !== "operator" || id === ROOT_CONVERSATION_ID) return "not_archivable";
      if (how.revision !== undefined && how.revision !== index.revision) return "changed";
      return row.first ? "unsent" : undefined;
    case "finished":
      return row.kind !== "event" || waits || how.busy.has(id) ? "held" : undefined;
    case "day reset": {
      if (row.kind !== "background" || waits || how.busy.has(id)) return "held";
      if (Object.values((await tx.doc(Events)).events).some((work) => work.conversation === id && (work.kind === "admitted" || work.kind === "submitted"))) return "held";
      const { messages, pendingSteers } = await tx.doc(Operator);
      return [...messages, ...Object.values(pendingSteers ?? {})].some((item) => item.conversation === id) ? "held" : undefined;
    }
    case "no reply": {
      if (row.jobState !== "bid placed" || Date.parse(row.activityAt) >= how.before) return "held";
      const route = how.routed ? await tx.doc(Route, `task:${row.taskId}`, id) : undefined;
      return route?.conversation === id && route.finishedJob ? "held" : undefined;
    }
  }
}

export async function close(tx: Tx, id: number, how: Closing, at: string): Promise<"done" | Blocked> {
  const held = await blocked(tx, id, how);
  if (held) return held;
  const index = await tx.doc(Conversations);
  const row = index.open[String(id)]!;
  if (how.why === "no reply" && how.routed) {
    const route = await tx.doc(Route, `task:${row.taskId}`, id);
    const { side, jobState, jobStateAt } = row;
    if (route.conversation === id) route.finishedJob = { jobState, ...(side === undefined ? {} : { side }), ...(jobStateAt === undefined ? {} : { jobStateAt }) };
  }
  const reason = how.why === "day reset" ? DAY_RESET : how.why === "no reply" ? NO_REPLY : undefined;
  (await tx.doc(Done, at.slice(0, 7), "")).items.push({ id, kind: row.kind, title: row.title, createdAt: row.createdAt, doneAt: at, ...(reason ? { reason } : {}), ...(row.taskId ? { taskId: row.taskId } : {}) });
  delete index.open[String(id)];
  index.revision++;
  return "done";
}

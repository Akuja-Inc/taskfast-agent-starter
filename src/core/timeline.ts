import { createHash } from "node:crypto";
import type { Message, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { consoleProjection } from "../console-projection.js";
import { MESSAGE_PREFIX } from "./operator.js";
import { SUMMARY_OPENING } from "./summary.js";
import { UUID } from "./tools.js";

// What the console shows: each input the agent received, then its replies.
export type TurnKind = "poll" | "event" | "operator" | "resume" | "other";
export interface Turn { id: string; kind: TurnKind; at: number; text: string; event?: unknown; eventTaskId?: string; replies: Reply[]; complete?: boolean }
export interface Reply { text: string; calls: Call[]; tasks: TaskRef[] }
export type Outcome = "ok" | "failed" | "uncertain" | "pending";
export interface Call { id: string; name: string; arguments: unknown; outcome: Outcome; result?: string; error?: string; note?: string; comparable?: boolean }
export interface TaskRef { id: string; via: string; payoutApproval?: true; claimOutcome?: "ok" | "failed" }

const EVENT_PREFIX = "Marketplace event:\n";
const { TASK_GROUPS } = consoleProjection();
const text = (content: UserMessage["content"] | ToolResultMessage["content"]) =>
  typeof content === "string" ? content : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
function parse(value: string): unknown {
  try { return JSON.parse(value); } catch { return undefined; }
}
const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && key in value ? (value as Record<string, unknown>)[key] : undefined;

const taskUuid = (id: unknown): string | undefined => typeof id === "string" && UUID.test(id) ? id.toLowerCase() : undefined;

function classify(whole: string): Pick<Turn, "kind" | "text" | "event" | "eventTaskId"> {
  // A new conversation's first input starts with the open-work summary, which has no blank line; the input follows it.
  const content = whole.startsWith(SUMMARY_OPENING) && whole.includes("\n\n") ? whole.slice(whole.indexOf("\n\n") + 2) : whole;
  if (content.startsWith(EVENT_PREFIX)) {
    const text = content.slice(EVENT_PREFIX.length), event = parse(text);
    const eventTaskId = taskUuid(field(event, "task_id"));
    return { kind: "event", text, event, ...(eventTaskId ? { eventTaskId } : {}) };
  }
  if (content.startsWith(MESSAGE_PREFIX)) return { kind: "operator", text: content.slice(MESSAGE_PREFIX.length) };
  if (content.startsWith("Check your marketplace work")) return { kind: "poll", text: content };
  if (content.startsWith("Resume your queued marketplace work")) return { kind: "resume", text: content };
  return { kind: "other", text: content };
}
// Policy answers a write with { uncertain } or { failed | refused | error }; a read's error is { error }.
// A repeated uncertain write comes back { skipped: "outcome unknown; ..." }: nothing ran
// and the earlier attempt's result is not known, so show it as uncertain, not ok.
function settle(call: Call, message: ToolResultMessage): void {
  // A stored result can carry text parts beyond the tool's own (the engine appends a
  // diagnostics text part), so parse each text part until one yields the JSON body.
  const parts = typeof message.content === "string" ? [message.content] : message.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
  let body = parts.join("");
  let value: unknown;
  for (const part of parts) {
    value = parse(part);
    if (value !== undefined) { body = part; break; }
  }
  const skipped = field(value, "skipped");
  const repeated = typeof skipped === "string" && skipped.startsWith("outcome unknown") ? skipped : undefined;
  const problem = field(value, "uncertain") ?? field(value, "failed") ?? field(value, "refused") ?? field(value, "error");
  call.outcome = field(value, "uncertain") !== undefined || repeated !== undefined ? "uncertain" : message.isError || problem !== undefined ? "failed" : "ok";
  // Extra diagnostics or non-text parts may mean truncation or omitted information.
  // Preserve the existing display result, but never use it to prove equivalence.
  call.comparable = call.outcome === "ok" && parts.length === 1 &&
    (typeof message.content === "string" || message.content.length === 1);
  if (call.outcome === "ok") call.result = body;
  else {
    call.error = typeof problem === "string" ? problem : repeated ?? body;
    const note = field(value, "note");
    if (typeof note === "string") call.note = note;
  }
}
function taskIds(call: Call): string[] {
  const ids = [field(call.arguments, "task_id")];
  if (call.name === "post_task" && call.result) {
    const posted = parse(call.result);
    ids.push(field(field(posted, "task"), "id"), field(posted, "task_id"), field(posted, "id"));
  }
  return ids.map(taskUuid).filter((id) => id !== undefined);
}

export function buildTimeline(messages: readonly Message[]): Turn[] {
  const turns: Turn[] = [];
  const calls = new Map<string, { call: Call; reply: Reply }>();
  for (const message of messages) {
    if (message.role === "user") {
      // Hash the full originating input, never its display text, position or later replies.
      const id = createHash("sha256").update(JSON.stringify([message.timestamp, message.content])).digest("hex");
      turns.push({ id, ...classify(text(message.content)), at: message.timestamp, replies: [], complete: false });
      continue;
    }
    const turn = turns.at(-1);
    if (!turn) continue;
    if (message.role === "assistant") {
      turn.complete = message.stopReason === "stop";
      const reply: Reply = { text: message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""), calls: [], tasks: [] };
      for (const part of message.content) {
        if (part.type !== "toolCall") continue;
        const call: Call = { id: part.id, name: part.name, arguments: part.arguments, outcome: "pending" };
        reply.calls.push(call);
        calls.set(part.id, { call, reply });
      }
      turn.replies.push(reply);
      continue;
    }
    if (message.role !== "toolResult") continue;
    const match = calls.get(message.toolCallId);
    if (!match) continue;
    const { call, reply } = match;
    settle(call, message);
    for (const id of taskIds(call)) {
      const existing = reply.tasks.find((task) => task.id === id);
      const ref: TaskRef = existing ?? { id, via: call.name };
      if (!existing) reply.tasks.push(ref);
      else if (call.name === "escrow_payout_approval") {
        if (!Object.hasOwn(TASK_GROUPS, ref.via)) ref.via = call.name;
        else if (ref.via !== call.name) ref.payoutApproval = true;
      }
      if (call.name === "task_claim" && (call.outcome === "ok" || (call.outcome === "failed" && ref.claimOutcome !== "ok"))) ref.claimOutcome = call.outcome;
    }
  }
  return turns;
}

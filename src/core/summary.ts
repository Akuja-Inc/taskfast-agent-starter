import type { ConversationRow } from "./conversation-list.js";
import type { EventWork } from "./events.js";
import type { Action } from "./money.js";
import { oneLine } from "./notes.js";
import { SUMMARY_OPENING } from "./timeline-markers.js";
import type { Limits } from "./types.js";

// The open-work summary a new conversation starts with, beside the shared memory the system prompt carries.
// A pure function of documents the kit already holds, so creating a conversation never waits on the CLI.
export const SUMMARY_MAX_BYTES = 4096;
export { SUMMARY_OPENING };
const JOBS = 20;
const CARE = 10;
const EVENTS = 10;
const NEEDS = 10;

export interface SummaryInput {
  now: Date;
  open: Record<string, ConversationRow>;
  actions: Record<string, Action>;
  spend: Record<string, number>;
  limits?: Limits;
  events: Record<string, EventWork>;
}

// Every value is one line and cut short, so text from an event or a peer cannot forge a line of its own.
const one = (text: string, max = 160): string => { const flat = oneLine(text).trim(); return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat; };
const newest = <T,>(items: T[], at: (item: T) => string): T[] => [...items].sort((a, b) => (at(a) < at(b) ? 1 : at(a) > at(b) ? -1 : 0));

export function openWorkSummary(input: SummaryInput): string {
  const { now, open, actions, spend, limits, events } = input;
  const rows = Object.values(open);
  const jobs = newest(rows.filter((row) => row.kind === "job"), (row) => row.activityAt);
  const care = newest(Object.entries(actions).filter(([, action]) => action.status === "uncertain" || action.status === "reserved"), ([, action]) => action.at);
  const waiting = Object.entries(events).filter(([, work]) => work.kind === "admitted" || work.kind === "submitted");
  const needs = newest(rows.filter((row) => row.needs), (row) => row.needs!.at);
  const today = now.toISOString().slice(0, 10);
  const states = new Map<string, number>();
  for (const job of jobs) states.set(job.jobState ?? "unknown", (states.get(job.jobState ?? "unknown") ?? 0) + 1);

  // Lines in the order they keep their place; `omitted` counts items a cap or the byte limit left out.
  const lines: string[] = [`${SUMMARY_OPENING}${now.toISOString().slice(0, 19)}Z; read current state before acting.`];
  let omitted = 0;
  const section = (heading: string, items: string[], cap: number) => {
    if (!items.length) return;
    lines.push(heading, ...items.slice(0, cap).map((item) => `- ${item}`));
    omitted += Math.max(0, items.length - cap);
  };
  section(`Open jobs (${jobs.length}):`, jobs.map((job) => `${one(job.title, 80)} | task ${one(job.taskId ?? "none", 40)} | ${one(job.jobState ?? "unknown", 40)} | last activity ${job.activityAt}`), JOBS);
  if (states.size) lines.push(`Jobs by last seen state: ${[...states].map(([state, count]) => `${count} ${one(state, 40)}`).join(", ")}`);
  section("Actions that need care:", care.map(([key, action]) => `${one(key, 80)} | ${action.status} | ${action.at}`), CARE);
  const money = Object.entries(limits ?? {}).map(([name, value]) => `${name} ${value}`).join(", ");
  lines.push(`Committed today (${today}): ${spend[today] ?? 0}${money ? `; limits: ${money}` : ""}`);
  section("Events not yet handled:", waiting.map(([key, work]) => `${one(key, 80)} | ${work.kind}`), EVENTS);
  section("Waiting on your operator:", needs.map((row) => `${one(row.title, 80)} | ${row.needs!.kind}: ${one(row.needs!.text)}`), NEEDS);

  // Keep whole lines, leaving room for the closing "and N more" line when anything is cut.
  const bytes = (text: string) => Buffer.byteLength(text, "utf8");
  const more = (count: number) => `and ${count} more`;
  const kept: string[] = [];
  let used = 0;
  for (const [n, line] of lines.entries()) {
    const closing = omitted + (lines.length - n - 1) > 0 ? bytes(`\n${more(omitted + lines.length - n)}`) : 0;
    if (used + bytes(line) + (kept.length ? 1 : 0) + closing > SUMMARY_MAX_BYTES) { omitted += lines.length - n; break; }
    used += bytes(line) + (kept.length ? 1 : 0);
    kept.push(line);
  }
  if (omitted) kept.push(more(omitted));
  return kept.join("\n");
}

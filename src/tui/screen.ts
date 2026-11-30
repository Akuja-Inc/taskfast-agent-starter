// What the terminal UI draws, worked out from one console view. Pure: no terminal,
// no network. It runs only the shared projection, which has no imports of its own.
import { consoleProjection } from "../console-projection.js";
import type { AgentRosterEntry } from "../console-lifecycle.js";
import type { ConsoleView } from "../console.js";
import type { Call, Turn } from "../core/timeline.js";

// Escape and control sequences (OSC titles and hyperlinks, DCS, CSI, two-byte escapes),
// then any other control character but tab and newline. Server and model text pass
// through here, so a message can't move the cursor, retitle the window or add a link.
// The one link a reply can add is a markdown http(s) link, which app.tsx draws with its
// address printed beside it.
const CONTROL = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[P^_X][\s\S]*?(?:\x1b\\|\x07|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]?|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
export const clean = (text: string): string => text.replace(CONTROL, "");

// Below this many columns the sidebar and alerts fold away behind `i` and `a`.
export const NARROW = 100;
export const projection = consoleProjection();
export const environmentBanner = projection.banner;
export function startupScreen(agent: AgentRosterEntry) {
  return {
    title: agent.state === "stopped" ? "Agent stopped" : agent.state === "starting" ? "Agent starting" : "Loading agent",
    detail: agent.state === "stopped" ? clean(agent.reason) : agent.state === "starting" && agent.phase === "waiting-for-close"
      ? "Waiting for the previous attempt to close. The store stays protected."
      : agent.state === "starting" ? "Opening the agent. Other agents can keep running." : "Loading the durable agent view.",
    action: agent.state === "stopped" ? "R retry startup" : agent.state === "starting" ? "x cancel startup" : "",
  };
}
const TAG = { poll: "POLL", event: "EVENT", operator: "YOU", resume: "RESUME", other: "INPUT" } as const;
const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined);
const json = (value: unknown) => clean(typeof value === "string" ? value : JSON.stringify(value, null, 2) ?? "");
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

const { money } = projection;
export const taskLink = projection.taskLink;

function task(view: ConsoleView, id: string) {
  const parts = projection.taskParts(view, id);
  if (parts.error !== undefined) return { title: clean(parts.title), summary: `could not read: ${clean(parts.error)}` };
  return { title: clean(parts.title), summary: clean([parts.status, parts.budget && `budget ${parts.budget}`, parts.worker ? "worker assigned" : undefined].filter(Boolean).join(" · ")) };
}
function badge(calls: Call[]): string | undefined {
  if (!calls.length) return undefined;
  const failed = calls.filter((call) => call.outcome === "failed").length;
  const uncertain = calls.filter((call) => call.outcome === "uncertain").length;
  return [plural(calls.length, "tool call"), failed ? `${failed} failed` : "", uncertain ? `${uncertain} uncertain` : ""].filter(Boolean).join(" · ");
}
function eventTask(turn: Turn): string | undefined {
  const taskId = turn.kind === "event" ? field(turn.event, "task_id") : undefined;
  return typeof taskId === "string" ? taskId : undefined;
}
function eventLink(env: ConsoleView["env"], turn: Turn): string | undefined {
  const taskId = eventTask(turn);
  // Match reply-task validation without importing host runtime code into the TUI.
  return taskId !== undefined && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(taskId) ? taskLink(env, taskId) : undefined;
}
function title(turn: Turn): string {
  if (turn.kind !== "event") return clean(turn.text);
  const name = field(turn.event, "event");
  const taskId = eventTask(turn);
  return clean(`${typeof name === "string" ? name : "event"}${taskId ? ` · task ${taskId}` : ""}`);
}

export type Screen = ReturnType<typeof screen>;
export function screen(view: ConsoleView, width: number, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const op = view.operator;
  const spent = projection.spend(view, today);
  const turns = view.timeline.map((turn) => ({
    key: projection.turnKey(turn),
    tag: TAG[turn.kind],
    at: turn.at,
    title: title(turn),
    link: eventLink(view.env, turn),
    raw: turn.kind === "event" ? json(turn.event ?? turn.text) : undefined,
    replies: turn.replies.map((reply, r) => ({
      key: projection.replyKey(turn, reply, r),
      text: clean(reply.text),
      badge: badge(reply.calls),
      calls: reply.calls.map((call) => ({ name: clean(call.name), outcome: call.outcome, arguments: clean(JSON.stringify(call.arguments)), error: call.error === undefined ? undefined : clean(call.error) })),
      tasks: reply.tasks.map((ref) => {
        const { title: name, summary } = task(view, ref.id);
        const link = taskLink(view.env, ref.id);
        return { id: ref.id, via: clean(ref.via).toUpperCase(), title: name, summary, link };
      }),
    })),
  }));
  return {
    banner: projection.banner(view.env),
    state: op.paused ? `paused · ${projection.waiting(view)} waiting` : "running",
    frozen: op.frozen,
    freeze: projection.frozen,
    narrow: width < NARROW,
    spend: {
      today: money(spent.spent),
      limit: spent.limit === undefined ? undefined : money(spent.limit),
      uncertain: money(spent.uncertain),
    },
    attention: view.attention.map((item) => {
      if (item.kind === "uncertain") return { kind: item.kind, id: item.id, title: `UNCERTAIN ${clean(item.id)}`, detail: `${money(item.amount)} is counted as spent and will not be retried. Check the task on TaskFast, then mark it checked.`, keys: "c mark checked" };
      if (item.kind === "abandoned") {
        const name = field(item.event, "event");
        return { kind: item.kind, id: item.id, title: `ABANDONED ${clean(typeof name === "string" ? name : item.id)} · ${item.attempts} attempts failed`, detail: "Run again queues one fresh attempt.", keys: "R run again · r raw event", raw: json(item.event) };
      }
      return { kind: item.kind, id: item.id, title: `DEAD-LETTERED ${clean(item.reason)}`, detail: `The stream gave up on this event at ${clean(item.at)} and acknowledged it.`, keys: "c mark checked", raw: json(item.line) };
    }),
    turns,
    sidebar: {
      queued: view.queuedMessages.map(({ requestId, text, mode }) => ({ requestId, text: clean(text), mode, label: mode === "steer" ? "Steer" : "Follow-up" })),
      readiness: projection.readiness(view).map((check) => ({ ...check, detail: clean(check.detail) })),
      tasks: Object.fromEntries(Object.entries(projection.taskGroups(view)).map(([name, refs]) => [name, refs.map((ref) => ({ id: ref.id, title: task(view, ref.id).title, link: taskLink(view.env, ref.id) }))])) as Record<"POSTED" | "BIDDING" | "WORKING ON", { id: string; title: string; link: string }[]>,
      orders: op.orders.map(clean),
    },
  };
}

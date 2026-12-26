// What the terminal UI draws, worked out from one console view. Pure: no terminal,
// no network. It runs only the shared projection, which has no imports of its own.
import { consoleProjection } from "../console-projection.js";
import type { AgentRosterEntry } from "../console-lifecycle.js";
import type { ConsoleView } from "../console.js";
import type { ListPage, ListRow } from "../core/conversations.js";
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
  const taskId = turn.kind === "event" ? turn.eventTaskId ?? field(turn.event, "task_id") : undefined;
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
      key: projection.rowKey(turn, r),
      text: clean(reply.text),
      badge: badge(reply.calls),
      calls: reply.calls.map((call) => ({ name: clean(call.name), outcome: call.outcome, arguments: clean(JSON.stringify(call.arguments)), error: call.error === undefined ? undefined : clean(call.note ? `${call.error} · ${call.note}` : call.error) })),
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
    // Run slots in use and the waiting line, once any conversation runs or waits.
    slots: view.conversations.counts.running || view.conversations.line.total ? ` · ${view.conversations.slots.running.length} of ${view.conversations.slots.limit}${view.conversations.line.total ? ` · ${view.conversations.line.total} waiting` : ""}` : "",
    frozen: op.frozen,
    freeze: projection.frozen,
    narrow: width < NARROW,
    spend: {
      today: money(spent.spent),
      limit: spent.limit === undefined ? undefined : money(spent.limit),
      uncertain: money(spent.uncertain),
    },
    attention: view.attention.map((item) => {
      if (item.kind === "uncertain") return { kind: item.kind, id: item.id, title: `UNCERTAIN ${clean(item.id)}`, detail: clean(projection.payoutApprovalAlert(item.id) ?? `${money(item.amount)} is counted as spent and will not be retried${item.id.startsWith("escrow:") ? " without proof that no deposit was sent" : ""}. Check the task on TaskFast, then mark it checked.`), keys: "c mark checked" };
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

// The conversation list and the selected conversation's heading, from the same view and pages the console draws.
// The label tables repeat the page's (console-page.ts) because the page embeds its own source and this module
// imports no host code but types.
export type Pages = { needs?: ListPage; active?: ListPage; done?: ListPage };
export type Folds = { today: boolean; earlier: boolean };
// Outer width of the list column; its text has a border and a space on each side.
export const COLUMN = 42;
const INNER = COLUMN - 4;
const NEEDS = { question: ["ASKED YOU", "warn"], refused: ["RULE STOPPED IT", "bad"], uncertain: ["UNCERTAIN", "warn"], abandoned: ["ABANDONED", "bad"] } as const;
const KIND = { operator: "CHAT", job: "JOB", event: "EVENT", background: "BACKGROUND" } as const;
// Chips keep a job's life order whatever order the counts arrive in; a state the page does not know goes last.
const STATE_ORDER = ["bid placed", "bid accepted", "assigned", "working", "delivered", "in review", "settling", "disputed", "paid", "posted", "closed", "chats"];
const rank = (key: string) => (STATE_ORDER.includes(key) ? STATE_ORDER.indexOf(key) : STATE_ORDER.length);
const DAY_MS = 24 * 3600_000;
const num = (n: number) => n.toLocaleString("en-US");
const fit = (text: string, width: number) => (width <= 0 ? "" : text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text);
const needsOf = (needs: NonNullable<ListRow["needs"]>) => NEEDS[needs.kind] ?? ([needs.kind.toUpperCase(), "warn"] as const);
const shortTask = (id: string) => (id.length > 8 ? `${id.slice(0, 8)}…` : id);
// "just now", or how long ago in minutes, hours or days: "3m ago".
export const since = (at: string | number, now: Date): string => { const text = ago(at, now); return text === "now" ? "just now" : `${text} ago`; };
export function ago(at: string | number, now: Date): string {
  const ms = Math.max(0, now.getTime() - (typeof at === "number" ? at : Date.parse(at)));
  const m = Math.floor(ms / 60_000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

// The job-state chips: All, then each state with rows, in life order. `t` steps through them.
export function chips(view: ConsoleView): { key: string; label: string; n: number }[] {
  const c = view.conversations;
  const states = Object.entries(c.byState).filter(([, n]) => n > 0).sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : 1));
  return [{ key: "", label: "All", n: c.counts.needs + c.counts.active }, ...states.map(([key, n]) => ({ key, label: key.charAt(0).toUpperCase() + key.slice(1), n }))];
}
// The filter line: the chosen chip first and marked, then the rest, cut to the column.
export function filterLine(view: ConsoleView, state: string, width = COLUMN): string {
  const all = chips(view);
  const chosen = all.find((chip) => chip.key === state);
  const ordered = chosen && state ? [chosen, ...all.filter((chip) => chip !== chosen)] : all;
  return fit(`t ${ordered.map((chip, at) => `${at === 0 && state ? "▸" : ""}${chip.label} ${num(chip.n)}`).join(" · ")}`, width - 4);
}

export type ListItem =
  | { kind: "band"; text: string }
  | { kind: "note"; text: string }
  | { kind: "fold"; key: string; open: boolean; text: string; cursor: boolean }
  | { kind: "more"; key: string; text: string; cursor: boolean }
  | { kind: "row"; key: string; id: number; open: boolean; cursor: boolean; lead: string; bang?: "warn" | "bad"; needs?: string; options?: string[]; title: string; gap: string; right: string; live: boolean; sub: string };
export type ListInput = { pages: Pages; q: string; state: string; folds: Folds; open?: number; cursor?: string; focused: boolean; now?: Date; width?: number };

// One list row as two lines: the title with its place or age, then what it is and what it waits for.
function row(view: ConsoleView, band: string, item: ListRow, input: ListInput, now: Date): ListItem {
  const c = view.conversations;
  const running = band === "slots" || c.slots.running.some((r) => r.id === item.id);
  const waiting = c.line.rows.find((r) => r.id === item.id);
  const place = waiting ? waiting.place : !running && item.state === "waiting" ? item.place : undefined;
  const right = running ? "● run" : place ? `wait #${place}` : ago(item.done?.at ?? item.activityAt, now);
  const key = `${band}:${item.id}`;
  const cursor = input.focused && input.cursor === key;
  const inner = (input.width ?? COLUMN) - 4;
  const bang = item.needs ? needsOf(item.needs)[1] : undefined;
  const lead = `${cursor ? "▶" : item.id === input.open ? "›" : " "} ${bang ? "! " : ""}`;
  const room = inner - lead.length - right.length - 1;
  const title = fit(clean(item.title), room);
  const kind = KIND[item.kind] ?? "EVENT";
  const sub = item.needs
    ? `${needsOf(item.needs)[0]} · ${clean(item.needs.text)}`
    : [kind, item.state === "done" ? "DONE" : item.jobState ? item.jobState.toUpperCase() : undefined, item.taskId ? `task ${shortTask(item.taskId)}` : undefined, item.done?.reason].filter(Boolean).join(" · ");
  return { kind: "row", key, id: item.id, open: item.id === input.open, cursor, lead, bang, needs: item.needs?.kind, options: item.needs?.options, title, gap: " ".repeat(Math.max(1, room - title.length + 1)), right, live: running, sub: fit(`  ${sub}`, inner) };
}

// Everything the column draws, top to bottom. The needs rows and the slots and waiting line come from the pushed
// view; active and done come by page and show "Loading…" until their page arrives.
export function listing(view: ConsoleView, input: ListInput): ListItem[] {
  const c = view.conversations, now = input.now ?? new Date();
  const picked = !!(input.q || input.state);
  const needs = picked ? input.pages.needs : { rows: c.needs };
  const { active, done } = input.pages;
  const earlier = [done, active, input.pages.needs].map((p) => p?.counts).find((n) => n && n.doneEarlier !== undefined);
  const since = now.getTime() - DAY_MS;
  const doneRows = (today: boolean) => (done ? done.rows.filter((r) => (Date.parse(r.done ? r.done.at : r.activityAt) >= since) === today) : []);
  const items: ListItem[] = [];
  const bandLine = (text: string) => { if (items.length) items.push({ kind: "note", text: "" }); items.push({ kind: "band", text }); };
  const rows = (band: string, list: ListRow[], empty: string) => {
    if (!list.length) items.push({ kind: "note", text: empty });
    for (const item of list) items.push(row(view, band, item, input, now));
  };
  bandLine(picked ? "NEEDS YOU · matching" : `NEEDS YOU · ${num(c.counts.needs)}`);
  if (needs) rows("needs", needs.rows, picked ? "No match needs you." : "Nothing waits on you."); else items.push({ kind: "note", text: "Loading…" });
  if (!picked && c.line.total >= c.slots.limit) {
    bandLine(`MODEL SLOTS · ${c.slots.running.length} of ${c.slots.limit} running`);
    rows("slots", c.slots.running, "No conversation is running.");
    bandLine(`WAITING LINE · ${num(c.line.total)}`);
    rows("line", c.line.rows, "Nobody waits.");
  }
  bandLine(picked ? "ACTIVE · matching" : `ACTIVE · ${num(c.counts.active)} · ${c.counts.running} running · ${c.counts.waiting} waiting`);
  if (active) {
    rows("active", active.rows, picked ? "No match." : "No active conversations.");
    if (active.next) items.push({ kind: "more", key: "more:active", text: picked ? "… more · enter shows 50 more" : `… ${num(Math.max(0, c.counts.active - active.rows.length))} more · newest activity first · enter`, cursor: input.focused && input.cursor === "more:active" });
  } else items.push({ kind: "note", text: "Loading…" });
  const fold = (which: keyof Folds, title: string, tail: string, n: number | undefined) => {
    const open = input.folds[which];
    if (which === "today") items.push({ kind: "note", text: "" });
    items.push({ kind: "fold", key: `fold:${which}`, open, cursor: input.focused && input.cursor === `fold:${which}`, text: `${open ? "▾" : "▸"} ${title}${n === undefined ? "" : ` · ${num(n)}`}${tail}` });
    if (!open) return;
    if (!done) return void items.push({ kind: "note", text: "Loading…" });
    rows(`done-${which}`, doneRows(which === "today"), picked ? "No match here." : "None.");
    if (done.next) items.push({ kind: "more", key: `more:done-${which}`, text: "… enter shows 50 more", cursor: input.focused && input.cursor === `more:done-${which}` });
  };
  fold("today", "DONE TODAY", "", picked ? undefined : c.counts.doneToday);
  fold("earlier", "DONE EARLIER", " · search to find", !picked && earlier ? earlier.doneEarlier : undefined);
  return items;
}
// The keys j and k step through: rows, folds and "show more" lines, in the order drawn.
export const stops = (items: ListItem[]): string[] => items.flatMap((item) => (item.kind === "row" || item.kind === "fold" || item.kind === "more" ? [item.key] : []));
// The conversations [ and ] step through: the rows on screen, once each, in the order drawn. A folded Done section has no rows.
export const visibleIds = (items: ListItem[]): number[] => [...new Set(items.flatMap((item) => (item.kind === "row" ? [item.id] : [])))];

// The selected conversation's box title and facts. The pill is the job's last seen state, else what waits on the
// operator, else DONE; the words after it say what the conversation is doing now.
export function heading(selected: ConsoleView["selected"], width: number, now = new Date(), missing = false) {
  if (!selected) return { title: missing ? "Conversation not on this agent's list" : "Loading conversation…", facts: [] as string[], note: undefined as string | undefined, pill: undefined };
  const pill = selected.jobState ? selected.jobState.toUpperCase() : selected.needs ? needsOf(selected.needs)[0] : selected.state === "done" ? "DONE" : undefined;
  const live = selected.state === "running" ? "● running" : selected.state === "waiting" ? `waiting${selected.place ? ` #${selected.place}` : ""}` : selected.state === "done" ? (selected.kind === "job" ? "job finished" : "finished") : selected.state === "needs-you" ? "needs you" : "idle";
  const tail = ` · ${live}`, badge = pill ? ` [${pill}]` : "";
  const title = `${fit(clean(selected.title), Math.max(8, width - 4 - badge.length - tail.length))}${badge}${tail}`;
  const kind = KIND[selected.kind] ?? "EVENT";
  const side = selected.side === "work" ? "you work" : selected.side === "hire" ? "you hire" : undefined;
  const facts = [
    [kind, side, selected.taskId ? `task ${shortTask(selected.taskId)}` : undefined, selected.kind === "operator" ? `started ${since(selected.createdAt, now)}` : undefined, selected.kind === "operator" && !selected.taskId ? "no job linked" : undefined,
      selected.jobStateAt ? `last seen ${since(selected.jobStateAt, now)}` : undefined, selected.done ? `done ${since(selected.done.at, now)}${selected.done.reason ? ` · ${clean(selected.done.reason)}` : ""} · read-only` : undefined].filter(Boolean).join(" · "),
  ];
  // What waits on the operator is the one line that must be read whole, so it wraps instead of being cut.
  const note = selected.needs ? `${needsOf(selected.needs)[0]} · ${clean(selected.needs.text)}${selected.needs.options?.length ? ` · options: ${selected.needs.options.map((option, n) => `${n + 1} ${clean(option)}`).join(" | ")}` : ""}` : undefined;
  if (selected.startedWith) facts.push(`Started fresh with shared memory and open work · ${(selected.startedWith.bytes / 1024).toFixed(1)} KB of ${(selected.startedWith.max / 1024).toFixed(0)} KB`);
  return { title, facts, note, pill };
}

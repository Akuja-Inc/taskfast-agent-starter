// What each key does in the terminal UI. Pure: it returns the next UI state and at
// most one effect for the app to carry out. Every change to an agent is a console API
// call; the UI never sets an amount and quitting never touches the host.
import type { AgentRosterEntry, StartupAction } from "../console-lifecycle.js";
import { consoleProtocol, type RefusalName } from "../console-protocol.js";
import type { ConsoleView } from "../console.js";
import type { AgentSpec } from "../core/types.js";
import { chips, clean, listing, projection, screen, stops, taskLink, visibleIds, type Folds, type ListItem, type Pages } from "./screen.js";

export interface Ui {
  tab: "timeline" | "settings";
  agent: number;
  panel: "list" | "timeline" | "note" | "attention" | "queue" | "orders" | "fields";
  // Never fall back to an index when a selected message leaves during a refresh.
  queuedRequestId?: string;
  // Selected timeline item (a reply, or a turn without one) and alert.
  reply: number;
  alert: number;
  // Replies whose tool calls show, and turns or alerts whose raw event shows.
  open: string[];
  raw: string[];
  // A question waiting for y or n.
  confirm?: { kind: "freeze" } | { kind: "save"; lines: string[] } | { kind: "archive"; id: number; title: string };
  help: boolean;
  // Narrow terminals fold these away: the agent panel, the conversation list and the alerts. Wide ones always show the list.
  sidebar: boolean;
  listOpen: boolean;
  alerts: boolean;
  // The conversation shown; none until the first view names the default. The list's cursor is a stop key (`needs:5`, `fold:today`).
  conversation?: number;
  cursor?: string;
  // Search text, the job-state filter and the folded sections of the list.
  q: string;
  state: string;
  folds: Folds;
  // Which line has the keyboard. The message composer also handles Ctrl+S.
  editing?: "message" | "new" | "search" | "answer" | "order" | "orderEdit" | Field;
  messageText: string;
  newText: string;
  // The question being answered: its conversation, the options it offers, and the text typed so far.
  answer?: { id: number; options: string[]; text: string };
  // Settings: selected order and field, and the agent file being edited.
  order: { index: number; revision: number };
  field: number;
  draft?: AgentSpec;
  draftLimits?: AgentSpec["limits"];
}
export type Effect =
  | { kind: "call"; method: "POST" | "PUT" | "DELETE"; action: string; body?: unknown }
  | { kind: "draft"; row?: OrderRow }
  | { kind: "carry"; index: number; expect: string; revision: number }
  | { kind: "notice"; text: string }
  | { kind: "message"; text: string; mode: MessageMode }
  | { kind: "open"; url: string }
  | { kind: "agent"; index: number }
  | { kind: "conversation"; id: number }
  // `reset` drops the pages already loaded: a new filter or search; a fold only loads Done.
  | { kind: "list"; reset: boolean }
  | { kind: "more"; section: "active" | "done" }
  | { kind: "create"; text: string }
  | { kind: "answer"; id: number; text: string; revision: number }
  | { kind: "startup"; intent: StartupAction }
  | { kind: "retry" }
  // Scrolls what waits on the operator, when it is taller than its place: a page up or down, or an end.
  | { kind: "note"; by: number }
  | { kind: "quit" };
export type OrderRow = { index: number; expect: string; revision: number };
export const initialUi = (agent = 0): Ui => ({ agent, tab: "timeline", panel: "timeline", reply: 0, alert: 0, open: [], raw: [], help: false, sidebar: false, listOpen: false, alerts: false, q: "", state: "", folds: { today: false, earlier: false }, order: { index: 0, revision: -1 }, field: 0, messageText: "", newText: "" });

export type MessageMode = ConsoleView["queuedMessages"][number]["mode"];
const ALREADY_PLACED = "The agent already has this message.";
const LIMITS_CHANGED = "Limits changed elsewhere. Esc drops this draft and shows the current limits.";
// The one refusal the TUI rewords: a save drafted against limits that changed elsewhere.
export function specError(status: number | undefined, reason: string, refusal: RefusalName | undefined = consoleProtocol().older(status, reason)): string {
  return refusal === "limits_changed" ? LIMITS_CHANGED : reason;
}

// The agent.json fields the settings page edits, in the order it lists them. INSTRUCTIONS.md is
// multi-line text, so only the web console edits it.
export const FIELDS = ["temperament", "perJobUsd", "dailyUsd", "competence", "diligence", "priceSensitivity"] as const;
export type Field = typeof FIELDS[number];
export function fieldValue(spec: AgentSpec, field: Field): string {
  if (field === "perJobUsd" || field === "dailyUsd") return spec.limits?.[field]?.toString() ?? "";
  return String(spec.dials[field]);
}
// Sets one field on the draft. Numbers are parsed here and checked by the server's
// strict agent-file parser on save; an empty limit removes it.
export function setField(ui: Ui, view: ConsoleView, field: Field, value: string): Ui {
  const draft: AgentSpec = structuredClone(ui.draft ?? view.spec);
  if (field === "temperament") draft.dials.temperament = value as AgentSpec["dials"]["temperament"];
  else if (field === "perJobUsd" || field === "dailyUsd") {
    const limits = { ...draft.limits };
    if (value.trim() === "") delete limits[field];
    else limits[field] = Number(value);
    if (Object.keys(limits).length) draft.limits = limits;
    else delete draft.limits;
  } else draft.dials[field] = Number(value);
  return { ...ui, draft, draftLimits: ui.draft ? ui.draftLimits : structuredClone(view.spec.limits) };
}

const money = (n: number | undefined) => (n === undefined ? "none" : Number.isFinite(n) ? `$${n.toFixed(2)}` : "invalid");
const toggle = (list: string[], key: string) => (list.includes(key) ? list.filter((item) => item !== key) : [...list, key]);
const clamp = (n: number, count: number) => Math.max(0, Math.min(n, count - 1));
// The row the owner selected, only while the list is the one the selection was made on.
export function selectedOrder(ui: Ui, view: ConsoleView): OrderRow | undefined {
  const { orders, orderRevision } = view.operator;
  const index = ui.order.index;
  if (ui.order.revision !== orderRevision || !Number.isInteger(index) || index < 0 || index >= orders.length) return undefined;
  return { index, expect: orders[index], revision: orderRevision };
}
// Tab steps through these; the list has its own key (`l`) and Tab or Escape leaves it.
const PANELS: Ui["panel"][] = ["timeline", "attention", "queue"];

// The offered answer a digit picks on the answer line: only while the line is empty and an option has that number; any other digit is typed text.
export const answerPick = (ui: Ui, key: string): string | undefined => (ui.editing === "answer" && ui.answer && /^[1-9]$/.test(key) && !ui.answer.text ? ui.answer.options[Number(key) - 1] : undefined);
// What `press` also needs to know: whether the terminal is narrow, and the list pages the app has loaded.
// `noteMore`: what waits on the operator is taller than its place, so Tab reaches it.
export type Context = { narrow?: boolean; pages?: Pages; now?: Date; noteMore?: boolean };
// The stop key of the first row drawn for a conversation.
const stopOf = (items: ListItem[], id: number | undefined) => items.flatMap((item) => (item.kind === "row" && item.id === id ? [item.key] : []))[0];
// A conversation's own state starts over: its replies, raw events and queued selection belong to the one left.
const fresh = (ui: Ui, id: number, items: ListItem[]): Ui => ({ ...ui, conversation: id, cursor: stopOf(items, id) ?? ui.cursor, reply: 0, open: [], raw: [], queuedRequestId: undefined, editing: undefined, panel: ui.panel === "queue" || ui.panel === "note" ? "timeline" : ui.panel });

export function press(ui: Ui, key: string, view: ConsoleView | undefined, agents: number, lifecycle?: AgentRosterEntry, busy = false, ctx: Context = {}): { ui: Ui; effect?: Effect } {
  if (!view) {
    if (ui.editing === "message") {
      if (key === "escape") return { ui: { ...ui, editing: undefined } };
      return { ui, effect: key === "enter" || key === "ctrl+s" ? { kind: "notice", text: "Not queued: the agent is not ready. Your draft is kept." } : undefined };
    }
    if ((key === "<" || key === ">") && agents > 0) {
      const index = (ui.agent + (key === ">" ? 1 : -1) + agents) % agents;
      return { ui: initialUi(index), effect: { kind: "agent", index } };
    }
    if (key === "?" || key === "escape") return { ui: { ...ui, help: key === "?" ? !ui.help : false } };
    if (!busy && lifecycle && ((key === "x" && lifecycle.state === "starting") || (key === "R" && lifecycle.state === "stopped"))) {
      return { ui, effect: { kind: "startup", intent: { id: lifecycle.id, generation: lifecycle.generation, action: key === "x" ? "cancel" : "retry" } } };
    }
    return { ui, effect: key === "r" ? { kind: "retry" } : key === "q" ? { kind: "quit" } : key === "m" || key === "ctrl+s" || (key === "enter" && !!ui.messageText.trim()) ? { kind: "notice", text: "Not queued: the agent is not ready. Your draft is kept." } : undefined };
  }
  const call = (method: "POST" | "PUT" | "DELETE", action: string, body?: unknown): Effect => ({ kind: "call", method, action, ...(body === undefined ? {} : { body }) });
  if (ui.confirm) {
    if (key === "y") {
      const effect = ui.confirm.kind === "freeze" ? call("POST", "frozen", { value: true })
        : ui.confirm.kind === "archive" ? call("POST", `conversations/${ui.confirm.id}`, { action: "archive", revision: view.conversations.revision })
        : call("PUT", "spec", ui.draft && projection.specBody(ui.draft, ui.draftLimits));
      return { ui: { ...ui, confirm: undefined }, effect };
    }
    return { ui: key === "n" || key === "escape" ? { ...ui, confirm: undefined } : ui };
  }
  if (ui.help && key !== "q") return { ui: key === "?" || key === "escape" ? { ...ui, help: false } : ui };
  if (ui.tab === "timeline" && ui.editing === "message") {
    if (key === "escape") return { ui: { ...ui, editing: undefined } };
    const text = ui.messageText.trim();
    if (text && (key === "enter" || key === "ctrl+s")) return { ui, effect: { kind: "message", text, mode: key === "ctrl+s" ? "steer" : "followUp" } };
    return { ui };
  }
  if (ui.tab === "timeline" && ui.editing === "new") {
    if (key === "escape") return { ui: { ...ui, editing: undefined } };
    const text = ui.newText.trim();
    return { ui, effect: text && key === "enter" ? { kind: "create", text } : undefined };
  }
  if (ui.editing === "answer" && ui.answer) {
    const { id, options, text } = ui.answer;
    if (key === "escape") return { ui: { ...ui, editing: undefined } };
    // 1 to 4 pick an offered answer while the line is empty; Enter sends what the line holds.
    const pick = answerPick(ui, key);
    if (pick !== undefined) return { ui: { ...ui, answer: { id, options, text: clean(pick) } } };
    return { ui, effect: key === "enter" && text.trim() ? { kind: "answer", id, text: text.trim(), revision: view.conversations.revision } : undefined };
  }
  if (ui.editing === "search") {
    if (key === "escape") return { ui: { ...ui, editing: undefined, q: "" }, effect: ui.q ? { kind: "list", reset: true } : undefined };
    return { ui: key === "enter" ? { ...ui, editing: undefined } : ui };
  }
  const drawn = screen(view, 0);
  const current = ui.conversation ?? view.selected?.id;
  const listed = listing(view, { pages: ctx.pages ?? {}, q: ui.q, state: ui.state, folds: ui.folds, open: current, cursor: ui.cursor, focused: ui.panel === "list", now: ctx.now });
  const rows = listed.flatMap((item) => (item.kind === "row" ? [item] : []));
  const places = stops(listed);
  const items = drawn.turns.flatMap((turn): { turn: typeof turn; reply?: typeof turn.replies[number] }[] => (turn.replies.length ? turn.replies.map((reply) => ({ turn, reply })) : [{ turn }]));
  const selected = items[clamp(ui.reply, items.length)];
  const alert = drawn.attention[clamp(ui.alert, drawn.attention.length)];
  const queue = view.queuedMessages;
  const moveQueue = (by: number): Ui => {
    const at = queue.findIndex((message) => message.requestId === ui.queuedRequestId);
    const from = at < 0 ? (by < 0 ? queue.length : -1) : at;
    return { ...ui, queuedRequestId: queue[clamp(from + by, queue.length)]?.requestId };
  };
  const moveList = (by: number): Ui => {
    const at = places.indexOf(ui.cursor ?? "");
    return { ...ui, cursor: places[clamp((at < 0 ? (by < 0 ? places.length : -1) : at) + by, places.length)] };
  };
  const move = (by: number) => (ui.tab === "settings"
    ? (ui.panel === "orders" ? { ...ui, order: { index: clamp(ui.order.index + by, view.operator.orders.length), revision: view.operator.orderRevision } } : { ...ui, field: clamp(ui.field + by, FIELDS.length) })
    : ui.panel === "list" ? moveList(by)
    : ui.panel === "queue" ? moveQueue(by)
    : ui.panel === "attention" ? { ...ui, alert: clamp(ui.alert + by, drawn.attention.length) } : { ...ui, reply: clamp(ui.reply + by, items.length) });
  const step = (by: number): { ui: Ui; effect?: Effect } => (ui.tab === "timeline" && ui.panel === "note" && ctx.noteMore ? { ui, effect: { kind: "note", by } } : { ui: move(by) });
  switch (key) {
    case "q": return { ui, effect: { kind: "quit" } };
    case "?": return { ui: { ...ui, help: true } };
    case "1": return { ui: { ...ui, tab: "timeline", panel: "timeline" } };
    case "2": return { ui: { ...ui, tab: "settings", panel: "orders", order: { ...ui.order, revision: view.operator.orderRevision } } };
    case "<": case ">": {
      const index = (ui.agent + (key === ">" ? 1 : -1) + agents) % agents;
      return { ui: initialUi(index), effect: { kind: "agent", index } };
    }
    case "tab": {
      if (ui.tab === "settings") return { ui: ui.panel === "orders" ? { ...ui, panel: "fields" } : { ...ui, panel: "orders", order: { ...ui.order, revision: view.operator.orderRevision } } };
      const order: Ui["panel"][] = ctx.noteMore ? ["timeline", "note", "attention", "queue"] : PANELS;
      const panel = order[(order.indexOf(ui.panel) + 1) % order.length];
      return { ui: { ...ui, panel, ...(panel === "queue" ? { sidebar: true, queuedRequestId: ui.queuedRequestId ?? queue[0]?.requestId } : {}) } };
    }
    case "j": case "down": return step(1);
    case "k": case "up": return step(-1);
    case "g": return step(-Infinity);
    case "G": return step(Infinity);
    case "p": return { ui, effect: call("POST", "paused", { value: !view.operator.paused }) };
    case "f": return view.operator.frozen ? { ui, effect: call("POST", "frozen", { value: false }) } : { ui: { ...ui, confirm: { kind: "freeze" } } };
    // No conversation on screen (one the host did not list, or still loading): a draft here would follow the operator to another one.
    case "m": return view.selected ? { ui: { ...ui, tab: "timeline", editing: "message" } } : { ui, effect: { kind: "notice", text: "Wait for the conversation to load, or pick one (l, then Enter)." } };
    case "escape": if (ui.panel === "list") return { ui: { ...ui, panel: "timeline" } };
      return { ui: { ...ui, editing: undefined, draft: ui.tab === "settings" ? undefined : ui.draft, draftLimits: ui.tab === "settings" ? undefined : ui.draftLimits } };
  }
  if (ui.tab === "settings") {
    if (key === "a") return { ui: { ...ui, editing: "order" }, effect: { kind: "draft" } };
    const row = selectedOrder(ui, view);
    if ((key === "d" || (ui.panel === "orders" && (key === "enter" || key === "e"))) && !row) return { ui, effect: { kind: "notice", text: "Select an order first." } };
    // The server removes only the order the TUI shows at that index.
    if (key === "d" && row) return { ui, effect: call("DELETE", `orders/${row.index}`, { expect: row.expect, revision: row.revision }) };
    if (key === "e" && ui.panel === "orders" && row) return { ui, effect: { kind: "carry", ...row } };
    if (key === "enter" && ui.panel === "fields") return { ui: { ...ui, editing: FIELDS[ui.field] } };
    if (key === "enter" && ui.panel === "orders" && row) return { ui: { ...ui, editing: "orderEdit" }, effect: { kind: "draft", row } };
    if (key === "ctrl+s" && ui.draft) {
      const before = view.spec.limits ?? {};
      const after = ui.draft.limits ?? {};
      const lines = (["perJobUsd", "dailyUsd"] as const).filter((limit) => before[limit] !== after[limit])
        .map((limit) => `${limit === "perJobUsd" ? "Per job" : "Daily"} limit ${money(before[limit])} → ${money(after[limit])}`);
      return { ui: { ...ui, confirm: { kind: "save", lines } } };
    }
    return { ui };
  }
  switch (key) {
    // Wide: the list stays and `i` toggles the agent panel. Narrow: `i` steps through the list, the agent panel and neither.
    case "i": {
      const hideQueue = (next: Ui): Ui => ({ ...next, panel: !next.sidebar && next.panel === "queue" ? "timeline" : !next.listOpen && next.panel === "list" && ctx.narrow ? "timeline" : next.panel });
      if (!ctx.narrow) return { ui: hideQueue({ ...ui, sidebar: !ui.sidebar }) };
      if (!ui.listOpen && !ui.sidebar) return { ui: { ...ui, listOpen: true, panel: "list", cursor: ui.cursor ?? stopOf(listed, current) } };
      return { ui: hideQueue(ui.listOpen ? { ...ui, listOpen: false, sidebar: true } : { ...ui, sidebar: false }) };
    }
    case "l": return { ui: { ...ui, listOpen: true, panel: "list", cursor: ui.cursor ?? stopOf(listed, current) } };
    case "n": return { ui: { ...ui, editing: "new" } };
    case "/": return { ui: { ...ui, editing: "search", listOpen: true } };
    case "t": {
      const keys = chips(view).map((chip) => chip.key);
      return { ui: { ...ui, state: keys[(keys.indexOf(ui.state) + 1) % keys.length] ?? "" }, effect: { kind: "list", reset: true } };
    }
    case "A": case "X": {
      // The conversation the key acts on: the list's cursor row, else the one on screen.
      const row = ui.panel === "list" ? rows.find((item) => item.key === ui.cursor) : undefined;
      const here = view.selected;
      if (key === "A") {
        const asked = row ? (row.needs === "question" ? { id: row.id, options: row.options ?? [] } : undefined)
          : here?.needs?.kind === "question" && here.state !== "done" ? { id: here.id, options: here.needs.options ?? [] } : undefined;
        return asked ? { ui: { ...ui, editing: "answer", answer: { ...asked, text: ui.answer?.id === asked.id ? ui.answer.text : "" } } } : { ui, effect: { kind: "notice", text: "No question to answer here." } };
      }
      if (row && row.id !== here?.id) return { ui, effect: { kind: "notice", text: "Open the conversation first, then press X." } };
      return here?.archivable ? { ui: { ...ui, confirm: { kind: "archive", id: here.id, title: here.title } } } : { ui, effect: { kind: "notice", text: "This conversation cannot be archived." } };
    }
    case "[": case "]": {
      const ids = visibleIds(listed);
      const at = current === undefined ? -1 : ids.indexOf(current);
      const id = at < 0 ? (key === "]" ? ids[0] : ids.at(-1)) : ids[at + (key === "]" ? 1 : -1)];
      return id === undefined || id === current ? { ui } : { ui: fresh(ui, id, listed), effect: { kind: "conversation", id } };
    }
    case "s": case "w": {
      const message = ui.panel === "queue" ? queue.find((item) => item.requestId === ui.queuedRequestId) : undefined;
      if (ui.panel === "queue" && ui.queuedRequestId && !message) return { ui, effect: { kind: "notice", text: ALREADY_PLACED } };
      if (!message) return { ui };
      if (key === "w") return { ui, effect: call("DELETE", `messages/${encodeURIComponent(message.requestId)}`) };
      return message.mode === "followUp" ? { ui, effect: call("POST", `steer/${encodeURIComponent(message.requestId)}`) } : { ui };
    }
    case "a": return { ui: { ...ui, alerts: !ui.alerts } };
    case "c": {
      if (ui.panel === "list") {
        const row = rows.find((item) => item.key === ui.cursor);
        if (!row?.needs) return { ui, effect: { kind: "notice", text: "Select a row under Needs you first." } };
        if (row.needs === "question") return { ui, effect: { kind: "notice", text: "This conversation asked you a question. A answers it." } };
        return { ui, effect: call("POST", `conversations/${row.id}`, { action: "checked", revision: view.conversations.revision }) };
      }
      return alert && alert.kind !== "abandoned" ? { ui, effect: call("POST", "checked", { id: alert.id }) } : { ui };
    }
    case "R": return alert?.kind === "abandoned" ? { ui, effect: call("POST", "retry", { eventId: alert.id }) } : { ui };
    case "r":
      if (ui.panel === "attention") return { ui: alert?.raw ? { ...ui, raw: toggle(ui.raw, `alert:${alert.id}`) } : ui };
      return { ui: selected && selected.turn.raw ? { ...ui, raw: toggle(ui.raw, `turn:${selected.turn.key}`) } : ui };
    case "enter": {
      if (ui.panel !== "list") return { ui: selected?.reply?.badge ? { ...ui, open: toggle(ui.open, selected.reply.key) } : ui };
      const place = ui.cursor ?? "";
      if (place.startsWith("fold:")) { const which = place.slice("fold:".length) as keyof Folds; return { ui: { ...ui, folds: { ...ui.folds, [which]: !ui.folds[which] } }, effect: { kind: "list", reset: false } }; }
      if (place.startsWith("more:")) return { ui, effect: { kind: "more", section: place === "more:active" ? "active" : "done" } };
      const row = rows.find((item) => item.key === place);
      return row ? { ui: { ...fresh(ui, row.id, listed), panel: "timeline", listOpen: ctx.narrow ? false : ui.listOpen }, effect: { kind: "conversation", id: row.id } } : { ui };
    }
    case "o": {
      const link = selected?.reply?.tasks[0]?.link ?? selected?.turn.link ?? (view.selected?.taskId ? taskLink(view.env, view.selected.taskId) : undefined);
      return link ? { ui, effect: { kind: "open", url: link } } : { ui };
    }
  }
  return { ui };
}

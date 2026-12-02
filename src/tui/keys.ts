// What each key does in the terminal UI. Pure: it returns the next UI state and at
// most one effect for the app to carry out. Every change to an agent is a console API
// call; the UI never sets an amount and quitting never touches the host.
import type { AgentRosterEntry, StartupAction } from "../console-lifecycle.js";
import type { ConsoleView } from "../console.js";
import type { AgentSpec } from "../core/types.js";
import { projection, screen } from "./screen.js";

export interface Ui {
  tab: "timeline" | "settings";
  agent: number;
  panel: "timeline" | "attention" | "queue" | "orders" | "fields";
  // Never fall back to an index when a selected message leaves during a refresh.
  queuedRequestId?: string;
  // Selected timeline item (a reply, or a turn without one) and alert.
  reply: number;
  alert: number;
  // Replies whose tool calls show, and turns or alerts whose raw event shows.
  open: string[];
  raw: string[];
  // A question waiting for y or n.
  confirm?: { kind: "freeze" } | { kind: "save"; lines: string[] };
  help: boolean;
  // Narrow terminals fold these away.
  sidebar: boolean;
  alerts: boolean;
  // Which line has the keyboard. The message composer also handles Ctrl+S.
  editing?: "message" | "order" | "orderEdit" | Field;
  messageText: string;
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
  | { kind: "startup"; intent: StartupAction }
  | { kind: "retry" }
  | { kind: "quit" };
export type OrderRow = { index: number; expect: string; revision: number };
export const initialUi = (agent = 0): Ui => ({ agent, tab: "timeline", panel: "timeline", reply: 0, alert: 0, open: [], raw: [], help: false, sidebar: false, alerts: false, order: { index: 0, revision: -1 }, field: 0, messageText: "" });

export type MessageMode = ConsoleView["queuedMessages"][number]["mode"];
const ALREADY_PLACED = "The agent already has this message.";
const LIMITS_CHANGED = "Limits changed elsewhere. Esc drops this draft and shows the current limits.";
// The one refusal the TUI rewords: a save drafted against limits that changed elsewhere.
export function specError(status: number | undefined, reason: string): string {
  return status === 409 && reason === "limits changed; refresh" ? LIMITS_CHANGED : reason;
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
const PANELS: Ui["panel"][] = ["timeline", "attention", "queue"];

export function press(ui: Ui, key: string, view: ConsoleView | undefined, agents: number, lifecycle?: AgentRosterEntry, busy = false): { ui: Ui; effect?: Effect } {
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
      const effect = ui.confirm.kind === "freeze" ? call("POST", "frozen", { value: true }) : call("PUT", "spec", ui.draft && projection.specBody(ui.draft, ui.draftLimits));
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
  const drawn = screen(view, 0);
  const items = drawn.turns.flatMap((turn): { turn: typeof turn; reply?: typeof turn.replies[number] }[] => (turn.replies.length ? turn.replies.map((reply) => ({ turn, reply })) : [{ turn }]));
  const selected = items[clamp(ui.reply, items.length)];
  const alert = drawn.attention[clamp(ui.alert, drawn.attention.length)];
  const queue = view.queuedMessages;
  const moveQueue = (by: number): Ui => {
    const at = queue.findIndex((message) => message.requestId === ui.queuedRequestId);
    const from = at < 0 ? (by < 0 ? queue.length : -1) : at;
    return { ...ui, queuedRequestId: queue[clamp(from + by, queue.length)]?.requestId };
  };
  const move = (by: number) => (ui.tab === "settings"
    ? (ui.panel === "orders" ? { ...ui, order: { index: clamp(ui.order.index + by, view.operator.orders.length), revision: view.operator.orderRevision } } : { ...ui, field: clamp(ui.field + by, FIELDS.length) })
    : ui.panel === "queue" ? moveQueue(by)
    : ui.panel === "attention" ? { ...ui, alert: clamp(ui.alert + by, drawn.attention.length) } : { ...ui, reply: clamp(ui.reply + by, items.length) });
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
      const panel = PANELS[(PANELS.indexOf(ui.panel) + 1) % PANELS.length];
      return { ui: { ...ui, panel, ...(panel === "queue" ? { sidebar: true, queuedRequestId: ui.queuedRequestId ?? queue[0]?.requestId } : {}) } };
    }
    case "j": case "down": return { ui: move(1) };
    case "k": case "up": return { ui: move(-1) };
    case "g": return { ui: move(-Infinity) };
    case "G": return { ui: move(Infinity) };
    case "p": return { ui, effect: call("POST", "paused", { value: !view.operator.paused }) };
    case "f": return view.operator.frozen ? { ui, effect: call("POST", "frozen", { value: false }) } : { ui: { ...ui, confirm: { kind: "freeze" } } };
    case "m": return { ui: { ...ui, tab: "timeline", editing: "message" } };
    case "escape": return { ui: { ...ui, editing: undefined, draft: ui.tab === "settings" ? undefined : ui.draft, draftLimits: ui.tab === "settings" ? undefined : ui.draftLimits } };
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
    case "i": return { ui: { ...ui, sidebar: !ui.sidebar, panel: ui.sidebar && ui.panel === "queue" ? "timeline" : ui.panel } };
    case "s": case "w": {
      const message = ui.panel === "queue" ? queue.find((item) => item.requestId === ui.queuedRequestId) : undefined;
      if (ui.panel === "queue" && ui.queuedRequestId && !message) return { ui, effect: { kind: "notice", text: ALREADY_PLACED } };
      if (!message) return { ui };
      if (key === "w") return { ui, effect: call("DELETE", `messages/${encodeURIComponent(message.requestId)}`) };
      return message.mode === "followUp" ? { ui, effect: call("POST", `steer/${encodeURIComponent(message.requestId)}`) } : { ui };
    }
    case "a": return { ui: { ...ui, alerts: !ui.alerts } };
    case "c": return alert && alert.kind !== "abandoned" ? { ui, effect: call("POST", "checked", { id: alert.id }) } : { ui };
    case "R": return alert?.kind === "abandoned" ? { ui, effect: call("POST", "retry", { eventId: alert.id }) } : { ui };
    case "r":
      if (ui.panel === "attention") return { ui: alert?.raw ? { ...ui, raw: toggle(ui.raw, `alert:${alert.id}`) } : ui };
      return { ui: selected && selected.turn.raw ? { ...ui, raw: toggle(ui.raw, `turn:${selected.turn.key}`) } : ui };
    case "enter": return { ui: selected?.reply?.badge ? { ...ui, open: toggle(ui.open, selected.reply.key) } : ui };
    case "o": {
      const link = selected?.reply?.tasks[0]?.link ?? selected?.turn.link;
      return link ? { ui, effect: { kind: "open", url: link } } : { ui };
    }
  }
  return { ui };
}

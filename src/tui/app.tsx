// The terminal UI: one console client drawn with OpenTUI. It reads and acts only through
// the host's console API; what to draw comes from screen.ts and what keys do from keys.ts.
import type { KeyEvent } from "@opentui/core";
import type { BoxRenderable, ScrollBoxRenderable, TextRenderable } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions, type JSX } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, Index, Match, on, onCleanup, Show, Switch, untrack } from "solid-js";
import type { ConsoleView } from "../console.js";
import type { ListPage } from "../core/conversations.js";
import { consoleDrafts, type DraftOutcome } from "../console-drafts.js";
import { follow } from "../console-live.js";
import { markdown, type Block, type List, type Run } from "../console-markdown.js";
import { consoleProtocol, type ChatBody, type ConversationBody, type RefusalName, type StartupBody } from "../console-protocol.js";
import { consoleSession, type Listing } from "../console-session.js";
import { answerPick, FIELDS, fieldValue, initialUi, press, selectedOrder, setField, specError, type Effect, type Field, type MessageMode, type OrderRow, type Ui } from "./keys.js";
import { clean, COLUMN, environmentBanner, filterLine, heading, listing, projection, screen, startupScreen, type Pages, type Screen } from "./screen.js";

const TONE = { development: "#1d4ed8", staging: "#b45309", production: "#b91c1c" };
const OUTCOME = { ok: "#22c55e", failed: "#f59e0b", uncertain: "#f59e0b", pending: "#9ca3af" };
const TAG = { POLL: "#9ca3af", EVENT: "#a78bfa", YOU: "#60a5fa", RESUME: "#9ca3af", INPUT: "#9ca3af" };
const MUTED = "#9ca3af";
const ACCENT = "#60a5fa";
const WARN = "#f59e0b";
const BAD = "#ef4444";
const OK = "#22c55e";
const SELECTED = "#1f2937";
const CODE = { fg: "#e9e7dc", bg: "#2a2d31" };
const LABEL: Record<Field, string> = { temperament: "Temperament", perJobUsd: "Per job limit ($)", dailyUsd: "Daily limit ($)", competence: "Competence", diligence: "Diligence", priceSensitivity: "Price sensitivity" };
export const HELP: [string, string][] = [
  ["1 / 2", "Timeline / Settings"], ["j / k", "next / previous reply, alert, queued message, order or field; scroll a long warning"], ["g / G", "top / bottom"],
  ["tab", "next panel (Timeline / a long warning / alerts / queued messages; opens narrow sidebar)"], ["< / >", "previous / next agent"], ["enter", "show tool calls (Settings: edit the field or order)"],
  ["r", "raw event"], ["o", "open the task"], ["m", "write a message: Enter follow-up / Ctrl+S steer after this tool round"], ["s", "steer the selected queued follow-up (Tab to focus the queue)"], ["w", "withdraw the selected queued follow-up or steer"], ["p", "pause / resume"],
  ["f", "freeze spending (asks y/n) / unfreeze"], ["c", "mark the alert checked"], ["R", "ready: run an abandoned event again; stopped: retry startup"], ["x", "starting: cancel startup (not a running agent)"],
  ["a", "show alerts (Settings: add a standing order)"], ["d", "Settings: delete the standing order"], ["e", "Settings: use the kept order edit on the selected order"],
  ["ctrl+s", "Timeline composer: steer; Settings: save and reopen (asks y/n)"], ["esc", "discard the draft, close a line"],
  ["A", "answer the question the list cursor or the open conversation asks (1-4 pick an offered answer, Enter sends)"], ["X", "archive the open conversation (asks y/n)"],
  ["[ / ]", "previous / next conversation in the list"], ["n", "new conversation: type its first message, Enter starts it"], ["/", "search conversations by title or task (Enter keeps it, esc clears it)"],
  ["t", "next job-state filter (All, then each state with rows)"], ["l", "focus the conversation list: j/k move, Enter opens, c marks a Needs you row checked"],
  ["i", "agent panel (narrow: list, then agent panel, then neither)"], ["?", "this help"], ["q", "quit the TUI; the agents keep running"],
];

// A coloured span. @opentui/solid sets only href and style on text nodes, so fg and bg
// must ride in style; as plain props they were silently dropped.
function Span(p: { fg?: string; bg?: string; children?: JSX.Element }) {
  return <span style={{ fg: p.fg, bg: p.bg }}>{p.children}</span>;
}

// A reply's markdown (console-markdown.ts, parsed after clean()) as styled runs. Code wears
// Code Ink on a dark plate; a link also shows its address, because its words can lie.
function Runs(p: { runs: Run[] }) {
  return <>{p.runs.map((run) => {
    let node: JSX.Element = run.code ? <Span {...CODE}>{run.text}</Span> : run.text;
    if (run.em) node = <i>{node}</i>;
    if (run.strong) node = <b>{node}</b>;
    return run.href ? <><a href={run.href}>{node}</a><Span fg={MUTED}>{` (${run.href})`}</Span></> : node;
  })}</>;
}
function Items(p: { list: List; depth: number }) {
  return <For each={p.list.items}>{(item, n) => <>
    <text>{"  ".repeat(p.depth)}<Span fg={MUTED}>{p.list.start === undefined ? "• " : `${p.list.start + n()}. `}</Span><Runs runs={item.runs} /></text>
    {item.list ? <Items list={item.list} depth={p.depth + 1} /> : null}
  </>}</For>;
}
// A table draws as padded columns: a bold head, a muted rule under it, then the rows. Cells
// keep their runs, so markup inside them still styles.
function Table(p: { head: Run[][]; rows: Run[][][] }) {
  const width = (runs: Run[]) => runs.reduce((n, run) => n + run.text.length, 0);
  const cols = p.head.map((cell, c) => Math.max(width(cell), ...p.rows.map((row) => width(row[c]))));
  const line = (cells: Run[][], head: boolean) => <text>{cells.map((cell, c) => <>
    {head ? <b><Runs runs={cell} /></b> : <Runs runs={cell} />}
    {c < cells.length - 1 ? " ".repeat(cols[c] - width(cell) + 2) : ""}
  </>)}</text>;
  return <>{line(p.head, true)}<text fg={MUTED}>{"─".repeat(Math.max(cols.reduce((n, w) => n + w, 0) + 2 * (cols.length - 1), 1))}</text>{p.rows.map((row) => line(row, false))}</>;
}
function Blocks(p: { blocks: Block[] }) {
  return <For each={p.blocks}>{(block) => block.kind === "code"
    ? <box backgroundColor={CODE.bg} paddingX={1}><text fg={CODE.fg} wrapMode="char">{block.text}</text></box>
    : block.kind === "list" ? <Items list={block} depth={0} />
    : block.kind === "table" ? <Table head={block.head} rows={block.rows} />
    : <text><Runs runs={block.runs} /></text>}</For>;
}

// Printable keys by what they type (so shift+r is "R"), the rest by name.
function keyName(e: KeyEvent): string {
  if (e.ctrl) return `ctrl+${e.name}`;
  if (e.name === "return" || e.name === "enter") return "enter";
  if (e.sequence.length === 1 && e.sequence >= "!" && e.sequence <= "~") return e.sequence;
  return e.name;
}
const protocol = consoleProtocol();
class ApiError extends Error {
  constructor(readonly status: number, reason: string, readonly refusal?: RefusalName) { super(reason); }
}
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const time = (ms: number) => (ms ? new Date(ms).toTimeString().slice(0, 5) : "");
const toggle = (list: string[], key: string) => (list.includes(key) ? list.filter((item) => item !== key) : [...list, key]);

// `start` is the conversation to open first, as a console link's `c` would; without it the first view names the default.
export interface AppProps { origin: string; token: string; start?: number; open(url: string): void; quit(): void }
export function App(p: AppProps) {
  const renderer = useRenderer();
  const dims = useTerminalDimensions();
  const [list, setList] = createSignal<Listing>();
  const [view, setView] = createSignal<ConsoleView & { generation: number }>();
  const [down, setDown] = createSignal<string>();
  const [notice, showNotice] = createSignal("");
  const setNotice = (text: string) => showNotice(clean(text));
  const [lost, setLost] = createSignal("");
  const [ui, setUi] = createSignal<Ui>(initialUi());
  // The session keeps each agent's message attempt (retries keep identity and mode) and
  // its steer and withdrawal tracking. The in-flight guard for other actions stays here.
  const pending = new Set<string>();
  // A started queue request clears the last notice, so an old success never shows beside it.
  const session = consoleSession({ request: (method, path, body) => api(method, path, body), id: () => crypto.randomUUID(), changed: (scope, started) => { if (scope === "queue" && started) setNotice(""); } });
  let stop = () => {};
  // Retry and agent switches fire unawaited connects; each is numbered so a stale one
  // can't assign its follow later or overwrite the newer agent's view.
  let gen = 0;
  let closed = false;
  let polling = false;
  const [selectedId, setSelectedId] = createSignal<string>();
  const [startupBusy, setStartupBusy] = createSignal(new Set<string>());
  const drafts = new Map<string, Pick<Ui, "messageText" | "newText" | "draft" | "draftLimits"> & { conversation?: number }>();
  // The conversation each agent last showed, so switching agents and back returns to it; a message draft per
  // conversation, and the conversation whose draft is in the composer now.
  const chosen = new Map<string, number>();
  const texts = new Map<string, string>();
  const textKey = (agent: string, conversation: number) => `${agent}\u0000${conversation}`;
  let textFor: number | undefined;
  let start = p.start;
  // The list pages, loaded apart from the view: a pushed view or a conversation switch keeps them.
  const [pages, setPages] = createSignal<Pages>({});
  const [listError, setListError] = createSignal("");
  const seq = { needs: 0, active: 0, done: 0 };
  let flow = 0;
  // A `c` the host does not list: the conversation number, while the TUI waits for the operator to pick another.
  const [missing, setMissing] = createSignal<number>();
  // Standing-order writes, shared with the page: one draft per open line, one write per agent at a time.
  const writes = consoleDrafts({ id: () => crypto.randomUUID(), confirmUnsure: true });
  const [tick, setTick] = createSignal(0);
  const touch = () => setTick(tick() + 1);
  const writing = new Map<string, string>();
  const UNSURE = "The order may have been saved, check the list. ctrl+r adds it again.";
  const orderDraft = () => { tick(); return writes.get("add:orders")?.text ?? ""; };
  const editor = () => { tick(); const held = writes.get("edit"); return held?.state === "conflicted" ? undefined : held; };
  const pickedRow = () => { const shown = view(); return shown && ui().panel === "orders" ? selectedOrder(ui(), shown)?.index : undefined; };
  const rowInput = () => <input focused value={untrack(() => editor()!.text)} onInput={(text: string) => { const held = editor(); if (held) writes.type(held.id, text); }} onSubmit={(text: unknown) => { const held = editor(); if (!held) return; writes.type(held.id, String(text)); void changeOrders("PUT", `orders/${held.target!.index}`, undefined, held.id); }} />;
  const kept = () => { tick(); const held = writes.get("edit"); return held?.state === "conflicted" && writes.changed(held) ? held : undefined; };
  onCleanup(() => { closed = true; gen++; stop(); clearInterval(rosterTimer); });

  async function api(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetch(p.origin + path, { method, headers: { authorization: `Bearer ${p.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (res.status === 401) throw new ApiError(401, "the console refused the token. A restarted host prints a new link.");
    if (!res.ok) {
      const refused = await protocol.read(res);
      throw new ApiError(res.status, refused.message ?? res.statusText, refused.refusal);
    }
    return res.status === 204 ? null : res.json();
  }
  const agentPath = (id: string) => `/api/agents/${encodeURIComponent(id)}`;
  const agent = () => list()?.agents.find((entry) => entry.id === selectedId());
  const agentId = () => agent()?.id;
  const current = (entry: Pick<NonNullable<ReturnType<typeof agent>>, "id" | "generation"> | undefined, epoch: number) => !closed && gen === epoch && session.sameAgent(entry, agent());
  const busy = () => startupBusy().has(`${agent()?.id}/${agent()?.generation}`);
  function connect() {
    const g = ++gen;
    stop();
    setView(undefined);
    setDown(undefined);
    if (writes.dirty()) setLost("Unsaved order changes were discarded.");
    writes.clear();
    touch();
    setUi({ ...ui(), confirm: undefined, editing: undefined });
    const entry = agent();
    if (entry?.state !== "ready") return;
    open(entry, g);
  }
  // Another conversation of the same agent: the list, the agent panel and unsaved order edits stay; the timeline and
  // the queue wait for the new conversation's own view, and nothing is sent in the meantime.
  function switchTo() {
    const entry = agent();
    if (entry?.state !== "ready") return;
    stop();
    const shown = view();
    if (shown) setView({ ...shown, selected: undefined, timeline: [], queuedMessages: [] });
    open(entry, gen);
  }
  // Reads the selected conversation (`?c=`) and follows its stream. An old reply, stream or poll of an earlier call is ignored.
  function open(entry: NonNullable<ReturnType<typeof agent>>, g: number) {
    const f = ++flow;
    const live = () => current(entry, g) && flow === f;
    const picked = ui().conversation ?? start;
    start = undefined;
    if (picked !== undefined && ui().conversation === undefined) { setUi({ ...ui(), conversation: picked }); textFor = picked; }
    if (picked !== undefined) chosen.set(entry.id, picked);
    const hold = missing();
    const query = picked === undefined ? "" : `?c=${picked}`;
    const revisions = (shown: ConsoleView) => ({ orders: shown.operator.orderRevision, notes: shown.notesRevision });
    const accept = (next: unknown) => {
      if (!live()) return;
      const shown = view(), fresh = { ...(next as ConsoleView), generation: entry.generation };
      if (shown && !writes.newer(revisions(shown), revisions(fresh))) return;
      writes.viewed("orders", fresh.operator.orders.length);
      touch();
      setDown(undefined);
      // The conversation asked for is not listed: keep the list and counts, show no other conversation, and say where the default is.
      if (hold !== undefined) {
        setView({ ...fresh, selected: undefined, timeline: [], queuedMessages: [] });
        setNotice(`Conversation ${hold} is not on this agent's list. The default is conversation ${fresh.conversations.default}: pick it from the list (l, then Enter).`);
        return;
      }
      setView(fresh);
      // The first view of an agent with no pick names where to start: the conversation that needs you, else the newest active one.
      // Only this view decides; a later push never moves the operator.
      if (ui().conversation === undefined && fresh.selected && hold === undefined) {
        const want = fresh.conversations.default;
        setUi({ ...ui(), conversation: want ?? fresh.selected.id });
        textFor = want ?? fresh.selected.id;
        chosen.set(entry.id, want ?? fresh.selected.id);
        if (want !== undefined && want !== fresh.selected.id) queueMicrotask(() => { if (live()) switchTo(); });
      }
    };
    const fail = (error: unknown) => {
      if (!live()) return;
      // A conversation this agent cannot show (the list does not name it, or the host has its row but no transcript): drop the pick and keep the list.
      if (error instanceof ApiError && error.refusal === "no_conversation" && picked !== undefined) {
        chosen.delete(entry.id);
        // The draft belongs to the conversation that is gone: keep it there, and leave the composer empty.
        if (textFor !== undefined) texts.set(textKey(entry.id, textFor), ui().messageText);
        textFor = undefined;
        setUi({ ...ui(), conversation: undefined, messageText: "" });
        setMissing(picked);
        return open(entry, g);
      }
      setView(undefined);
      setDown(message(error));
    };
    void api("GET", agentPath(entry.id) + query).then((next) => {
      if (!live()) return;
      accept(next);
      stop = follow(p.origin + agentPath(entry.id) + "/stream" + query, p.token, accept, () => {
        if (live()) void api("GET", agentPath(entry.id) + query).then(accept, fail);
      });
    }, fail);
  }
  // Roster polling never waits for a selected agent's view or stream to open.
  async function pollRoster() {
    if (polling || closed) return;
    polling = true;
    try {
      const body = await api("GET", "/api/agents");
      if (closed) return;
      let listing: Listing;
      try { listing = session.parseRoster(body); } catch (invalid) {
        const open = agent();
        const unsaved = !!(ui().messageText || ui().newText || ui().draft || ui().draftLimits || (ui().editing && ui().editing !== "message") || writes.dirty());
        if (open) drafts.delete(open.id);
        if (open) for (const key of [...texts.keys()]) if (key.startsWith(`${open.id}\u0000`)) texts.delete(key);
        setUi({ ...ui(), messageText: "", newText: "", draft: undefined, draftLimits: undefined });
        setList(undefined);
        connect();
        setDown(message(invalid));
        if (unsaved) setLost("Unsaved changes were discarded because the agent list was invalid.");
        return;
      }
      const before = agent();
      const next = listing.agents.find((entry) => entry.id === selectedId()) ?? listing.agents[0];
      if (before && before.id !== next?.id) drafts.set(before.id, { messageText: ui().messageText, newText: ui().newText, draft: ui().draft, draftLimits: ui().draftLimits, conversation: textFor });
      setList(listing);
      if (next?.id !== selectedId()) { picks++; setNotice(""); }
      setSelectedId(next?.id);
      const index = Math.max(0, listing.agents.findIndex((entry) => entry.id === next?.id));
      if (before?.id !== next?.id) textFor = chosen.get(next?.id ?? "");
      setUi(before?.id !== next?.id ? { ...initialUi(index), ...drafts.get(next?.id ?? ""), conversation: chosen.get(next?.id ?? "") } : { ...ui(), agent: index });
      if (!session.sameAgent(before, next) || before?.state !== next?.state) connect();
      if (!next) setDown("the host shows no agents");
      else if (next.state !== "ready") setDown(undefined);
    } catch (error) { if (!closed) setDown(message(error)); }
    finally { polling = false; }
  }
  const rosterTimer = setInterval(() => { void pollRoster(); }, 1000);
  void pollRoster();

  async function run(effect: Effect) {
    if (effect.kind === "notice") return setNotice(effect.text);
    // One line of the page before stays, so nothing falls between two pages.
    if (effect.kind === "note") return noteScroll && (Number.isFinite(effect.by) ? noteScroll.scrollBy(effect.by * Math.max(1, noteScroll.viewport.height - 1)) : noteScroll.scrollTo(effect.by < 0 ? 0 : noteScroll.scrollHeight));
    if (effect.kind === "draft" || effect.kind === "carry") return;
    if (effect.kind === "message") return sendMessage(effect.text, effect.mode);
    if (effect.kind === "create") return createChat(effect.text);
    if (effect.kind === "answer") return answerQuestion(effect.id, effect.text, effect.revision);
    if (effect.kind === "list") return refresh(effect.reset);
    if (effect.kind === "more") return loadList(effect.section, true);
    if (effect.kind === "conversation") {
      // Each conversation keeps its own message draft: save the one in the composer, bring back the other's.
      const who = agentId();
      if (who && textFor !== undefined) texts.set(textKey(who, textFor), ui().messageText);
      textFor = effect.id;
      setUi({ ...ui(), conversation: effect.id, messageText: who ? texts.get(textKey(who, effect.id)) ?? "" : "" });
      if (who) chosen.set(who, effect.id);
      setNotice("");
      setMissing(undefined);
      return switchTo();
    }
    if (effect.kind === "quit") { stop(); renderer.destroy(); return p.quit(); }
    if (effect.kind === "open") return p.open(effect.url);
    if (effect.kind === "retry") { connect(); return pollRoster(); }
    if (effect.kind === "agent") {
      picks++;
      setSelectedId(list()?.agents[effect.index]?.id);
      setMissing(undefined);
      textFor = chosen.get(agentId() ?? "");
      setUi({ ...ui(), ...drafts.get(agentId() ?? ""), conversation: chosen.get(agentId() ?? "") });
      setNotice("");
      setLost("");
      return connect();
    }
    if (effect.kind === "startup") {
      const { intent } = effect;
      if (!session.startupAllowed(intent, agent()) || busy()) return;
      const key = `${intent.id}/${intent.generation}`, epoch = gen;
      setStartupBusy(new Set([...startupBusy(), key]));
      try {
        await api("POST", `${agentPath(intent.id)}/startup/${intent.action}`, { generation: intent.generation } satisfies StartupBody);
        if (current(intent, epoch)) setNotice("Startup request accepted. Watching for the new state.");
      } catch (error) { if (current(intent, epoch)) setNotice(message(error)); }
      finally { setStartupBusy(new Set([...startupBusy()].filter((item) => item !== key))); void pollRoster(); }
      return;
    }
    const entry = agent(), epoch = gen;
    const id = entry?.id;
    if (!id || entry?.state !== "ready" || !view()) return setNotice("Not sent: the agent is not ready.");
    if (!view()!.selected) return setNotice("Wait for the conversation to load.");
    const requestId = (prefix: string) => effect.action.startsWith(prefix) ? decodeURIComponent(effect.action.slice(prefix.length)) : undefined;
    const steerId = effect.method === "POST" ? requestId("steer/") : undefined;
    const withdrawId = effect.method === "DELETE" ? requestId("messages/") : undefined;
    if (steerId !== undefined || withdrawId !== undefined) {
      const before = view()?.queuedMessages ?? [];
      const conversation = view()?.selected?.id;
      const result = steerId !== undefined ? await session.steer(id, steerId, conversation) : await session.withdraw(id, withdrawId!, conversation);
      if (result.status === "skipped" || !current(entry, epoch)) return;
      if (result.status === "failed") return setNotice(result.reason);
      if (result.status === "late") return setNotice("The agent already has this message.");
      if (steerId !== undefined) return setNotice("Message set to Steer.");
      // The stream may remove the row before the response, or arrive just after it.
      // Remove it locally on ACK too, so the next selected ID is already visible.
      const shown = view();
      const after = (shown?.queuedMessages ?? []).filter((row) => row.requestId !== withdrawId);
      if (ui().panel === "queue" && ui().queuedRequestId === withdrawId) {
        const next = session.neighbour(before, after, withdrawId!);
        setUi({ ...ui(), panel: next ? "queue" : "timeline", queuedRequestId: next });
      }
      if (shown) setView({ ...shown, queuedMessages: after });
      if (session.retire(id, withdrawId!, conversation)) withdrawn.add(withdrawId!);
      return setNotice("Message withdrawn.");
    }
    if (effect.action.startsWith("orders/")) return changeOrders(effect.method, effect.action, effect.body);
    const actionKey = `${id}/${effect.method}/${effect.action}`;
    if (pending.has(actionKey)) return;
    pending.add(actionKey);
    try {
      setNotice("");
      await api(effect.method, `${agentPath(id)}/${effect.action}`, effect.body);
      if (effect.action === "spec") {
        const { expectLimits: _pinned, ...sent } = (effect.body ?? {}) as Record<string, unknown>;
        const same = (draft: unknown) => JSON.stringify(draft) === JSON.stringify(sent);
        const saved = drafts.get(id);
        if (saved && same(saved.draft)) drafts.set(id, { ...saved, draft: undefined, draftLimits: undefined });
        if (!closed && agentId() === id) {
          if (same(ui().draft)) setUi({ ...ui(), draft: undefined, draftLimits: undefined });
          setNotice("Saved. Only this agent reopened.");
        }
      }
      if (!current(entry, epoch)) return;
    } catch (error) {
      if (current(entry, epoch)) setNotice(effect.action === "spec" && error instanceof ApiError ? specError(error.status, error.message, error.refusal) : message(error));
    } finally { pending.delete(actionKey); }
  }
  let picks = 0, sends = 0, shown: string[] = [];
  const withdrawn = new Set<string>();
  const showResult = (text: string) => { shown = (notice() === shown.join(" | ") ? shown : []).slice(-1).concat(text); setNotice(shown.join(" | ")); };
  async function sendMessage(text: string, mode: MessageMode) {
    const entry = agent(), pick = picks;
    const id = entry?.id;
    if (!id || entry?.state !== "ready" || !view()) return setNotice("Not queued: the agent is not ready. Your draft is kept.");
    // The message goes to the conversation on screen, named in the request; none is on screen while one loads.
    const conversation = view()!.selected?.id;
    if (conversation === undefined) return setNotice("Not queued: the conversation is loading. Your draft is kept.");
    const label = `#${++sends} "${text.trim().slice(0, 12)}${text.trim().length > 12 ? "…" : ""}"`;
    const sent = await session.send(id, text, mode, conversation);
    if (sent.status === "skipped") return;
    const gone = withdrawn.delete(sent.attempt.requestId);
    if (gone) session.retire(id, sent.attempt.requestId, conversation);
    if (sent.status === "failed") { if (!gone && !closed && selectedId() === id && pick === picks) showResult(`${label}: ${sent.reason}`); return; }
    const { attempt } = sent;
    // Admission belongs to this agent even if selection changed while awaiting ACK.
    // Keep the Settings draft, other agents' drafts and any newer message text.
    const saved = drafts.get(id);
    if (saved?.messageText.trim() === attempt.text && saved.conversation === conversation) drafts.set(id, { ...saved, messageText: "" });
    if (texts.get(textKey(id, conversation))?.trim() === attempt.text) texts.delete(textKey(id, conversation));
    if (!closed && agentId() === id && textFor === conversation && ui().messageText.trim() === attempt.text) setUi({ ...ui(), editing: undefined, messageText: "" });
    if (gone || closed || selectedId() !== id || pick !== picks) return;
    showResult(attempt.mode === "steer" ? `Steer queued for ${label}; read after the current tool round, or on resume.` : `Follow-up queued for ${label}; read on the next run, or on resume.`);
  }
  // A new operator chat. The request ID stays with the text until the host answers, so a retry after a lost reply makes
  // no second conversation; the text stays in the line until it is made.
  const starting = new Set<string>();
  const startIds = new Map<string, string>();
  async function createChat(text: string) {
    const entry = agent(), id = entry?.id;
    if (!id || entry?.state !== "ready" || !view()) return setNotice("Not started: the agent is not ready. Your text is kept.");
    const attempt = `${id}\u0000${text}`;
    if (starting.has(attempt)) return;
    starting.add(attempt);
    const requestId = startIds.get(attempt) ?? crypto.randomUUID();
    startIds.set(attempt, requestId);
    try {
      const made = await api("POST", `${agentPath(id)}/conversations`, { requestId, text } satisfies ChatBody) as { id?: unknown };
      if (typeof made?.id !== "number") throw new Error("The host named no conversation.");
      startIds.delete(attempt);
      const saved = drafts.get(id);
      if (saved?.newText.trim() === text) drafts.set(id, { ...saved, newText: "" });
      if (closed || agentId() !== id) return;
      if (ui().newText.trim() === text) setUi({ ...ui(), newText: "", editing: undefined });
      setUi({ ...ui(), cursor: undefined, reply: 0, open: [], raw: [], queuedRequestId: undefined, panel: ui().panel === "queue" ? "timeline" : ui().panel });
      void run({ kind: "conversation", id: made.id });
    } catch (error) { if (!closed && agentId() === id) setNotice(`Not started: ${message(error)}. Your text is kept.`); }
    finally { starting.delete(attempt); }
  }
  // An answer to a question. The request ID stays with the text until the host answers, so a retry after a lost reply
  // is admitted once. A refusal (a stale list revision, say) is a notice: nothing is sent again until the operator presses Enter.
  const answering = new Set<string>();
  const answerIds = new Map<string, string>();
  async function answerQuestion(conversation: number, text: string, revision: number) {
    const entry = agent(), id = entry?.id;
    if (!id || entry?.state !== "ready") return setNotice("Not sent: the agent is not ready. Your answer is kept.");
    const attempt = `${id}\u0000${conversation}\u0000${text}`;
    if (answering.has(attempt)) return;
    answering.add(attempt);
    const requestId = answerIds.get(attempt) ?? crypto.randomUUID();
    answerIds.set(attempt, requestId);
    try {
      await api("POST", `${agentPath(id)}/conversations/${conversation}`, { action: "answer", requestId, text, revision } satisfies ConversationBody);
      answerIds.delete(attempt);
      if (closed || agentId() !== id) return;
      if (ui().answer?.id === conversation && ui().answer?.text.trim() === text) setUi({ ...ui(), editing: undefined, answer: undefined });
      setNotice("Answered. The agent reads it on its next run.");
    } catch (error) { if (!closed && agentId() === id) setNotice(error instanceof ApiError && error.status === 409 ? `Not sent: ${error.message}. Enter sends it again.` : `Not sent: ${message(error)}. Your answer is kept.`); }
    finally { answering.delete(attempt); }
  }
  // The list's pages, one request per section; a newer request for a section, or another agent, drops an older answer.
  const filtered = () => !!(ui().q.trim() || ui().state);
  async function loadList(section: "needs" | "active" | "done", more = false) {
    const entry = agent();
    if (!entry || entry.state !== "ready") return;
    const n = ++seq[section], shown = more ? pages()[section] : undefined;
    const query = new URLSearchParams({ section });
    if (ui().q.trim()) query.set("q", ui().q.trim());
    if (ui().state) query.set("state", ui().state);
    if (shown?.next) query.set("cursor", shown.next);
    try {
      const body = await api("GET", `${agentPath(entry.id)}/conversations?${query}`) as ListPage;
      if (!Array.isArray(body?.rows)) throw new Error("The host sent no list.");
      if (n !== seq[section] || closed || agentId() !== entry.id) return;
      setPages({ ...pages(), [section]: { ...body, rows: [...(shown?.rows ?? []), ...body.rows] } });
      setListError("");
    } catch (error) { if (n === seq[section] && !closed && agentId() === entry.id) setListError(`Could not load the list. ${message(error)}`); }
  }
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => clearTimeout(searchTimer));
  // A new filter or search drops every page; a fold only loads Done when it first opens.
  function refresh(reset: boolean) {
    clearTimeout(searchTimer);
    const folded = ui().folds.today || ui().folds.earlier;
    if (!reset) { if (folded && !pages().done) void loadList("done"); return; }
    seq.needs++; seq.active++; seq.done++;
    setPages({});
    if (filtered()) void loadList("needs");
    void loadList("active");
    if (folded) void loadList("done");
  }
  const searching = (text: string) => { setUi({ ...ui(), q: text }); clearTimeout(searchTimer); searchTimer = setTimeout(() => refresh(true), 250); };
  // The list starts over for another agent or generation, with or without a view on screen. It reloads when that
  // agent's pushed list revision moves; the view of the agent before it says nothing.
  let listFor = "", listRevision = -1;
  createEffect(() => {
    const shown = view(), entry = agent();
    if (!entry) return;
    const key = `${entry.id}/${entry.generation}`;
    if (key !== listFor) { listFor = key; listRevision = -1; clearTimeout(searchTimer); seq.needs++; seq.active++; seq.done++; setPages({}); setListError(""); }
    const revision = session.sameAgent(shown, entry) ? shown?.conversations?.revision : undefined;
    if (revision === undefined || revision === listRevision) return;
    listRevision = revision;
    untrack(() => {
      if (filtered()) void loadList("needs");
      void loadList("active");
      if (ui().folds.today || ui().folds.earlier) void loadList("done");
    });
  });
  async function changeOrders(method: string, action: string, body?: unknown, draftId?: string, confirmed = false) {
    const entry = agent(), epoch = gen, id = entry?.id;
    if (!id || entry?.state !== "ready" || !view()) return setNotice("Not sent: the agent is not ready.");
    if (draftId && writing.get(id) === draftId) return;
    if (writing.has(id)) return setNotice("Wait for the last change to finish.");
    if (draftId) { const request = writes.submit(draftId, confirmed); if (!request) return; ({ method, path: action, body } = request); }
    const sentAt = (body as { revision?: number } | undefined)?.revision ?? view()!.operator.orderRevision;
    writing.set(id, draftId ?? "");
    let outcome: DraftOutcome = { ok: true };
    try { await api(method, `${agentPath(id)}/${action}`, body); }
    catch (error) { outcome = { ok: false, ...(error instanceof ApiError ? { status: error.status, refusal: error.refusal } : {}), message: message(error) }; }
    finally { writing.delete(id); }
    if (!current(entry, epoch)) return;
    if (writes.conflict(outcome)) writes.rejected("orders", sentAt);
    const ack = draftId ? writes.ack(draftId, outcome) : null;
    const shown = view();
    if (shown) writes.viewed("orders", shown.operator.orders.length);
    touch();
    if (!outcome.ok) return setNotice(ack?.unsure ? UNSURE : writes.conflict(outcome) ? "Orders changed. The list now shows the current orders." : outcome.message);
    const removed = method === "DELETE" ? Number(action.split("/").pop()) : undefined;
    const picked = ui().order;
    if (method === "DELETE" && writes.bumped("orders", sentAt, removed)) writes.rejected("orders", sentAt);
    if (method !== "POST" && picked.revision === sentAt) setUi({ ...ui(), order: { index: picked.index, revision: removed !== undefined && removed <= picked.index ? -1 : sentAt + 1 } });
    touch();
    setNotice(method === "POST" ? "Order added." : method === "PUT" ? "Order saved." : "Order removed.");
  }
  function openDraft(row?: OrderRow) {
    const held = writes.get("edit");
    if (held?.state === "conflicted" && writes.changed(held)) { setNotice("Your edit is kept: e uses it on this row, esc discards it."); return false; }
    writes.open(row ? "edit" : "add:orders", row ? { list: "orders", kind: "edit", target: row, text: row.expect } : { list: "orders", kind: "add", text: "" }, () => true);
    touch();
    return true;
  }
  function carry(row: OrderRow) {
    const held = kept();
    if (!held) return void setNotice("There is no kept edit to use.");
    if (!writes.carryable("orders", row.revision)) return void setNotice("The list is refreshing. Press e again when it arrives.");
    writes.carry(held.id, row);
    touch();
    return true;
  }
  createEffect(() => {
    tick();
    const editing = ui().editing;
    if ((editing === "order" && !writes.get("add:orders")) || (editing === "orderEdit" && !editor())) setUi({ ...ui(), editing: undefined });
  });

  useKeyboard((event) => {
    const key = keyName(event);
    const id = agentId();
    if (id) drafts.set(id, { messageText: ui().messageText, newText: ui().newText, draft: ui().draft, draftLimits: ui().draftLimits, conversation: textFor });
    if (ui().editing) {
      if (ui().editing === "message" && ui().tab === "timeline" && (key === "ctrl+s" || key === "enter")) {
        // Global listeners run before focused renderables. Consume the shortcut so
        // OpenTUI neither swallows Ctrl+S nor inserts its control byte into the draft.
        event.preventDefault();
        const next = press(ui(), key, view(), list()?.agents.length ?? 0, agent(), busy(), { narrow: narrow(), pages: pages(), noteMore: noteMore() });
        if (next.effect) void run(next.effect);
      } else if ((ui().editing === "new" || ui().editing === "search" || ui().editing === "answer") && view() && (key === "enter" || key === "escape" || answerPick(ui(), key) !== undefined)) {
        event.preventDefault();
        const next = press(ui(), key, view(), list()?.agents.length ?? 0, agent(), busy(), { narrow: narrow(), pages: pages(), noteMore: noteMore() });
        setUi(next.ui);
        if (next.effect) void run(next.effect);
      } else if (key === "ctrl+r" && ui().editing === "order") {
        event.preventDefault();
        const held = writes.get("add:orders");
        if (held?.unsure !== undefined) void changeOrders("POST", "orders", undefined, held.id, true);
      } else if (key === "escape") {
        event.preventDefault();
        const held = ui().editing === "order" ? writes.get("add:orders") : ui().editing === "orderEdit" ? writes.get("edit") : undefined;
        if (held) writes.cancel(held.id);
        touch();
        setUi({ ...ui(), editing: undefined });
      }
      return;
    }
    if (key === "escape" && ui().tab === "settings" && !ui().confirm && !ui().help && kept()) { writes.cancel(kept()!.id); touch(); return; }
    const next = press(ui(), key, view(), list()?.agents.length ?? 0, agent(), busy(), { narrow: narrow(), pages: pages(), noteMore: noteMore() });
    if (next.effect?.kind === "draft" && !openDraft(next.effect.row)) return;
    if (next.effect?.kind === "carry") {
      event.preventDefault();
      if (carry(next.effect)) setUi({ ...next.ui, editing: "orderEdit" });
      return;
    }
    // Global listeners run before focused inputs; consume the key so it isn't typed into the new line.
    if (next.ui.editing) event.preventDefault();
    setUi(next.ui);
    if (next.effect) void run(next.effect);
  });

  const drawn = createMemo(() => { const current = view(); return current && screen(current, dims().width); });
  const narrow = () => drawn()?.narrow ?? false;
  const mainWidth = () => dims().width - (narrow() ? 0 : COLUMN) - (!narrow() && ui().sidebar ? 42 : 0) - 2;
  const head = createMemo(() => heading(view()?.selected, mainWidth(), new Date(), missing() !== undefined));
  const rows = createMemo(() => {
    const shown = view();
    return shown ? listing(shown, { pages: pages(), q: ui().q, state: ui().state, folds: ui().folds, open: ui().conversation ?? shown.selected?.id, cursor: ui().cursor, focused: ui().panel === "list", width: narrow() ? dims().width : COLUMN }) : [];
  });
  let listScroll: ScrollBoxRenderable | undefined;
  createEffect(() => { const at = ui().cursor; if (at && ui().panel === "list" && listScroll) listScroll.scrollChildIntoView(`list-${at}`); });
  const items = createMemo(() => (drawn()?.turns ?? []).flatMap((turn) => (turn.replies.length ? turn.replies.map((reply) => reply.key) : [turn.key])));
  const selected = () => items()[Math.max(0, Math.min(ui().reply, items().length - 1))];
  let scroll: ScrollBoxRenderable | undefined;
  let sidebarScroll: ScrollBoxRenderable | undefined;
  // What waits on the operator takes the rows its text needs, at most half the screen less six, and scrolls past that.
  // Panels share a narrow column, so the room is what the conversation's box was given, less its border, two rows for
  // the latest reply and one for the hint. Under three rows, the facts fold away first. A scrollbox does not size
  // itself to its content, and only the drawn text knows how many rows it wraps to.
  let talkBox: BoxRenderable | undefined;
  let noteScroll: ScrollBoxRenderable | undefined;
  let noteText: TextRenderable | undefined;
  const [talkRows, setTalkRows] = createSignal(0);
  const [noteRows, setNoteRows] = createSignal(1);
  const facts = () => (head().note && talkRows() - 5 - head().facts.length < 3 ? [] : head().facts);
  const noteCap = () => Math.max(1, Math.min(Math.floor(dims().height / 2) - 6, talkRows() - 5 - facts().length));
  const noteMore = () => Boolean(head().note) && noteRows() > noteCap();
  // Not even a row for the note and one for the hint: the note's one row says how to read on, and the timeline, which
  // has no row either, is left out so it does not draw over the reply box.
  const noteBare = () => noteMore() && talkRows() - 2 < 2;
  // Help and Settings unmount both, and a box that is not drawn reads 0 rows: the last drawn size stands until it is back.
  const measureNote = () => {
    if (talkBox?.height) setTalkRows(talkBox.height);
    if (head().note && noteText?.height) setNoteRows(noteText.height);
  };
  renderer.addPostProcessFn(measureNote);
  onCleanup(() => renderer.removePostProcessFn(measureNote));
  createEffect(on(() => view()?.selected?.id, () => noteScroll?.scrollTo(0)));
  let settingsScroll: ScrollBoxRenderable | undefined;
  createEffect(() => { const key = selected(); if (key && scroll) scroll.scrollChildIntoView(key); });
  createEffect(() => {
    const id = ui().queuedRequestId;
    const present = drawn()?.sidebar.queued.some((row) => row.requestId === id);
    if (ui().panel === "queue" && present && sidebarScroll) sidebarScroll.scrollChildIntoView(`queue-${id}`);
  });
  createEffect(() => {
    const target = ui().editing === "order" ? undefined : ui().panel === "orders" ? `order-${ui().order.index}` : ui().panel === "fields" ? `field-${FIELDS[ui().field]}` : undefined;
    if (ui().tab === "settings" && target && settingsScroll) settingsScroll.scrollChildIntoView(target);
  });
  const editorLayout = createMemo(() => ui().editing === "order"
    ? `${dims().width}x${dims().height}|${drawn()?.frozen}|${view()?.operator.paused}|${Boolean(kept())}|${lost()}|${notice()}\n${(drawn()?.sidebar.orders ?? []).join("\n")}`
    : undefined);
  // The editor scrolls into view when it opens and whenever its place in the content or the viewport height changes; a live edit that keeps an order's height leaves the operator's scroll alone.
  let editorSeen: string | undefined;
  createEffect(() => {
    // Settings is torn down while the console is out of reach and rebuilt at the top, so the place seen before no longer holds.
    if (editorLayout() === undefined || !drawn()) { editorSeen = undefined; return; }
    const reveal = () => {
      renderer.removePostProcessFn(reveal);
      const editor = settingsScroll?.content.findDescendantById("new-order");
      if (ui().editing !== "order" || !settingsScroll || !editor) return;
      // Scrolling translates the content and the editor alike, so their difference is the editor's place in the content, not on screen.
      const placed = `${editor.y - settingsScroll.content.y}|${settingsScroll.viewport.height}`;
      if (placed === editorSeen) return;
      editorSeen = placed;
      settingsScroll.scrollChildIntoView("new-order");
    };
    renderer.addPostProcessFn(reveal);
    onCleanup(() => renderer.removePostProcessFn(reveal));
    renderer.requestRender();
  });
  const startup = () => { const entry = agent(); return entry && startupScreen(entry); };
  const banner = () => { const listing = list(); return listing && environmentBanner(listing.env); };
  const draft = () => ui().draft ?? view()?.spec;
  // A stream can confirm removal before DELETE replies, or after its reply is
  // lost. Leave a vanished withdrawal target on a visible, non-destructive panel.
  createEffect(() => {
    const current = view(), id = agentId();
    if (!current || !id) return;
    // The session forgets rows the stream removed. A withdrawal it names leaves the selection.
    if (!current.selected) return;
    const gone = session.observe(id, current.queuedMessages, current.selected.id);
    const selected = ui().queuedRequestId;
    if (ui().panel === "queue" && selected && gone.includes(selected)) setUi({ ...ui(), panel: "timeline", queuedRequestId: undefined });
  });
  const queueSelected = (requestId: string) => ui().panel === "queue" && ui().queuedRequestId === requestId;

  return (
    <box flexDirection="column" width="100%" height="100%">
      <Show when={drawn()} fallback={
        <box flexDirection="column" flexGrow={1}>
          <Show when={banner()}>{(b: () => NonNullable<ReturnType<typeof banner>>) => <box flexShrink={0} backgroundColor={TONE[b().tone]} paddingX={1}><text fg="#ffffff"><b>{b().text}</b></text></box>}</Show>
          <box flexDirection="column" border borderColor={down() || agent()?.state === "stopped" ? BAD : MUTED} title={` ${down() ? "Can't reach the console" : startup()?.title ?? "Connecting"} `} padding={1} margin={1}>
            <text><b>{clean(agentId() ?? "Console")}</b>{agent()?.role ? ` (${clean(agent()?.role ?? "")})` : ""}</text>
            <text>{startup()?.detail ?? `Connecting to ${p.origin}…`}</text>
            <Show when={down()}><text fg={BAD}>{clean(down() ?? "")}</text></Show>
            <Show when={!agent()}><text fg={MUTED}>{`Console: ${p.origin}. Is bun run agents --console still running? A restarted host prints a new link with a new token.`}</text></Show>
            <text>{busy() ? "Sending startup request…" : startup()?.action}</text>
            <text fg={MUTED}>Messages are not queued until this agent is ready.</text>
            <Show when={ui().messageText || ui().draft}><text fg={WARN}>Your unsent draft is kept in memory.</text></Show>
            <text><b>&lt; / &gt;</b> switch agent · <b>?</b> help</text>
            <text><b>r</b> retry · <b>q</b> quit</text>
            <Show when={lost()}><text fg={WARN}>{lost()}</text></Show>
            <Show when={notice()}><text fg={WARN}>{notice()}</text></Show>
          </box>
          <Show when={ui().help}><box flexDirection="column" paddingX={2}>
            <text>Starting: x cancels startup. Stopped: R retries startup.</text>
            <text>Ready: R retries an abandoned event. Other controls require a ready view.</text>
            <text>&lt; / &gt; switches agents even while this agent waits. ? or esc closes help.</text>
          </box></Show>
        </box>
      }>
        {(s: () => Screen) => (
          <>
            <box height={1} flexShrink={0} backgroundColor={TONE[s().banner.tone]} paddingX={1}><text fg="#ffffff"><b>{s().banner.text}</b></text></box>
            <box height={1} paddingX={1}>
              <text>
                <Span fg={MUTED}>‹ </Span><b>{clean(agent()?.id ?? "")}</b>{` (${clean(agent()?.role ?? "")})`}<Span fg={MUTED}> ›   </Span>
                <Span fg={ui().tab === "timeline" ? ACCENT : MUTED}>{ui().tab === "timeline" ? "[1 Timeline]" : " 1 Timeline "}</Span>
                <Span fg={ui().tab === "settings" ? ACCENT : MUTED}>{ui().tab === "settings" ? "[2 Settings]" : " 2 Settings "}</Span>
                <Span fg={view()?.operator.paused ? WARN : OK}>{`   ● ${s().state}${s().slots}`}</Span>
                {`   spend ${s().spend.today}${s().spend.limit ? ` of ${s().spend.limit}` : ""}`}<Span fg={MUTED}>{"   ? help"}</Span>
              </text>
            </box>
            <Show when={s().frozen}>
              <box flexShrink={0} backgroundColor="#7f1d1d" paddingX={1}><text fg="#ffffff"><b>SPENDING FROZEN</b>{`  ${s().freeze.bar}`}</text></box>
            </Show>
            <Show when={view()?.operator.paused}>
              <box height={1} paddingX={1}><text fg={WARN}>{`Paused: events are still received and stored. ${s().state.replace("paused · ", "")}; steers run before follow-ups on resume (p).`}</text></box>
            </Show>
            <Show when={ui().confirm}>
              {(confirm: () => NonNullable<Ui["confirm"]>) => (
                <box flexDirection="column" flexShrink={0} border borderColor={WARN} title=" Confirm " paddingX={1}>
                  <Show when={confirm().kind === "freeze"} fallback={<Show when={confirm().kind === "archive"} fallback={<text>Save agent.json and reopen only this agent? Saving mid-turn records a write in flight as uncertain.</text>}><text>{`Archive "${clean((confirm() as { title: string }).title)}"? It leaves the list and becomes read-only.`}</text></Show>}>
                    <text>{s().freeze.confirm}</text>
                  </Show>
                  <For each={(() => { const c = confirm(); return c.kind === "save" ? c.lines : []; })()}>{(line) => <text fg={WARN}>{`Confirm spending change: ${line}`}</text>}</For>
                  <text><b>y</b> yes · <b>n</b> no</text>
                </box>
              )}
            </Show>
            <Show when={ui().help}>
              <box flexDirection="column" border borderColor={ACCENT} title=" Keys " paddingX={1} flexGrow={1}>
                <For each={HELP}>{([keys, what]) => <text><Span fg={ACCENT}>{keys.padEnd(8)}</Span>{what}</text>}</For>
                <text fg={MUTED}>The mouse toggles tool-call badges and scrolls. ? or esc closes this.</text>
              </box>
            </Show>
            <Show when={!ui().help && ui().tab === "timeline"}>
              <box flexDirection={narrow() ? "column" : "row"} flexGrow={1} minHeight={0}>
                <Show when={!narrow() || ui().listOpen}>
                  <box flexDirection="column" flexShrink={0} height={narrow() ? "40%" : undefined} width={narrow() ? "100%" : COLUMN} border borderColor={ui().panel === "list" ? ACCENT : MUTED} title=" Conversations · n new ">
                    <box flexShrink={0} flexDirection="column" paddingX={1}>
                      <Show when={ui().editing === "search"} fallback={<text wrapMode="none" truncate fg={ui().q ? undefined : MUTED}>{`/ ${clean(ui().q) || "Search jobs"}`}</text>}>
                        <box flexDirection="row" height={1}><text>/ </text><input focused flexGrow={1} placeholder="Search jobs" value={untrack(() => ui().q)} onInput={searching} /></box>
                      </Show>
                      <text wrapMode="none" truncate fg={ui().state ? ACCENT : MUTED}>{view() ? filterLine(view()!, ui().state, narrow() ? dims().width : COLUMN) : ""}</text>
                    </box>
                    <scrollbox ref={(box: ScrollBoxRenderable) => { listScroll = box; }} flexGrow={1} paddingX={1}>
                      <For each={rows()}>{(item) => (
                        <Switch>
                          <Match when={item.kind === "band" && item}>{(band) => <text wrapMode="none" truncate>{" "}<b>{band().text}</b></text>}</Match>
                          <Match when={item.kind === "note" && item}>{(note) => <text wrapMode="none" truncate fg={MUTED}>{`  ${note().text}`}</text>}</Match>
                          <Match when={(item.kind === "fold" || item.kind === "more") && item}>{(line) => <box id={`list-${(line() as { key: string }).key}`}><text wrapMode="none" truncate fg={(line() as { cursor: boolean }).cursor ? ACCENT : MUTED}>{`${(line() as { cursor: boolean }).cursor ? "▶ " : "  "}${line().text}`}</text></box>}</Match>
                          <Match when={item.kind === "row" && item}>{(entry) => {
                            const r = () => entry() as Extract<typeof item, { kind: "row" }>;
                            return (
                              <box id={`list-${r().key}`} flexDirection="column" backgroundColor={r().open ? SELECTED : undefined}>
                                <text wrapMode="none" truncate><Span fg={r().bang === "bad" ? BAD : r().bang === "warn" ? WARN : r().cursor ? ACCENT : undefined}>{r().lead}</Span>{r().title}{r().gap}<Span fg={r().live ? OK : MUTED}>{r().right}</Span></text>
                                <text wrapMode="none" truncate fg={r().bang ? WARN : MUTED}>{r().sub}</text>
                              </box>
                            );
                          }}</Match>
                        </Switch>
                      )}</For>
                      <Show when={listError()}><text fg={WARN}>{listError()}</text></Show>
                    </scrollbox>
                  </box>
                </Show>
                <box flexDirection="column" flexGrow={1} minHeight={5}>
                  <Show when={s().attention.length > 0 && (!narrow() || ui().alerts)}>
                    <box flexDirection="column" flexShrink={0} border borderColor={ui().panel === "attention" ? ACCENT : WARN} title={` Needs attention · ${s().attention.length} `} paddingX={1}>
                      <For each={s().attention}>{(item, at) => (
                        <box flexDirection="column">
                          <text>
                            {at() === Math.min(ui().alert, s().attention.length - 1) ? (ui().panel === "attention" ? "▶ " : "› ") : "  "}
                            <Span fg={item.kind === "uncertain" ? WARN : BAD}>{item.title}</Span><Span fg={MUTED}>{`   ${item.keys}`}</Span>
                          </text>
                          <text fg={MUTED}>{`    ${item.detail}`}</text>
                          <Show when={item.raw && ui().raw.includes(`alert:${item.id}`)}><text fg={MUTED}>{item.raw}</text></Show>
                        </box>
                      )}</For>
                    </box>
                  </Show>
                  <box ref={(box: BoxRenderable) => { talkBox = box; }} flexDirection="column" flexGrow={1} flexBasis={0} minHeight={0} border borderColor={ui().panel === "timeline" ? ACCENT : MUTED} title={` ${head().title} `}>
                    <Show when={facts().length}>
                      <box flexShrink={0} flexDirection="column" paddingX={1}><For each={facts()}>{(line) => <text wrapMode="none" truncate fg={MUTED}>{line}</text>}</For></box>
                    </Show>
                    <Show when={head().note}>
                      <scrollbox ref={(box: ScrollBoxRenderable) => { noteScroll = box; }} flexGrow={0} flexShrink={0} height={Math.min(noteRows(), noteCap())} paddingX={1}><text ref={(text: TextRenderable) => { noteText = text; }} fg={WARN}>{noteBare() ? `▼ Tab, j/k · ${head().note}` : head().note}</text></scrollbox>
                      <Show when={noteMore() && !noteBare()}><text flexShrink={0} paddingX={1} wrapMode="none" truncate fg={ui().panel === "note" ? ACCENT : MUTED}>{ui().panel === "note" ? "▶ j/k scroll · g/G ends · Tab leaves" : "▼ more · Tab, then j/k"}</text></Show>
                    </Show>
                  <scrollbox ref={(box: ScrollBoxRenderable) => { scroll = box; }} visible={!noteBare()} flexGrow={1} stickyScroll stickyStart="bottom">
                    <For each={s().turns}>{(turn) => (
                      <box flexDirection="column" paddingX={1} marginBottom={1}>
                        <text><Span fg={TAG[turn.tag]}><b>{turn.tag}</b></Span><Span fg={MUTED}>{`  ${time(turn.at)}  `}</Span><Show when={turn.link} fallback={turn.title}><a href={turn.link!}>{turn.title}</a></Show></text>
                        <Show when={turn.raw && ui().raw.includes(`turn:${turn.key}`)}>
                          <box border borderColor={MUTED} title=" raw event · plain text " paddingX={1}><text fg={MUTED}>{turn.raw}</text></box>
                        </Show>
                        <Show when={!turn.replies.length}>
                          <box id={turn.key} backgroundColor={selected() === turn.key ? SELECTED : undefined}><text fg={MUTED}>{`${selected() === turn.key ? "▶ " : "  "}No reply yet.`}</text></box>
                        </Show>
                        <For each={turn.replies}>{(reply) => {
                          const open = () => ui().open.includes(reply.key);
                          const mark = () => (selected() === reply.key ? "▶ " : "  ");
                          // A leading paragraph shares the name's line; the other blocks sit under it.
                          const blocks = markdown(reply.text), lead = blocks[0]?.kind === "p" ? blocks[0] : undefined, rest = lead ? blocks.slice(1) : blocks;
                          return (
                            <box id={reply.key} flexDirection="column" backgroundColor={selected() === reply.key ? SELECTED : undefined}>
                              <text>{mark()}<Span fg={ACCENT}>{`${clean(view()?.id ?? "Agent")} — `}</Span>{lead ? <Runs runs={lead.runs} /> : blocks.length ? "" : reply.calls.length ? "(tool calls only)" : "(empty reply: the model returned no text, possibly an error)"}</text>
                              <Show when={rest.length}>
                                <box flexDirection="column" paddingLeft={4}><Blocks blocks={rest} /></box>
                              </Show>
                              <Show when={reply.badge}>
                                <box onMouseDown={() => setUi({ ...ui(), open: toggle(ui().open, reply.key) })}>
                                  <text fg={/failed|uncertain/.test(reply.badge ?? "") ? WARN : MUTED}>{`    [${open() ? "▾" : "▸"} ${reply.badge}]`}</text>
                                </box>
                              </Show>
                              <Show when={open()}>
                                <For each={reply.calls}>{(call) => (
                                  <text>{"      "}<Span fg={OUTCOME[call.outcome]}>{call.outcome.padEnd(10)}</Span>{`${call.name} ${call.arguments.slice(0, 80)}`}<Span fg={MUTED}>{call.error ? `  ${call.error}` : ""}</Span></text>
                                )}</For>
                              </Show>
                              <For each={reply.tasks}>{(task) => (
                                <text>{"    "}<Span fg={MUTED}>{`${task.via}  `}</Span><b>{task.title}</b><Span fg={MUTED}>{task.summary ? `  ${task.summary}  ` : "  "}</Span>
                                  <a href={task.link}>{task.link}</a>
                                </text>
                              )}</For>
                            </box>
                          );
                        }}</For>
                      </box>
                    )}</For>
                  </scrollbox>
                  </box>
                  <box height={3} flexShrink={0} border borderColor={ui().editing === "message" || ui().editing === "new" || ui().editing === "answer" ? ACCENT : MUTED} title={ui().editing === "new" ? " New conversation · Enter start · esc close " : ui().editing === "answer" ? ` Answer${ui().answer?.options.length ? ` · 1-${ui().answer!.options.length} pick` : ""} · Enter send · esc close ` : " Message · Enter follow-up · Ctrl+S steer "} paddingX={1}>
                    <Show when={ui().editing === "message" || ui().editing === "new" || ui().editing === "answer"} fallback={<text fg={MUTED}>{`m to write to ${clean(view()?.id ?? "the agent")}; Enter next run / Ctrl+S after tool round`}</text>}>
                      <Show when={ui().editing === "answer"} fallback={<Show when={ui().editing === "new"} fallback={<input focused placeholder="Your message to the agent" value={ui().messageText} onInput={(text: string) => setUi({ ...ui(), messageText: text })} />}>
                        <input focused placeholder="First message of the new conversation" value={ui().newText} onInput={(text: string) => setUi({ ...ui(), newText: text })} />
                      </Show>}>
                        <input focused placeholder="Your answer" value={ui().answer?.text ?? ""} onInput={(text: string) => { const open = ui().answer; if (open) setUi({ ...ui(), answer: { ...open, text } }); }} />
                      </Show>
                    </Show>
                  </box>
                </box>
                <Show when={ui().sidebar}>
                  <scrollbox ref={(box: ScrollBoxRenderable) => { sidebarScroll = box; }} flexShrink={0} height={narrow() ? "50%" : undefined} width={narrow() ? "100%" : 42} border borderColor={ui().panel === "queue" ? ACCENT : MUTED} title=" Agent " paddingX={1}>
                    <text fg={ui().panel === "queue" ? ACCENT : undefined}><b>{`Queued messages · ${s().sidebar.queued.length}`}</b></text>
                    <text fg={MUTED}>Tab focus · j/k select · w withdraw</text>
                    <For each={s().sidebar.queued} fallback={<text fg={MUTED}>None waiting.</text>}>{(row) => (
                      <box id={`queue-${row.requestId}`} flexDirection="column" backgroundColor={queueSelected(row.requestId) ? SELECTED : undefined}>
                        <text><Span fg={ACCENT}>{`${queueSelected(row.requestId) ? "▶ " : "  "}${row.label}`}</Span><Span fg={MUTED}>{row.mode === "followUp" ? " · s steer · w withdraw" : " · w withdraw"}</Span></text>
                        <text>{row.text}</text>
                      </box>
                    )}</For>
                    <Show when={ui().panel === "queue" && ui().queuedRequestId && !s().sidebar.queued.some((row) => row.requestId === ui().queuedRequestId)}><text fg={MUTED}>Selected message left the queue. j/k selects another.</text></Show>
                    <text> </text>
                    <text><b>Ready to work? </b><Span fg={s().sidebar.readiness.some((check) => !check.ok) ? WARN : OK}>{(() => { const n = s().sidebar.readiness.filter((check) => !check.ok).length; return n ? `${n} problem${n === 1 ? "" : "s"}` : "yes"; })()}</Span></text>
                    <For each={s().sidebar.readiness}>{(check) => <text><Span fg={check.ok ? OK : WARN}>{check.ok ? "✓ " : "✗ "}</Span>{`${check.label}: `}<Span fg={MUTED}>{check.detail}</Span></text>}</For>
                    <text> </text>
                    <text><b>Tasks</b></text>
                    <For each={Object.entries(s().sidebar.tasks)}>{([group, refs]) => (
                      <box flexDirection="column">
                        <text fg={MUTED}>{`${group} · ${refs.length}`}</text>
                        <For each={refs}>{(ref) => <text>{"  "}<a href={ref.link}>{ref.title}</a></text>}</For>
                      </box>
                    )}</For>
                    <text> </text>
                    <text><b>Spend today (UTC) </b>{`${s().spend.today}${s().spend.limit ? ` of ${s().spend.limit}` : ""}`}</text>
                    <Show when={s().spend.uncertain !== "$0.00"}><text fg={WARN}>{`includes ${s().spend.uncertain} uncertain`}</text></Show>
                    <text> </text>
                    <text><b>{`Standing orders · ${s().sidebar.orders.length}`}</b></text>
                    <For each={s().sidebar.orders}>{(order) => <text fg={MUTED}>{`• ${order}`}</text>}</For>
                  </scrollbox>
                </Show>
              </box>
            </Show>
            <Show when={!ui().help && ui().tab === "settings"}>
              <box flexDirection={narrow() ? "column" : "row"} flexGrow={1} minHeight={0}>
                <box flexDirection="column" flexGrow={narrow() ? 2 : 1} flexBasis={narrow() ? 0 : undefined} flexShrink={1} minHeight={0}>
                <Show when={kept()}>
                  {(held: () => NonNullable<ReturnType<typeof kept>>) => (
                    <box flexDirection="column" flexShrink={0} border borderColor={WARN} title={(tick(), writes.carryable("orders", view()?.operator.orderRevision ?? -1)) ? " e use on selected row · esc discard " : " list refreshing · esc discard "} paddingX={1}>
                      <text wrapMode="none" truncate>{clean(held().text)}</text>
                    </box>
                  )}
                </Show>
                <scrollbox ref={(box: ScrollBoxRenderable) => { settingsScroll = box; }} flexGrow={1} flexShrink={1} minHeight={0}>
                  <box flexDirection="column" border borderColor={ui().panel === "orders" ? ACCENT : MUTED} title=" Standing orders · a add · d delete · e use kept edit " paddingX={1}>
                    <Index each={s().sidebar.orders} fallback={<text fg={MUTED}>None yet. The agent reads these on every turn and can't remove them. Orders guide the agent. Nothing enforces them.</text>}>
                      {(order, at) => <Show when={ui().editing === "orderEdit" && editor()?.target?.index === at} fallback={<text id={`order-${at}`}>{`${pickedRow() === at ? "▶ " : "  "}${at + 1}. ${order()}`}</text>}>
                        {rowInput()}
                      </Show>}
                    </Index>
                    <Show when={ui().editing === "orderEdit" && editor() && editor()!.target!.index >= s().sidebar.orders.length}>{rowInput()}</Show>
                    <Show when={ui().editing === "order"}>
                      <input id="new-order" focused value={untrack(orderDraft)} placeholder="New standing order; enter adds it" onInput={(text: string) => { const held = writes.get("add:orders"); if (held) writes.type(held.id, text); touch(); }} onSubmit={(text: unknown) => { const held = writes.get("add:orders"); if (!held) return; writes.type(held.id, String(text)); if (held.unsure === String(text).trim()) return setNotice(UNSURE); void changeOrders("POST", "orders", undefined, held.id); }} />
                      <Show when={projection.mentionsMoney(orderDraft())}><text fg={WARN}>Orders guide the agent. Nothing enforces them. The cap that holds is the spending limits below.</text></Show>
                    </Show>
                  </box>
                  <box flexDirection="column" border borderColor={ui().panel === "fields" ? ACCENT : MUTED} title=" agent.json · enter edit · ctrl+s save & reopen · esc discard " paddingX={1}>
                    <For each={[...FIELDS]}>{(field, at) => (
                      <box id={`field-${field}`} flexDirection="row" height={1}>
                        <text>{`${ui().panel === "fields" && at() === ui().field ? "▶ " : "  "}${LABEL[field].padEnd(20)}`}</text>
                        <Show when={ui().editing === field} fallback={
                          <text fg={view() && draft() && fieldValue(draft()!, field) !== fieldValue(view()!.spec, field) ? WARN : undefined}>{clean(draft() ? fieldValue(draft()!, field) || "none" : "")}</text>
                        }>
                          <input focused flexGrow={1} value={draft() ? fieldValue(draft()!, field) : ""} onSubmit={(value: unknown) => { const current = view(); setUi({ ...(current ? setField(ui(), current, field, String(value)) : ui()), editing: undefined }); }} />
                        </Show>
                      </box>
                    )}</For>
                    <Show when={ui().draft}><text fg={WARN}>Unsaved changes · ctrl+s saves and reopens only this agent · esc discards</text></Show>
                    <text fg={MUTED}>Checked against the strict agent schema first; nothing is written if it fails.</text>
                  </box>
                </scrollbox>
                </box>
                <scrollbox border borderColor={MUTED} title=" What the agent reads every turn " width={narrow() ? "100%" : "45%"} flexGrow={narrow() ? 1 : 0} flexBasis={narrow() ? 0 : undefined} minHeight={0}>
                  <text fg={MUTED}>{clean(view()?.prompt ?? "")}</text>
                </scrollbox>
              </box>
            </Show>
            <Show when={lost()}><box flexShrink={0} paddingX={1}><text fg={WARN}>{lost()}</text></box></Show>
            <Show when={notice()}><box flexShrink={0} paddingX={1}><text fg={WARN}>{notice()}</text></box></Show>
            <box height={1} paddingX={1}>
              <text fg={MUTED}>{(ui().tab === "settings"
                ? "tab orders/fields · j/k move · a add · d delete · e use edit · enter edit · ctrl+s save · esc discard · 1 timeline · ? help · q quit"
                : narrow()
                ? `[ ] conv · n new · i list/agent · A answer · X archive · a alerts (${s().attention.length}) · ? help · q quit`
                : "[ ] conversation · n new · / search · t filter · enter open · m message · A answer · X archive · i agent · ? help · q quit")}</text>
            </box>
          </>
        )}
      </Show>
    </box>
  );
}

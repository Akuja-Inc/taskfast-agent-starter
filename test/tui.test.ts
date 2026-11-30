import { readFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import type { ConsoleView } from "../src/console.js";
import { eventProblem } from "../src/core/event.js";
import { initialOperator, MESSAGE_PREFIX } from "../src/core/operator.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { buildTimeline } from "../src/core/timeline.js";
import { actionError, initialUi, messageAttempt, messageBody, press, setField, withdrawnSelection, type Effect, type Ui } from "../src/tui/keys.js";
import { roster, sameAgent, startupAllowed, parseLink } from "../src/tui/link.js";
import { clean, screen, startupScreen } from "../src/tui/screen.js";
import { example } from "./example.js";

const token = "c".repeat(64);
const TASK = "11111111-1111-4111-8111-111111111111";
const NOW = new Date("2026-10-13T12:00:00Z");
const result = (id: string, name: string, body: unknown): Message => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: JSON.stringify(body) }], isError: false, timestamp: 2 });

// One poster agent's view as the console sends it: a check-in with four tool calls
// (one failed), an event whose one call is uncertain, and a message from the user.
function fixtureView(env: ConsoleView["env"] = "local"): ConsoleView {
  const transcript: Message[] = [
    { role: "user", content: "Check your marketplace work in your poster role.", timestamp: Date.parse("2026-10-13T09:00:00Z") },
    fauxAssistantMessage([
      fauxToolCall("task_list", {}, { id: "a" }), fauxToolCall("post_task", { title: "Edit a page" }, { id: "b" }),
      fauxToolCall("escrow_sign", { task_id: TASK }, { id: "c" }), fauxToolCall("message_send", { task_id: TASK, content: "Hi" }, { id: "d" }),
    ], { stopReason: "toolUse" }),
    result("a", "task_list", { tasks: [] }), result("b", "post_task", { task: { id: TASK } }),
    result("c", "escrow_sign", { failed: "insufficient balance" }), result("d", "message_send", {}),
    fauxAssistantMessage("Posted the job.\x1b]0;pwned\x07"),
    { role: "user", content: `Marketplace event:\n${JSON.stringify({ event_id: "e1", event: "bid.created", task_id: TASK })}`, timestamp: Date.parse("2026-10-13T10:00:00Z") },
    fauxAssistantMessage([fauxToolCall("bid_accept", { task_id: TASK, bid_id: "b1" }, { id: "e" })], { stopReason: "toolUse" }),
    result("e", "bid_accept", { uncertain: "timed out" }),
    { role: "user", content: `${MESSAGE_PREFIX}Post one more job.`, timestamp: Date.parse("2026-10-13T11:00:00Z") },
  ];
  return {
    id: "me", env, queuedMessages: [],
    spec: parseAgentSpec(example("brisk-poster")),
    operator: { ...initialOperator(), paused: true, orders: ["Keep every job under $15."], orderRevision: 5 }, notesRevision: 0,
    attention: [
      { kind: "uncertain", id: `bid_accept:${TASK}`, at: "2026-10-13T10:00:01Z", amount: 15 },
      { kind: "abandoned", id: "stuck", attempts: 6, event: { event_id: "stuck", event: "payment_signature_required" } },
      { kind: "dead-letter", id: "dead-letter:bad-1", at: "2026-10-13T08:00:00Z", reason: "no event name\x1b[2J", line: "{\"event_id\":\"bad-1\"}" },
    ],
    events: { "event:e2": { kind: "admitted", event: { event_id: "e2", event: "task.updated" }, attempt: 0 } },
    actions: { [`bid_accept:${TASK}`]: { status: "uncertain", at: "2026-10-13T10:00:01Z", amount: 15, day: "2026-10-13" } } as ConsoleView["actions"],
    spend: { "2026-10-13": 15 },
    notes: [], prompt: "You are a poster.",
    timeline: buildTimeline(transcript),
    host: {
      unlockFile: false, stream: "connected",
      wallet: { balance: { available_balance: "0x1312d00" } },
      tasks: { [TASK]: { task: { id: TASK, title: "Edit a page\x1b[2J", status: "open", budget_max: "15.00" } } },
    },
  };
}

it("draws a view: banner, state, alerts, badges, task cards, sidebar", () => {
  const drawn = screen(fixtureView(), 120, NOW);
  expect(drawn.banner).toEqual({ tone: "development", text: "DEVELOPMENT · local TaskFast server · no real money" });
  expect(drawn.state).toBe("paused · 1 waiting");
  expect(drawn.spend).toEqual({ today: "$15.00", limit: "$50.00", uncertain: "$15.00" });
  expect(drawn.narrow).toBe(false);

  expect(drawn.attention.map(({ kind, title, keys }) => ({ kind, title, keys }))).toEqual([
    { kind: "uncertain", title: `UNCERTAIN ${`bid_accept:${TASK}`}`, keys: "c mark checked" },
    { kind: "abandoned", title: "ABANDONED payment_signature_required · 6 attempts failed", keys: "R run again · r raw event" },
    { kind: "dead-letter", title: "DEAD-LETTERED no event name", keys: "c mark checked" },
  ]);
  expect(drawn.attention[1].raw).toBe(JSON.stringify({ event_id: "stuck", event: "payment_signature_required" }, null, 2));

  expect(drawn.turns.map((turn) => turn.tag)).toEqual(["POLL", "EVENT", "YOU"]);
  expect(drawn.turns[1].title).toBe(`bid.created · task ${TASK}`);
  expect(drawn.turns[1].link).toBe(`http://localhost:4000/tasks/${TASK}`);
  expect(drawn.turns[0].link).toBeUndefined();
  const [check, done] = drawn.turns[0].replies;
  expect(check.badge).toBe("4 tool calls · 1 failed");
  expect(check.calls.find((call) => call.name === "escrow_sign")).toMatchObject({ outcome: "failed", error: "insufficient balance" });
  expect(check.tasks).toEqual([{ id: TASK, via: "POST_TASK", title: "Edit a page", summary: "open · budget $15.00", link: `http://localhost:4000/tasks/${TASK}` }]);
  expect(done.text).toBe("Posted the job.");
  expect(done.badge).toBeUndefined();
  expect(drawn.turns[1].replies[0].badge).toBe("1 tool call · 1 uncertain");
  expect(drawn.turns[2].replies).toEqual([]);

  expect(drawn.sidebar.readiness).toEqual([
    { label: "Wallet balance", detail: "20.00 USDC", ok: true },
    { label: "Wallet unlock file", detail: "missing · create .taskfast/wallet-password (mode 0400) in the agent folder", ok: false },
    { label: "Event stream", detail: "connected", ok: true },
    { label: "Model", detail: "anthropic:claude-haiku-5-5", ok: true },
    { label: "Spending limits", detail: "$20.00 per job · $50.00 per day", ok: true },
  ]);
  expect(drawn.sidebar.tasks).toEqual({ POSTED: [{ id: TASK, title: "Edit a page", link: `http://localhost:4000/tasks/${TASK}` }], BIDDING: [], "WORKING ON": [] });
  expect(drawn.sidebar.orders).toEqual(["Keep every job under $15."]);
});

it("shows queued modes safely and steers only a deliberately selected request ID", () => {
  const view = fixtureView();
  view.queuedMessages = [
    { requestId: "old", text: "Wait\x1b[2J for the answer", mode: "followUp" },
    { requestId: "chosen", text: "Change direction", mode: "followUp" },
    { requestId: "direct", text: "Already steering", mode: "steer" },
  ];
  const drawn = screen(view, 90, NOW);
  expect(drawn.sidebar.queued).toEqual([
    { requestId: "old", text: "Wait for the answer", mode: "followUp", label: "Follow-up" },
    { requestId: "chosen", text: "Change direction", mode: "followUp", label: "Follow-up" },
    { requestId: "direct", text: "Already steering", mode: "steer", label: "Steer" },
  ]);
  expect(drawn.state).toBe("paused · 4 waiting");
  const k = keys(view);
  expect(k.run("s")).toEqual([]);
  k.run("tab", "tab", "j");
  expect(k.ui).toMatchObject({ panel: "queue", queuedRequestId: "chosen", sidebar: true });
  // The earlier row leaves, shifting indices. Selection still names the same message.
  view.queuedMessages.shift();
  expect(k.run("s")).toEqual([{ kind: "call", method: "POST", action: "steer/chosen" }]);
  view.queuedMessages.shift();
  expect(k.run("s")).toEqual([{ kind: "notice", text: "The agent already has this message." }]); // Never promote the row that took its index.
  k.run("j");
  expect(k.ui.queuedRequestId).toBe("direct");
  expect(k.run("s")).toEqual([]);
  k.run("i");
  expect(k.ui).toMatchObject({ panel: "timeline", sidebar: false });
});

it("navigates a queue loaded after focus without inventing a selection on refresh", () => {
  const view = fixtureView();
  const k = keys(view);
  k.run("tab", "tab");
  expect(k.ui).toMatchObject({ panel: "queue", sidebar: true });
  expect(k.ui.queuedRequestId).toBeUndefined();
  view.queuedMessages = [
    { requestId: "first", text: "First", mode: "followUp" },
    { requestId: "second", text: "Second", mode: "followUp" },
  ];
  expect(k.run("s")).toEqual([]);
  k.run("G");
  expect(k.ui.queuedRequestId).toBe("second");
  k.run("k");
  expect(k.ui.queuedRequestId).toBe("first");
  k.run("j", "g");
  expect(k.ui.queuedRequestId).toBe("first");
  view.queuedMessages = [];
  expect(k.run("s")).toEqual([{ kind: "notice", text: "The agent already has this message." }]);
  expect(k.ui.queuedRequestId).toBe("first");
});

it("sends follow-ups with Enter and steers with Ctrl+S only in the Timeline composer", () => {
  const view = fixtureView();
  const editing: Ui = { ...initialUi(), editing: "message", messageText: "  Recheck the deadline.  " };
  expect(press(editing, "enter", view, 1).effect).toEqual({ kind: "message", text: "Recheck the deadline.", mode: "followUp" });
  expect(press(editing, "ctrl+s", view, 1).effect).toEqual({ kind: "message", text: "Recheck the deadline.", mode: "steer" });
  expect(press({ ...editing, messageText: " " }, "ctrl+s", view, 1).effect).toBeUndefined();
  expect(press(initialUi(), "ctrl+s", view, 1).effect).toBeUndefined();
  expect(press(editing, "s", view, 1).effect).toBeUndefined();
  const settings = setField({ ...initialUi(), tab: "settings" }, view, "dailyUsd", "25");
  expect(press(settings, "ctrl+s", view, 1).ui.confirm).toEqual({ kind: "save", lines: ["Daily limit $50.00 → $25.00"] });
});

it("keeps the attempted message ID and mode on retry, never sends steer:false", () => {
  const first = messageAttempt(undefined, "  Same message ", "steer", "original");
  const retry = messageAttempt(first, "Same message", "followUp", "unused");
  expect(retry).toEqual({ requestId: "original", text: "Same message", mode: "steer" });
  expect(messageBody(retry)).toEqual({ requestId: "original", text: "Same message", steer: true });
  const followUp = messageAttempt(undefined, "Next run", "followUp", "next");
  expect(messageBody(messageAttempt(followUp, "Next run", "steer", "unused"))).toEqual({ requestId: "next", text: "Next run" });
  expect(messageAttempt(first, "Changed text", "followUp", "new")).toEqual({ requestId: "new", text: "Changed text", mode: "followUp" });
});

it("withdraws either queued mode by selected ID, never a replacement row", () => {
  const view = fixtureView();
  view.queuedMessages = [
    { requestId: "earlier", text: "Earlier", mode: "followUp" },
    { requestId: "chosen / id", text: "Chosen", mode: "followUp" },
    { requestId: "steer", text: "Steer", mode: "steer" },
  ];
  const k = keys(view);
  expect(k.run("w")).toEqual([]);
  k.run("tab", "tab", "j");
  view.queuedMessages.shift();
  expect(k.run("w")).toEqual([{ kind: "call", method: "DELETE", action: "messages/chosen%20%2F%20id" }]);
  view.queuedMessages.shift();
  expect(k.run("w")).toEqual([{ kind: "notice", text: "The agent already has this message." }]);
  expect(k.ui.queuedRequestId).toBe("chosen / id");
  k.run("j");
  expect(k.run("w")).toEqual([{ kind: "call", method: "DELETE", action: "messages/steer" }]);
  expect(press({ ...k.ui, tab: "settings" }, "w", view, 1).effect).toBeUndefined();
  expect(press({ ...k.ui, editing: "message", messageText: "draft" }, "w", view, 1).effect).toBeUndefined();
});

it("moves successful withdrawal focus to a visible neighbor or the timeline, without overriding navigation", () => {
  const before: ConsoleView["queuedMessages"] = [
    { requestId: "first", text: "First", mode: "followUp" },
    { requestId: "middle", text: "Middle", mode: "steer" },
    { requestId: "last", text: "Last", mode: "followUp" },
  ];
  const ui: Ui = { ...initialUi(), panel: "queue", sidebar: true, queuedRequestId: "middle" };
  const after = before.filter((row) => row.requestId !== "middle");
  expect(withdrawnSelection(ui, "middle", before, after)).toMatchObject({ panel: "queue", queuedRequestId: "last" });
  // Live updates may have removed both the selected row and its next neighbor before the ACK.
  expect(withdrawnSelection(ui, "middle", before, after.slice(0, 1))).toMatchObject({ panel: "queue", queuedRequestId: "first" });
  expect(withdrawnSelection({ ...ui, queuedRequestId: "last" }, "last", before, after.slice(0, 1))).toMatchObject({ queuedRequestId: "first" });
  expect(withdrawnSelection(ui, "middle", before, [])).toMatchObject({ panel: "timeline", queuedRequestId: undefined });
  const moved = { ...ui, queuedRequestId: "first" };
  expect(withdrawnSelection(moved, "middle", before, after)).toEqual(moved);
  const timeline: Ui = { ...ui, panel: "timeline" };
  expect(withdrawnSelection(timeline, "middle", before, after)).toEqual(timeline);
});

it("turns only promotion and withdrawal 404 and 409 races into the exact late-message notice", () => {
  for (const status of [404, 409]) {
    expect(actionError("steer/selected-id", status, "Queued message not found.")).toBe("The agent already has this message.");
    expect(actionError("messages/selected-id", status, "Cannot withdraw.")).toBe("The agent already has this message.");
  }
  expect(actionError("messages/selected-id", undefined, "Connection lost")).toBe("Connection lost");
  expect(actionError("messages/selected-id", 500, "Try again")).toBe("Try again");
  expect(actionError("orders/1", 404, "Order missing")).toBe("Order missing");
  expect(actionError("spec", 409, "limits changed; refresh")).toBe("Limits changed elsewhere. Esc drops this draft and shows the current limits.");
  expect(actionError("spec", 409, "agent lifecycle changed; refresh before trying again")).toBe("agent lifecycle changed; refresh before trying again");
  expect(actionError("spec", 400, "limits changed; refresh")).toBe("limits changed; refresh");
  expect(actionError("steer/selected-id", 500, "Try again")).toBe("Try again");
});

it("keys replies by the input's id and the reply's place in it, so they hold when the transcript window slides", () => {
  const view = fixtureView();
  const whole = screen(view, 120, NOW);
  const slid = screen({ ...view, timeline: view.timeline.slice(1) }, 120, NOW);
  expect(slid.turns[0].replies[0].key).toBe(whole.turns[1].replies[0].key);
  expect(whole.turns[1].replies[0].key).toBe(`${view.timeline[1].id}r0`);
  expect(whole.turns[0].replies[1].key).toBe(`${view.timeline[0].id}r1`);
});

it("opens each reply's tool calls alone when two replies in a turn reuse the same first call id", () => {
  const view = fixtureView();
  const reply = () => ({ text: "Done", calls: [{ id: "shared", name: "task_get", arguments: {}, outcome: "ok" as const }], tasks: [] });
  const twins = { ...view, timeline: [{ id: "one-input", kind: "poll" as const, at: 3, text: "Check", replies: [reply(), reply()] }] };
  const [first, second] = screen(twins, 120, NOW).turns[0].replies.map((drawn) => drawn.key);
  expect(first).not.toBe(second);
  const k = keys(twins);
  k.run("enter");
  expect(k.ui.open).toEqual([first]);
  k.run("j", "enter");
  expect(k.ui.open).toEqual([first, second]);
  k.run("enter");
  expect(k.ui.open).toEqual([first]);
});

it("keeps two turns that share a timestamp apart", () => {
  const view = fixtureView();
  const turn = (id: string, text: string) => ({ id, kind: "event" as const, at: 7, text: "", event: { event: "task.updated" }, replies: [{ text, calls: [], tasks: [] }] });
  const twins = { ...view, timeline: [turn("first-input", "Once"), turn("twin-input", "Again")] };
  const replyKeys = screen(twins, 120, NOW).turns.flatMap((drawn) => drawn.replies.map((reply) => reply.key));
  expect(new Set(replyKeys).size).toBe(2);
  const k = keys(twins);
  k.run("j", "r");
  expect(k.ui.raw).toEqual(["turn:twin-input"]);
});

it("shows the paused waiting count from queued messages and admitted events alone", () => {
  const view = { ...fixtureView(), queuedMessages: [{ requestId: "placed", text: "In the Pi inbox", mode: "followUp" as const }] };
  expect(view.operator.messages).toEqual([]);
  expect(screen(view, 120, NOW).state).toBe("paused · 2 waiting");
});

it("names every money tool when spending is frozen", () => {
  const drawn = screen({ ...fixtureView(), operator: { ...fixtureView().operator, frozen: true } }, 120, NOW);
  expect(drawn.frozen).toBe(true);
  expect(drawn.freeze?.bar).toContain("bond posting");
  expect(drawn.freeze?.confirm).toContain("bond posting");
  expect(drawn.freeze?.bar).toContain("submission-fee retries");
});

it("lists tasks the newer tools touched under the group the shared table gives them", () => {
  const view = fixtureView();
  view.timeline[0].replies[0].tasks.push({ id: "33333333-3333-4333-8333-333333333333", via: "bond_post" });
  const tasks = screen(view, 120, NOW).sidebar.tasks;
  expect(tasks["WORKING ON"].map((ref) => ref.id)).toEqual(["33333333-3333-4333-8333-333333333333"]);
});

it("strips escapes from the wallet error, task titles and task summaries after the projection builds them", () => {
  const view = fixtureView();
  view.host = { ...view.host!, wallet: { error: "no route\x1b]0;x\x07\x9b2J" }, tasks: { [TASK]: { task: { id: TASK, title: "Edit\x1b]0;x\x07 a page", status: "open\x9b31m", budget_max: "15.00" } } } };
  const drawn = screen(view, 120, NOW);
  expect(drawn.sidebar.readiness[0].detail).toBe("unavailable: no route");
  const task = drawn.turns[0].replies[0].tasks[0];
  expect(task.title).toBe("Edit a page");
  expect(task.summary).toBe("open · budget $15.00");
});

// Presses keys in order against one view; returns every effect they asked for.
function keys(view: ConsoleView, start: Ui = initialUi()) {
  let ui = start;
  return {
    get ui() { return ui; },
    run(...names: string[]): Effect[] {
      const effects: Effect[] = [];
      for (const name of names) {
        const next = press(ui, name, view, 2);
        ui = next.ui;
        if (next.effect) effects.push(next.effect);
      }
      return effects;
    },
  };
}

it("turns timeline keys into console actions, and asks y/n before freezing", () => {
  const view = fixtureView();
  const k = keys(view);
  expect(k.run("p")).toEqual([{ kind: "call", method: "POST", action: "paused", body: { value: false } }]);
  expect(k.run("f")).toEqual([]);
  expect(k.ui.confirm).toMatchObject({ kind: "freeze" });
  expect(k.run("n")).toEqual([]);
  expect(k.ui.confirm).toBeUndefined();
  expect(k.run("f", "y")).toEqual([{ kind: "call", method: "POST", action: "frozen", body: { value: true } }]);
  expect(keys({ ...view, operator: { ...view.operator, frozen: true } }).run("f")).toEqual([{ kind: "call", method: "POST", action: "frozen", body: { value: false } }]);

  // Alerts: c and R act on the selected one; tab moves to the alerts panel, where r shows the raw event.
  expect(k.run("c")).toEqual([{ kind: "call", method: "POST", action: "checked", body: { id: `bid_accept:${TASK}` } }]);
  expect(k.run("tab", "j", "R")).toEqual([{ kind: "call", method: "POST", action: "retry", body: { eventId: "stuck" } }]);
  k.run("r");
  expect(k.ui.raw).toContain("alert:stuck");
  expect(k.run("j", "c")).toEqual([{ kind: "call", method: "POST", action: "checked", body: { id: "dead-letter:bad-1" } }]);

  // Timeline: j/k move between replies, enter shows tool calls, o opens the task, r the raw event.
  k.run("tab", "tab");
  expect(k.ui.panel).toBe("timeline");
  k.run("enter");
  expect(k.ui.open).toEqual([screen(view, 0, NOW).turns[0].replies[0].key]);
  expect(k.run("o")).toEqual([{ kind: "open", url: `http://localhost:4000/tasks/${TASK}` }]);
  // An event the agent has not answered yet still opens its task.
  const unanswered = { ...view, env: "staging" as const, timeline: [{ id: "x", kind: "event" as const, at: 1, text: "", event: { event: "task.assigned", task_id: TASK }, replies: [] }] };
  expect(keys(unanswered).run("o")).toEqual([{ kind: "open", url: `https://staging.taskfast.app/tasks/${TASK}` }]);
  k.run("j", "j", "r");
  expect(k.ui.reply).toBe(2);
  expect(k.ui.raw).toContain(`turn:${view.timeline[1].id}`);
  k.run("G");
  expect(k.ui.reply).toBe(3);
  k.run("g");
  expect(k.ui.reply).toBe(0);

  expect(k.run(">")).toEqual([{ kind: "agent", index: 1 }]);
  expect(k.run(">")).toEqual([{ kind: "agent", index: 0 }]);
  expect(k.run("<")).toEqual([{ kind: "agent", index: 1 }]);
  k.run("?");
  expect(k.ui.help).toBe(true);
  k.run("?", "i", "a", "m");
  expect(k.ui).toMatchObject({ help: false, sidebar: true, alerts: true, editing: "message" });
  expect(k.run("q")).toEqual([]); // Printable input is not a global shortcut.
  expect(k.run("escape", "q")).toEqual([{ kind: "quit" }]);
});

it("edits the settings: orders, fields, and save only after y/n, with spending changes spelled out", () => {
  const view = fixtureView();
  const k = keys(view);
  k.run("2");
  expect(k.ui.tab).toBe("settings");
  k.run("a");
  expect(k.ui.editing).toBe("order");
  // gh#121: the server refuses a removal without the text the TUI showed at that index.
  expect(k.run("d")).toEqual([{ kind: "call", method: "DELETE", action: "orders/0", body: { expect: "Keep every job under $15.", revision: 5 } }]);
  // gh#123: enter on the orders panel edits the selected order on its own line.
  const editing = keys(view);
  editing.run("2", "enter");
  expect(editing.ui.editing).toBe("orderEdit");

  let ui = setField(k.ui, view, "perJobUsd", "30");
  ui = setField(ui, view, "temperament", "curt");
  expect(ui.draft).toMatchObject({ dials: { temperament: "curt" }, limits: { perJobUsd: 30, dailyUsd: 50 }, instructions: view.spec.instructions });
  const saving = keys(view, ui);
  expect(saving.run("ctrl+s")).toEqual([]);
  expect(saving.ui.confirm).toEqual({ kind: "save", lines: ["Per job limit $20.00 → $30.00"] });
  expect(saving.run("y")).toEqual([{ kind: "call", method: "PUT", action: "spec", body: { ...ui.draft, expectLimits: { perJobUsd: 20, dailyUsd: 50 } } }]);
  // The draft stays until the server accepts it, so a refused save loses nothing.
  expect(saving.ui.draft).toEqual(ui.draft);

  const typo = keys(view, setField(k.ui, view, "perJobUsd", "abc"));
  typo.run("ctrl+s");
  expect(typo.ui.confirm).toEqual({ kind: "save", lines: ["Per job limit $20.00 → invalid"] });

  // Escape on the timeline closes lines; only the settings escape discards its draft.
  const away = keys(view, { ...setField(k.ui, view, "temperament", "curt"), tab: "timeline" });
  away.run("escape");
  expect(away.ui.draft?.dials.temperament).toBe("curt");

  const discarding = keys(view, setField(k.ui, view, "dailyUsd", ""));
  expect(discarding.ui.draft?.limits).toEqual({ perJobUsd: 20 });
  discarding.run("escape");
  expect(discarding.ui.draft).toBeUndefined();
  expect(discarding.run("1", "q")).toEqual([{ kind: "quit" }]);
});

it("sends an empty expectLimits when the agent had no limits, and the limits the draft was opened against otherwise", () => {
  const view = fixtureView();
  delete view.spec.limits;
  const saving = keys(view, setField({ ...initialUi(), tab: "settings" }, view, "temperament", "curt"));
  saving.run("ctrl+s");
  expect(saving.run("y")).toEqual([{ kind: "call", method: "PUT", action: "spec", body: expect.objectContaining({ expectLimits: {} }) }]);
  const stale = fixtureView();
  const drafting = setField({ ...initialUi(), tab: "settings" }, stale, "temperament", "curt");
  stale.spec = { ...stale.spec, limits: { perJobUsd: 99 } };
  const confirming = keys(stale, drafting);
  confirming.run("ctrl+s");
  expect(confirming.run("y")).toEqual([{ kind: "call", method: "PUT", action: "spec", body: expect.objectContaining({ expectLimits: { perJobUsd: 20, dailyUsd: 50 } }) }]);
});

it("preserves a saved polling interval when the TUI edits and saves another field", () => {
  const view = fixtureView();
  view.spec.pollIntervalMinutes = 42;
  const ui = setField({ ...initialUi(), tab: "settings" }, view, "temperament", "curt");
  const saving = keys(view, ui);
  saving.run("ctrl+s");
  expect(saving.run("y")).toEqual([{ kind: "call", method: "PUT", action: "spec", body: { ...view.spec, dials: { ...view.spec.dials, temperament: "curt" }, expectLimits: view.spec.limits } }]);
  expect(ui.draft?.pollIntervalMinutes).toBe(42);
});

it("switches agents without a view and routes startup actions by state and generation", () => {
  const starting = { id: "slow", generation: 3, state: "starting", phase: "opening" } as const;
  const stopped = { id: "slow", generation: 3, state: "stopped", reason: "MCP failed\x1b[2J" } as const;
  expect(press(initialUi(), ">", undefined, 2, starting)).toMatchObject({ ui: { agent: 1 }, effect: { kind: "agent", index: 1 } });
  expect(press(initialUi(), "<", undefined, 2, stopped).effect).toEqual({ kind: "agent", index: 1 });
  expect(press(initialUi(), ">", undefined, 0).effect).toBeUndefined();
  expect(press(initialUi(), "x", undefined, 2, starting).effect).toEqual({ kind: "startup", intent: { id: "slow", generation: 3, action: "cancel" } });
  expect(press(initialUi(), "R", undefined, 2, stopped).effect).toEqual({ kind: "startup", intent: { id: "slow", generation: 3, action: "retry" } });
  for (const entry of [starting, { ...starting, phase: "waiting-for-close" } as const]) {
    expect(press(initialUi(), "R", undefined, 2, entry).effect).toBeUndefined();
  }
  const waiting = { ...starting, phase: "waiting-for-close" } as const;
  expect(press(initialUi(), "x", undefined, 2, waiting).effect).toEqual({ kind: "startup", intent: { id: "slow", generation: 3, action: "cancel" } });
  expect(press(initialUi(), "x", undefined, 2, waiting, true).effect).toBeUndefined();
  expect(startupScreen(waiting).action).toBe("x cancel startup");
  expect(startupAllowed({ id: "slow", generation: 3, action: "cancel" }, waiting)).toBe(true);
  expect(startupAllowed({ id: "slow", generation: 2, action: "cancel" }, waiting)).toBe(false);
  expect(press(initialUi(), "R", undefined, 2, stopped, true).effect).toBeUndefined();
  expect(press(initialUi(), "x", undefined, 2, starting, true).effect).toBeUndefined();
  expect(press(initialUi(), "x", fixtureView(), 2, { id: "slow", generation: 3, state: "ready" }).effect).toBeUndefined();
  const draft: Ui = { ...initialUi(), editing: "message", messageText: "Keep me" };
  expect(press(draft, "enter", undefined, 2, starting)).toEqual({ ui: draft, effect: { kind: "notice", text: "Not queued: the agent is not ready. Your draft is kept." } });
  expect(startupScreen(stopped)).toMatchObject({ title: "Agent stopped", detail: "MCP failed", action: "R retry startup" });
  expect(startupScreen({ ...starting, phase: "waiting-for-close" }).detail).toContain("previous attempt to close");
});

it("validates roster state, supports legacy fixtures, and refuses stale startup intents", () => {
  expect(roster({ env: "local", agents: [{ id: "old", role: "worker" }] }).agents).toEqual([{ id: "old", role: "worker", state: "ready", generation: 0 }]);
  expect(() => roster({ env: "prod", agents: [{ id: "bad", state: "mystery", generation: 1 }] })).toThrow();
  const entry = { id: "a", generation: 5, state: "stopped", reason: "Failed" } as const;
  expect(roster({ env: "staging", agents: [entry] }).agents[0]).toMatchObject(entry);
  expect(startupAllowed({ id: "a", generation: 5, action: "retry" }, entry)).toBe(true);
  expect(startupAllowed({ id: "a", generation: 4, action: "retry" }, entry)).toBe(false);
  expect(startupAllowed({ id: "b", generation: 5, action: "retry" }, entry)).toBe(false);
  expect(startupAllowed({ id: "a", generation: 5, action: "cancel" }, entry)).toBe(false);
  expect(sameAgent(entry, { id: "a", generation: 6 })).toBe(false);
});

it("offers retry and quit when the console can't be reached", () => {
  expect(press(initialUi(), "r", undefined, 0).effect).toEqual({ kind: "retry" });
  expect(press(initialUi(), "q", undefined, 0).effect).toEqual({ kind: "quit" });
  expect(press(initialUi(), "p", undefined, 0).effect).toBeUndefined();
});

it("strips escapes from tool names and host facts too", () => {
  const view = fixtureView();
  view.timeline[0].replies[0].calls[0].name = "task_list\x1b]0;pwned\x07";
  view.host = { ...view.host!, stream: "connected\x1b[2J" as never };
  view.spec = { ...view.spec, model: "anthropic:x\x1b]8;;https://evil.example\x1b\\" };
  const drawn = screen(view, 120, NOW);
  expect(drawn.turns[0].replies[0].calls[0].name).toBe("task_list");
  expect(drawn.sidebar.readiness.find((check) => check.label === "Event stream")?.detail).toBe("connected");
  expect(drawn.sidebar.readiness.find((check) => check.label === "Model")?.detail).toBe("anthropic:x");
});

it("links tasks on each environment's web host, flags production, and stacks below 100 columns", () => {
  const production = screen(fixtureView("prod"), 99, NOW);
  expect(production.banner.tone).toBe("production");
  expect(production.narrow).toBe(true);
  expect(production.turns[0].replies[0].tasks[0].link).toBe(`https://taskfast.app/tasks/${TASK}`);
  expect(production.turns[1].link).toBe(`https://taskfast.app/tasks/${TASK}`);
  expect(production.sidebar.tasks.POSTED[0].link).toBe(`https://taskfast.app/tasks/${TASK}`);
  const staging = screen(fixtureView("staging"), 100, NOW);
  expect(staging).toMatchObject({ banner: { tone: "staging" }, narrow: false });
  expect(staging.turns[0].replies[0].tasks[0].link).toBe(`https://staging.taskfast.app/tasks/${TASK}`);
});

it.each(["\ud800", "\udfff", "not-a-uuid", "", 42, null, undefined])("keeps an admitted event with invalid task ID %j readable without a link", (taskId) => {
  const event = { event_id: "e1", event: "task.assigned", task_id: taskId };
  expect(eventProblem(event)).toBeNull();
  const timeline = buildTimeline([{ role: "user", content: `Marketplace event:\n${JSON.stringify(event)}`, timestamp: 1 }]);
  for (const env of ["local", "staging", "prod"] as const) {
    const view = { ...fixtureView(env), timeline };
    const turn = screen(view, 100, NOW).turns[0];
    expect(turn.link).toBeUndefined();
    expect(turn.title).toContain("task.assigned");
    expect(turn.raw).toBe(JSON.stringify(event, null, 2));
    expect(press(initialUi(), "o", view, 1).effect).toBeUndefined();
  }
});

it("strips escape and control sequences from marketplace and model text", () => {
  const hostile = [
    "Done\x1b[2J\x1b[H",                                  // clear screen, cursor home
    "\x1b]0;pwned title\x07",                            // window title (BEL)
    "\x1b]8;;https://evil.example\x1b\\click\x1b]8;;\x1b\\", // OSC 8 hyperlink (ST)
    "\x9b31mred\x9bm",                                   // 8-bit CSI
    "bell\x07 back\x08 nul\x00 del\x7f",
    "\x1bPq#0;2;0;0;0\x1b\\",                            // DCS
    "\x1b7saved\x1b8",                                   // save/restore cursor
  ].join("");
  expect(clean(hostile)).toBe("Doneclickredbell back nul delsaved");
  expect(clean("line one\nline two\ttabbed · café ✓")).toBe("line one\nline two\ttabbed · café ✓");
});

it("takes the console link from the argument or TASKFAST_CONSOLE_URL, and never repeats the token", () => {
  expect(parseLink(`http://127.0.0.1:7070/#token=${token}`, undefined)).toEqual({ origin: "http://127.0.0.1:7070", token });
  expect(parseLink(undefined, `http://localhost:7071/#token=${token}`)).toEqual({ origin: "http://localhost:7071", token });
  expect(parseLink(`http://127.0.0.1:7070/#token=${token}`, "http://127.0.0.1:1/#token=x")).toMatchObject({ origin: "http://127.0.0.1:7070" });
  const refusals = [
    [undefined, undefined],
    ["not a link", undefined],
    [`http://127.0.0.1:7070/`, undefined],
    [`http://127.0.0.1:7070/?token=${token}`, undefined],
    [`http://evil.example:7070/#token=${token}`, undefined],
    [`https://127.0.0.1:7070/#token=${token}`, undefined],
    [`http://127.0.0.1:7070/#token=${token.slice(1)}`, undefined],
  ] as const;
  for (const [arg, env] of refusals) {
    let message = "";
    try { parseLink(arg, env); } catch (error) { message = (error as Error).message; }
    expect(message).toMatch(/pnpm tui/);
    expect(message).not.toContain(token.slice(0, 16));
  }
});

it("says no order is selected when d or enter is pressed on an empty orders list", () => {
  const view = fixtureView();
  view.operator.orders = [];
  const k = keys(view, { ...initialUi(), tab: "settings", panel: "orders" });
  expect(k.run("d")).toEqual([{ kind: "notice", text: "Select an order first." }]);
  expect(k.run("enter")).toEqual([{ kind: "notice", text: "Select an order first." }]);
});

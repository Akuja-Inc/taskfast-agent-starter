import { readFileSync } from "node:fs";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import type { ConsoleView } from "../src/console.js";
import { eventProblem } from "../src/core/event.js";
import { initialOperator, MESSAGE_PREFIX } from "../src/core/operator.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { buildTimeline } from "../src/core/timeline.js";
import type { ListRow } from "../src/core/conversations.js";
import { answerPick, initialUi, press, setField, specError, type Context, type Effect, type Ui } from "../src/tui/keys.js";
import { parseLink } from "../src/tui/link.js";
import { consoleSession } from "../src/console-session.js";
import { clean, filterLine, heading, listing, screen, startupScreen, visibleIds, type ListItem, type Pages } from "../src/tui/screen.js";
import { example } from "./example.js";
import { payoutGroupingCases, payoutGroupingLayouts, payoutPostedFixture, payoutTask } from "./payout-posted-fixture.js";

const { parseRoster: roster, sameAgent, startupAllowed } = consoleSession({ request: async () => null, id: () => "x" });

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
    selected: { id: 1, kind: "operator", title: "Earlier conversation", state: "idle", createdAt: "2026-10-13T00:00:00Z", activityAt: "2026-10-13T00:00:00Z", archivable: false },
    conversations: { revision: 1, default: 1, counts: { needs: 0, active: 1, doneToday: 0, running: 0, waiting: 0 }, byState: { chats: 1 }, needs: [], slots: { limit: 3, running: [] }, line: { total: 0, rows: [] } },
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

it.each(["task_get", "task_claim"] as const)("docs/payout-approval-posted: the terminal shows one repair card and one Posted entry after %s", (first) => {
  const drawn = screen({ ...fixtureView(), timeline: payoutPostedFixture(first) }, 120, NOW);
  const via = first === "task_claim" ? "TASK_CLAIM" : "TASK_GET";
  expect(drawn.turns[0].replies[0].tasks).toEqual([expect.objectContaining({ id: payoutTask, via })]);
  expect(drawn.sidebar.tasks.POSTED).toEqual([expect.objectContaining({ id: payoutTask })]);
  expect(drawn.sidebar.tasks["WORKING ON"]).toEqual([]);
});

it.each(payoutGroupingCases)("docs/payout-approval-posted: terminal groups for $name in either reply layout and order", (row) => {
  for (const { label, timeline, groups } of payoutGroupingLayouts(row)) {
    const drawn = screen({ ...fixtureView(), timeline }, 120, NOW);
    expect(Object.fromEntries(Object.entries(drawn.sidebar.tasks).map(([group, tasks]) => [group, tasks.map(({ id }) => id)])), label).toEqual(
      Object.fromEntries(Object.entries(groups).map(([group, count]) => [group, Array.from({ length: count }, () => payoutTask)])),
    );
    expect(Object.values(drawn.sidebar.tasks).flat(), label).toHaveLength(Object.values(groups).reduce((sum, n) => sum + n, 0));
    expect(drawn.turns[0].replies.map(({ tasks }) => tasks.map(({ id }) => id)), label).toEqual(
      timeline[0].replies.map((reply) => reply.calls.some((call) => call.outcome !== "pending") ? [payoutTask] : []),
    );
  }
});

it("AGENTS.md payout approval is not payment: the terminal alert keeps zero-spend and money wording distinct", () => {
  const task = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
  const base = fixtureView();
  const at = "2026-10-13T00:00:00Z";
  base.attention = [
    { kind: "uncertain", id: `payout-approval:${task}:42`, amount: 0, at },
    { kind: "uncertain", id: `escrow:${task}`, amount: 15, at },
  ];
  expect(screen(base, 120, NOW).attention.map((item) => item.detail)).toEqual([
    `Payout approval is unconfirmed. This action did not spend money. Do not repeat it. Call task_get with task_id ${task} and check task.settlement.payment_status for disbursed.`,
    "$15.00 is counted as spent and will not be retried without proof that no deposit was sent. Check the task on TaskFast, then mark it checked.",
  ]);
});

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

it("rewords only a spec save refused because the limits changed elsewhere", () => {
  expect(specError(409, "limits changed; refresh")).toBe("Limits changed elsewhere. Esc drops this draft and shows the current limits.");
  expect(specError(409, "agent lifecycle changed; refresh before trying again")).toBe("agent lifecycle changed; refresh before trying again");
  expect(specError(400, "limits changed; refresh")).toBe("limits changed; refresh");
  expect(specError(undefined, "Connection lost")).toBe("Connection lost");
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
  view.timeline.push(...buildTimeline([
    { role: "user", content: "Post a bond.", timestamp: 3 },
    fauxAssistantMessage([fauxToolCall("bond_post", { task_id: "33333333-3333-4333-8333-333333333333" }, { id: "bond" })], { stopReason: "toolUse" }),
    result("bond", "bond_post", {}),
  ]));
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

it("refuses an environment that is not one of the three literals, including an array or a boxed string", () => {
  for (const env of [["prod"], ["local"], new String("local"), 1, null, "production"]) expect(() => roster({ env, agents: [] }), String(env)).toThrow("Invalid agent roster.");
  expect(roster({ env: "staging", agents: [] }).env).toBe("staging");
});

it("validates roster state, refuses incomplete entries, and refuses stale startup intents", () => {
  expect(() => roster({ env: "local", agents: [{ id: "old", role: "worker" }] })).toThrow("Invalid agent generation.");
  expect(() => roster({ env: "local", agents: [{ id: "old", generation: 1 }] })).toThrow("Invalid agent state.");
  expect(() => roster({ env: "local", agents: [{ id: "old", state: "ready", generation: -1 }] })).toThrow("Invalid agent generation.");
  expect(() => roster({ env: "local", agents: [{ id: "old", state: "ready", generation: 1.5 }] })).toThrow("Invalid agent generation.");
  expect(() => roster({ env: "local", agents: [{ id: "old", state: "starting", generation: 1 }] })).toThrow("Invalid agent state.");
  expect(roster({ env: "local", agents: [{ id: "old", role: "worker", state: "ready", generation: 0 }] }).agents).toEqual([{ id: "old", role: "worker", state: "ready", generation: 0 }]);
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
    expect(message).toMatch(/bun run tui/);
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

it("d, Enter and e after the selected order's revision moved say Select an order first and send nothing", () => {
  const view = fixtureView();
  const k = keys(view);
  k.run("2", "j");
  const moved = { ...view, operator: { ...view.operator, orderRevision: view.operator.orderRevision + 1 } };
  const later = keys(moved, k.ui);
  for (const key of ["d", "enter", "e"]) expect(later.run(key)).toEqual([{ kind: "notice", text: "Select an order first." }]);
  expect(keys(moved, later.ui).run("j", "e")).toEqual([{ kind: "carry", index: 0, expect: "Keep every job under $15.", revision: moved.operator.orderRevision }]);
});

// Slice 8: the conversation list, `c` selection and the pill (plan 7.12, "TUI", and the approved mockups a-list.txt, b-new-chat.txt, c-job.txt).
const at = (hours: number) => new Date(NOW.getTime() - hours * 3600_000).toISOString();
const row = (id: number, over: Partial<ListRow> = {}): ListRow => ({ id, kind: "job", title: `Job ${id}`, state: "idle", createdAt: at(30), activityAt: at(0.5), taskId: `${String(id).padStart(8, "0")}-1111-4111-8111-111111111111`, jobState: "assigned", ...over });
const needs = (id: number, kind: "question" | "refused" | "uncertain", text: string) => row(id, { title: `Needs ${id}`, state: "needs-you", jobState: undefined, activityAt: at(0.1), needs: { kind, text, at: at(0.1) } });
const COUNTS = { needs: 3, active: 243, doneToday: 58, running: 3, waiting: 1 };
// The mockup's list: three rows under Needs you, a running chat, a running job, a waiting job and one more, Done folded.
function listView(over: { selected?: number; line?: number } = {}): ConsoleView {
  const view = fixtureView();
  const asked = { ...needs(3, "question", "names only or ask poster"), needs: { kind: "question" as const, text: "names only or ask poster", options: ["Names only", "Ask the poster"], at: at(0.1) } }, stopped = needs(4, "refused", "daily limit $50"), unsure = needs(5, "uncertain", "counted, never retried");
  const chat = row(6, { kind: "operator", title: "Copyediting bids today?", state: "running", jobState: undefined, taskId: undefined });
  const running = row(7, { title: "Proofread 40-page grant report", state: "running", jobState: "in review" });
  const waiting = row(8, { title: "Transcribe interview", state: "waiting", place: 1, jobState: "bid placed" });
  view.conversations = {
    revision: 9, default: 3, counts: COUNTS, byState: { "bid placed": 168, assigned: 21, "in review": 2, chats: 1 },
    needs: [asked, stopped, unsure], slots: { limit: 3, running: [chat, running] }, line: { total: over.line ?? 1, rows: [waiting] },
  };
  view.selected = { ...running, archivable: false };
  if (over.selected !== undefined) view.selected = { ...(over.selected === 6 ? chat : row(over.selected)), archivable: false };
  return view;
}
const PAGES: Pages = {
  active: { rows: [row(6, { kind: "operator", title: "Copyediting bids today?", state: "running", jobState: undefined, taskId: undefined }), row(7, { title: "Proofread 40-page grant report", state: "running", jobState: "in review" }), row(8, { title: "Transcribe interview", state: "waiting", place: 1, jobState: "bid placed" }), row(9, { title: "Caption 30 product photos", jobState: "bid placed", activityAt: at(0.2) })], next: "c1", counts: { needs: 3, active: 243, doneToday: 58, doneEarlier: 2914 }, byState: {} },
  done: { rows: [row(20, { title: "Edit 12 product photos", state: "done", activityAt: at(2), done: { at: at(2), reason: "paid" } }), row(21, { title: "Old job", state: "done", activityAt: at(50), done: { at: at(50), reason: "paid" } })], counts: { needs: 3, active: 243, doneToday: 58, doneEarlier: 2914 }, byState: {} },
};
const draw = (view: ConsoleView, over: Partial<Parameters<typeof listing>[1]> = {}): ListItem[] => listing(view, { pages: PAGES, q: "", state: "", folds: { today: false, earlier: false }, focused: false, now: NOW, ...over });
const text = (items: ListItem[]) => items.map((item) => item.kind === "row" ? `${item.lead}${item.title}${item.gap}${item.right}\n${item.sub}` : item.text);

it("plan 7.12 TUI: the list shows Needs you, Active and folded Done as a-list.txt does", () => {
  const lines = text(draw(listView(), { open: 7 }));
  expect(lines.filter((line) => line && !line.includes("\n"))).toEqual(["NEEDS YOU · 3", "ACTIVE · 243 · 3 running · 1 waiting", "… 239 more · newest activity first · enter", "▸ DONE TODAY · 58", "▸ DONE EARLIER · 2,914 · search to find"]);
  // A needs row leads with !, names what waits and shows its age; the open row leads with ›; running rows say so; a waiting row says its place.
  // Each line is the column's 38 characters wide: the title on the left, its place or age on the right.
  const fill = (left: string, right: string) => `${left}${" ".repeat(38 - left.length - right.length)}${right}`;
  expect(lines).toContain(`${fill("  ! Needs 3", "6m")}\n  ASKED YOU · names only or ask poster`);
  expect(lines).toContain(`${fill("  ! Needs 4", "6m")}\n  RULE STOPPED IT · daily limit $50`);
  expect(lines).toContain(`${fill("  ! Needs 5", "6m")}\n  UNCERTAIN · counted, never retried`);
  expect(lines).toContain(`${fill("› Proofread 40-page grant report", "● run")}\n  JOB · IN REVIEW · task 00000007…`);
  expect(lines).toContain(`${fill("  Copyediting bids today?", "● run")}\n  CHAT`);
  expect(lines).toContain(`${fill("  Transcribe interview", "wait #1")}\n  JOB · BID PLACED · task 00000008…`);
  // Break one precondition at a time.
  expect(text(draw(listView(), { q: "crm" }))).toContain("NEEDS YOU · matching");
  expect(text(draw(listView(), { pages: { ...PAGES, active: undefined } }))).toContain("Loading…");
  const open = text(draw(listView(), { folds: { today: true, earlier: false } }));
  expect(open).toContain("▾ DONE TODAY · 58");
  expect(open.some((line) => line.startsWith("  Edit 12 product photos"))).toBe(true);
  expect(open.some((line) => line.startsWith("  Old job"))).toBe(false);
});

it("plan 7.12 TUI: the model slots and waiting line show only while the line is as long as the slots", () => {
  const bands = (items: ListItem[]) => items.filter((item) => item.kind === "band").map((item) => item.text);
  expect(bands(draw(listView({ line: 4 })))).toEqual(["NEEDS YOU · 3", "MODEL SLOTS · 2 of 3 running", "WAITING LINE · 4", "ACTIVE · 243 · 3 running · 1 waiting"]);
  expect(bands(draw(listView({ line: 1 })))).toEqual(["NEEDS YOU · 3", "ACTIVE · 243 · 3 running · 1 waiting"]);
  expect(bands(draw(listView({ line: 4 }), { q: "x" }))).toEqual(["NEEDS YOU · matching", "ACTIVE · matching"]);
});

it("plan 7.12 TUI: [ and ] step through the rows on screen only, once each, and stop at the ends", () => {
  const ctx: Context = { pages: PAGES, now: NOW };
  const step = (ui: Ui, key: string, view = listView()) => press(ui, key, view, 1, undefined, false, ctx);
  const from = (id: number): Ui => ({ ...initialUi(), conversation: id });
  // Passing example: from the middle, each key moves one row and asks for that conversation.
  expect(step(from(4), "]")).toMatchObject({ effect: { kind: "conversation", id: 5 }, ui: { conversation: 5 } });
  expect(step(from(4), "[")).toMatchObject({ effect: { kind: "conversation", id: 3 } });
  // Row 7 is listed twice (Active, and the slots band when the line is long): it is one stop, not two.
  expect(visibleIds(draw(listView({ line: 4 })))).toEqual([3, 4, 5, 6, 7, 8, 9]);
  // Break one at a time: the first row has no previous, the last no next, and a folded Done section is not stepped into.
  expect(step(from(3), "[").effect).toBeUndefined();
  expect(step(from(9), "]").effect).toBeUndefined();
  expect(step(from(9), "]").ui.conversation).toBe(9);
  // Open the fold and the next row after Active is the first Done row.
  expect(step({ ...from(9), folds: { today: true, earlier: false } }, "]")).toMatchObject({ effect: { kind: "conversation", id: 20 } });
  // A conversation the list does not show (a filtered-out one): ] goes to the first row, [ to the last.
  expect(step(from(99), "]").effect).toEqual({ kind: "conversation", id: 3 });
  expect(step(from(99), "[").effect).toEqual({ kind: "conversation", id: 9 });
  // The keys do nothing in Settings, and a line being typed gets them as text.
  expect(step({ ...from(4), tab: "settings" }, "]").effect).toBeUndefined();
  expect(step({ ...from(4), editing: "message", messageText: "x" }, "]").effect).toBeUndefined();
});

it("plan 7.12 TUI: Enter on a Needs you row opens that conversation, and on a fold or the more line does something else", () => {
  const ctx: Context = { pages: PAGES, now: NOW };
  const run = (ui: Ui, ...names: string[]) => { let at = ui; const effects: (Effect | undefined)[] = []; for (const name of names) { const next = press(at, name, listView(), 1, undefined, false, ctx); at = next.ui; effects.push(next.effect); } return { ui: at, effects }; };
  // l focuses the list on the open conversation; k and j move; Enter opens the row under the cursor and returns to the timeline.
  const focused = run({ ...initialUi(), conversation: 7 }, "l");
  expect(focused.ui).toMatchObject({ panel: "list", cursor: "active:7" });
  const onNeeds = run({ ...initialUi(), conversation: 7 }, "l", "g", "enter");
  expect(onNeeds.effects.at(-1)).toEqual({ kind: "conversation", id: 3 });
  expect(onNeeds.ui).toMatchObject({ conversation: 3, panel: "timeline", cursor: "needs:3" });
  // Break one precondition: the list is not focused, so Enter shows tool calls and opens nothing.
  expect(run({ ...initialUi(), conversation: 7 }, "enter").effects).toEqual([undefined]);
  // The fold line toggles its section and loads Done; the more line asks for the next page.
  const fold = run({ ...initialUi(), conversation: 7 }, "l", "G", "k", "enter");
  expect(fold.ui.cursor).toBe("fold:today");
  expect(fold.effects.at(-1)).toEqual({ kind: "list", reset: false });
  expect(fold.ui.folds.today).toBe(true);
  expect(run({ ...initialUi(), conversation: 7 }, "l", "G", "k", "k", "enter").effects.at(-1)).toEqual({ kind: "more", section: "active" });
});

it("plan 7.12 TUI: the box title carries a pill that follows the job state", () => {
  const job = (over: Partial<ListRow>) => ({ ...row(7, { title: "Clean 2,000-row CRM export", ...over }), archivable: false });
  expect(heading(job({ jobState: "working", state: "running" }), 100, NOW).title).toBe("Clean 2,000-row CRM export [WORKING] · ● running");
  // Break one precondition at a time: the state, then no state with a refusal, then done, then a chat with neither.
  expect(heading(job({ jobState: "paid", state: "done", done: { at: at(1) } }), 100, NOW).title).toBe("Clean 2,000-row CRM export [PAID] · job finished");
  expect(heading(job({ jobState: "working", state: "waiting", place: 2 }), 100, NOW).title).toBe("Clean 2,000-row CRM export [WORKING] · waiting #2");
  expect(heading(job({ jobState: undefined, state: "needs-you", needs: { kind: "refused", text: "limit", at: at(0) } }), 100, NOW).title).toBe("Clean 2,000-row CRM export [RULE STOPPED IT] · needs you");
  expect(heading(job({ kind: "operator", jobState: undefined, taskId: undefined, state: "running" }), 100, NOW).title).toBe("Clean 2,000-row CRM export · ● running");
  expect(heading(undefined, 100, NOW).title).toBe("Loading conversation…");
  // A long title is cut so the pill still shows.
  expect(heading(job({ title: "x".repeat(200), jobState: "working", state: "running" }), 60, NOW).title).toMatch(/…\s?\[WORKING\] · ● running$/);
  // The facts line says what it is, which task, and when its state was last seen.
  expect(heading(job({ jobState: "working", side: "work", jobStateAt: at(0.05) }), 100, NOW).facts[0]).toBe("JOB · you work · task 00000007… · last seen 3m ago");
});

it("plan 7.12 TUI: n, /, t and i act on the list; the filter line starts with the chosen state", () => {
  const view = listView();
  const ctx: Context = { pages: PAGES, now: NOW };
  const press1 = (ui: Ui, key: string, over: Context = ctx) => press(ui, key, view, 1, undefined, false, over);
  // n opens the new-conversation line; Enter with text asks to create it, with none asks nothing, Escape closes and keeps the text.
  const typing = press1(initialUi(), "n").ui;
  expect(typing.editing).toBe("new");
  expect(press1({ ...typing, newText: "Why so many bids?" }, "enter").effect).toEqual({ kind: "create", text: "Why so many bids?" });
  expect(press1({ ...typing, newText: "  " }, "enter").effect).toBeUndefined();
  expect(press1({ ...typing, newText: "keep" }, "escape").ui).toMatchObject({ editing: undefined, newText: "keep" });
  // / opens search; Enter keeps the text and asks nothing more, Escape clears it and asks for the list again only if there was text.
  const searching = press1(initialUi(), "/").ui;
  expect(searching.editing).toBe("search");
  expect(press1({ ...searching, q: "CRM" }, "enter")).toEqual({ ui: { ...searching, q: "CRM", editing: undefined } });
  expect(press1({ ...searching, q: "CRM" }, "escape")).toMatchObject({ ui: { q: "", editing: undefined }, effect: { kind: "list", reset: true } });
  expect(press1(searching, "escape").effect).toBeUndefined();
  // t steps All, then each state in life order, then All again.
  const states: string[] = [];
  let ui = initialUi();
  for (let n = 0; n < 5; n++) { const next = press1(ui, "t"); ui = next.ui; states.push(ui.state); expect(next.effect).toEqual({ kind: "list", reset: true }); }
  expect(states).toEqual(["bid placed", "assigned", "in review", "chats", ""]);
  expect(filterLine(view, "")).toBe("t All 246 · Bid placed 168 · Assigned…");
  expect(filterLine(view, "assigned")).toBe("t ▸Assigned 21 · All 246 · Bid placed…");
  // Narrow, i steps through the list, the agent panel and neither; wide it toggles the agent panel and the list stays.
  const narrow: Context = { ...ctx, narrow: true };
  const first = press1(initialUi(), "i", narrow).ui;
  expect(first).toMatchObject({ listOpen: true, sidebar: false, panel: "list" });
  const second = press1(first, "i", narrow).ui;
  expect(second).toMatchObject({ listOpen: false, sidebar: true, panel: "timeline" });
  expect(press1(second, "i", narrow).ui).toMatchObject({ listOpen: false, sidebar: false });
  expect(press1(initialUi(), "i").ui).toMatchObject({ sidebar: true, listOpen: false });
});

it("plan 7.12 TUI: c on a Needs you row marks it checked at the list revision; a question and a plain row refuse", () => {
  const view = listView();
  const ctx: Context = { pages: PAGES, now: NOW };
  const at3 = (key: string) => ({ ...initialUi(), panel: "list" as const, cursor: key });
  expect(press(at3("needs:4"), "c", view, 1, undefined, false, ctx).effect).toEqual({ kind: "call", method: "POST", action: "conversations/4", body: { action: "checked", revision: 9 } });
  expect(press(at3("needs:3"), "c", view, 1, undefined, false, ctx).effect).toMatchObject({ kind: "notice", text: "This conversation asked you a question. A answers it." });
  expect(press(at3("active:7"), "c", view, 1, undefined, false, ctx).effect).toEqual({ kind: "notice", text: "Select a row under Needs you first." });
  // Off the list, c is still the alert's.
  expect(press({ ...initialUi(), panel: "attention" }, "c", view, 1, undefined, false, ctx).effect).toMatchObject({ kind: "call", action: "checked" });
});

it("plan decision 10: A answers a question with a stable body and 1 to 4 pick an offered answer", () => {
  const view = listView(), ctx: Context = { pages: PAGES, now: NOW };
  const go = (ui: Ui, ...names: string[]) => { let at = ui; const effects: (Effect | undefined)[] = []; for (const name of names) { const next = press(at, name, view, 1, undefined, false, ctx); at = next.ui; effects.push(next.effect); } return { ui: at, effects }; };
  const onList = (cursor: string): Ui => ({ ...initialUi(), conversation: 7, panel: "list", cursor });
  // Passing example: the cursor is on the question row; 2 picks the second offered answer; Enter sends it at the list revision.
  const picked = go(onList("needs:3"), "A", "2");
  expect(picked.ui).toMatchObject({ editing: "answer", answer: { id: 3, options: ["Names only", "Ask the poster"], text: "Ask the poster" } });
  expect(go(picked.ui, "enter").effects.at(-1)).toEqual({ kind: "answer", id: 3, text: "Ask the poster", revision: 9 });
  // Break one precondition at a time: a row that is not a question, a digit with no such option, a digit once text is typed, empty text, and Escape.
  expect(go(onList("needs:4"), "A").effects).toEqual([{ kind: "notice", text: "No question to answer here." }]);
  expect(go(onList("active:7"), "A").effects).toEqual([{ kind: "notice", text: "No question to answer here." }]);
  expect(go(onList("needs:3"), "A", "3").ui.answer?.text).toBe("");
  // An offered answer is model text: a picked one never carries a terminal escape into the line.
  const hostile = { ...view, conversations: { ...view.conversations, needs: [{ ...needs(3, "question", "q"), needs: { kind: "question" as const, text: "q", options: ["Yes\x1b]0;pwned\x07"], at: at(0) } }] } };
  expect(press(press(onList("needs:3"), "A", hostile, 1, undefined, false, ctx).ui, "1", hostile, 1, undefined, false, ctx).ui.answer?.text).toBe("Yes");
  expect(go({ ...onList("needs:3"), editing: "answer", answer: { id: 3, options: ["a"], text: "x" } }, "1").ui.answer?.text).toBe("x");
  expect(go(go(onList("needs:3"), "A").ui, "enter").effects.at(-1)).toBeUndefined();
  expect(go(picked.ui, "escape").ui).toMatchObject({ editing: undefined, answer: { text: "Ask the poster" } });
  // From the conversation on screen: only an open question, not a done one.
  const asked = { ...listView(), selected: { ...row(3, { state: "needs-you", jobState: undefined, needs: { kind: "question", text: "q", options: ["Yes"], at: at(0) } }), archivable: false } } as ConsoleView;
  expect(press({ ...initialUi(), conversation: 3 }, "A", asked, 1, undefined, false, ctx).ui.answer).toEqual({ id: 3, options: ["Yes"], text: "" });
  const done = { ...asked, selected: { ...asked.selected!, state: "done" as const } } as ConsoleView;
  expect(press({ ...initialUi(), conversation: 3 }, "A", done, 1, undefined, false, ctx).effect).toEqual({ kind: "notice", text: "No question to answer here." });
});

it("plan decision 10: X archives the open chat after a y/n, at the list revision, and refuses the rest", () => {
  const ctx: Context = { pages: PAGES, now: NOW };
  const chat = (over: object = {}): ConsoleView => ({ ...listView(), selected: { ...row(6, { kind: "operator", title: "Copyediting bids today?", jobState: undefined, taskId: undefined }), archivable: true, ...over } } as ConsoleView);
  const asked = press({ ...initialUi(), conversation: 6 }, "X", chat(), 1, undefined, false, ctx);
  expect(asked.ui.confirm).toEqual({ kind: "archive", id: 6, title: "Copyediting bids today?" });
  expect(asked.effect).toBeUndefined();
  expect(press(asked.ui, "y", chat(), 1, undefined, false, ctx)).toMatchObject({ effect: { kind: "call", method: "POST", action: "conversations/6", body: { action: "archive", revision: 9 } }, ui: { confirm: undefined } });
  const declined = press(asked.ui, "n", chat(), 1, undefined, false, ctx);
  expect(declined.effect).toBeUndefined();
  expect(declined.ui.confirm).toBeUndefined();
  // Break one precondition at a time: not archivable, and a list cursor on another row.
  expect(press({ ...initialUi(), conversation: 6 }, "X", chat({ archivable: false }), 1, undefined, false, ctx).effect).toEqual({ kind: "notice", text: "This conversation cannot be archived." });
  expect(press({ ...initialUi(), conversation: 6, panel: "list", cursor: "active:7" }, "X", chat(), 1, undefined, false, ctx).effect).toEqual({ kind: "notice", text: "Open the conversation first, then press X." });
});

it("plan 7.12 TUI: a long question wraps as a note and narrow rows use the whole width", () => {
  const long = "The menu has 3 dishes with no clear translation, so should I use names only or ask the poster what they want?";
  const selected = { ...needs(3, "question", long), archivable: false };
  const head = heading(selected, 60, NOW);
  expect(head.note).toBe(`ASKED YOU · ${long}`);
  expect(head.facts.join("\n")).not.toContain("ASKED YOU");
  const longRow = listView();
  longRow.conversations.needs = [needs(4, "refused", "the daily limit of $50 is reached: $30 already spent today")];
  const sub = (width?: number) => (draw(longRow, { width }).find((item) => item.kind === "row" && item.id === 4) as { sub: string }).sub;
  expect(sub().length).toBeLessThanOrEqual(38);
  expect(sub(90).length).toBeGreaterThan(38);
  expect(sub(90)).toContain("already spent today");
  expect(heading(undefined, 60, NOW, true).title).toBe("Conversation not on this agent's list");
});

it("plan 7.12 TUI: m opens no editor while no conversation is on screen, and a digit is a pick only when that option exists", () => {
  const ctx: Context = { pages: PAGES, now: NOW };
  const open = listView();
  // Passing example: a conversation is on screen, so m opens the message line.
  expect(press(initialUi(), "m", open, 1, undefined, false, ctx).ui.editing).toBe("message");
  // Break one precondition: nothing is selected (a conversation the host does not list), so no editor and a notice.
  const none = { ...open, selected: undefined } as ConsoleView;
  const held = press(initialUi(), "m", none, 1, undefined, false, ctx);
  expect(held.ui.editing).toBeUndefined();
  expect(held.effect).toEqual({ kind: "notice", text: "Wait for the conversation to load, or pick one (l, then Enter)." });
  // The answer line: 1 picks an offered answer; with one option, 3 is text, so "30" stays "30"; an empty line sends nothing.
  const line = (text: string): Ui => ({ ...initialUi(), editing: "answer", answer: { id: 3, options: ["Yes"], text } });
  expect(press(line(""), "1", open, 1, undefined, false, ctx).ui.answer?.text).toBe("Yes");
  expect(press(line(""), "3", open, 1, undefined, false, ctx).ui.answer?.text).toBe("");
  expect(answerPick(line(""), "1")).toBe("Yes");
  expect(answerPick(line(""), "3")).toBeUndefined();
  expect(answerPick(line("3"), "1")).toBeUndefined();
  expect(press(line("3"), "0", open, 1, undefined, false, ctx).ui.answer?.text).toBe("3");
  // Enter trims what the line holds.
  expect(press(line("  go ahead  "), "enter", open, 1, undefined, false, ctx).effect).toEqual({ kind: "answer", id: 3, text: "go ahead", revision: 9 });
});

it("starter#356: the list and heading strip control sequences from titles and reasons", () => {
  // A colour, a window title and a hyperlink: each would act on the operator's terminal if it arrived whole.
  const evil = (word: string) => `\x1b[31m\x1b]0;owned\x07\x1b]8;;https://evil.test\x1b\\${word}\x1b]8;;\x1b\\\x1b[0m`;
  const view = listView();
  const asked = { ...needs(3, "question", evil("which one")), title: evil("Asked title") };
  const done = row(20, { title: evil("Done title"), state: "done", jobState: undefined, done: { at: at(1), reason: evil("paid") } });
  view.conversations = { ...view.conversations, needs: [asked] };
  const items = listing(view, { pages: { done: { ...PAGES.done!, rows: [done] } }, q: "", state: "", folds: { today: true, earlier: false }, focused: false, now: NOW, width: 80 });
  const shown = text(items).join("\n");
  const head = heading({ ...asked, archivable: false }, 100, NOW), ended = heading({ ...done, archivable: false }, 100, NOW);
  const all = [shown, head.title, head.note, ended.title, ...ended.facts].join("\n");
  for (const word of ["Asked title", "which one", "Done title", "paid"]) expect(all).toContain(word);
  expect(shown).toContain("paid");
  expect(all).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]|owned|evil\.test/);
});

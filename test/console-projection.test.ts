import { expect, it } from "vitest";
import { consoleProjection, type ConversationList, type ListPages } from "../src/console-projection.js";
import type { ConsoleView } from "../src/console.js";
import type { ListPage, ListRow, Overview } from "../src/core/conversations.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { TOOLS } from "../src/core/tools.js";
import { screen } from "../src/tui/screen.js";
import { example } from "./example.js";
import { payoutPostedFixture, payoutTask, payoutTimeline, postReply } from "./payout-posted-fixture.js";

const projection = consoleProjection();
const { mentionsMoney, ORDER_SAMPLES } = projection;
const TASK = "11111111-1111-4111-8111-111111111111";
const properties = (name: string) => (TOOLS[name as keyof typeof TOOLS].schema as { properties: Record<string, unknown> }).properties;

const pausedView = () => ({
  operator: { paused: true, frozen: false, messages: [], orders: [] },
  queuedMessages: [{ requestId: "placed", text: "Placed in the Pi inbox", mode: "followUp" }],
  events: { "event:e2": { kind: "admitted", event: { event_id: "e2" }, attempt: 0 }, "event:e3": { kind: "done" } },
  timeline: [], actions: {}, spend: {}, attention: [], notes: [],
  spec: { model: "faux:test", limits: { dailyUsd: 50 } },
}) as unknown as ConsoleView;

it("waiting counts placed, buffered and steer-intent messages plus admitted events", () => {
  expect(projection.waiting(pausedView())).toBe(2);
});

it("derives the money tools from the TOOLS kinds and names each in every frozen text", () => {
  const money = Object.entries(TOOLS).filter(([, spec]) => spec.kind === "money").map(([name]) => name).sort();
  expect([...projection.MONEY_TOOLS].sort()).toEqual(money);
  expect(Object.keys(projection.MONEY_LABELS).sort()).toEqual(money);
  for (const label of Object.values(projection.MONEY_LABELS)) {
    for (const text of Object.values(projection.frozen)) expect(text.toLowerCase()).toContain(label);
  }
});

it("keeps the frozen banner wording the page already shows", () => {
  expect(projection.frozen.banner).toBe("Posting, escrow funding, bond posting and submission-fee retries are refused before their final check. Reads, messages and other actions, such as task approval, can still run. A command already sent is not cancelled.");
  expect(projection.frozen.bar).toContain("bond posting");
  expect(projection.frozen.confirm).toContain("bond posting");
});

it("groups or deliberately ungroups every task-touching tool, and names only real tools", () => {
  const touching = [...Object.keys(TOOLS).filter((name) => "task_id" in properties(name)), "post_task"];
  const grouped = Object.keys(projection.TASK_GROUPS), ungrouped = [...projection.UNGROUPED];
  expect(grouped.filter((name) => ungrouped.includes(name))).toEqual([]);
  expect(new Set([...grouped, ...ungrouped]).size).toBe(grouped.length + ungrouped.length);
  for (const name of touching) expect([...grouped, ...ungrouped], name).toContain(name);
  for (const name of [...grouped, ...ungrouped]) expect(Object.keys(TOOLS), name).toContain(name);
  expect(projection.TASK_GROUPS).toMatchObject({ bond_post: "WORKING ON", task_abort: "WORKING ON", task_open: "POSTED", bid_cancel: "BIDDING", post_task: "POSTED", task_claim: "WORKING ON" });
});

it("lists each task once per group, in first-seen order, by the tool that touched it", () => {
  const other = "22222222-2222-4222-8222-222222222222";
  const view = { ...pausedView(), timeline: [{ id: "t", kind: "poll", at: 1, text: "", replies: [
    { text: "", calls: [], tasks: [{ id: TASK, via: "bond_post" }, { id: other, via: "task_get" }, { id: TASK, via: "task_abort" }, { id: other, via: "bid_create" }] },
  ] }] } as unknown as ConsoleView;
  expect(projection.taskGroups(view)).toEqual({ POSTED: [], BIDDING: [{ id: other, via: "bid_create" }], "WORKING ON": [{ id: TASK, via: "bond_post" }] });
});

it("docs/payout-approval-posted/README.md: payout approval appears once under Posted", () => {
  const old = "22222222-2222-4222-8222-222222222222";
  const payout = { id: TASK, via: "escrow_payout_approval" };
  const view = pausedView();
  view.timeline = [{ id: "t", kind: "poll", at: 1, text: "", replies: [
    { text: "", calls: [], tasks: [payout, { id: old, via: "settle" }] },
    { text: "", calls: [], tasks: [payout] },
  ] }];
  expect(projection.taskGroups(view)).toEqual({ POSTED: [payout], BIDDING: [], "WORKING ON": [] });
  expect([...projection.MONEY_TOOLS].sort()).toEqual(["bond_post", "escrow_sign", "post_task", "task_retry_fee"]);
});

it("docs/payout-approval-posted: a repair keeps one card and retains only successful claim membership in either tool order", () => {
  for (const reverse of [false, true]) {
    for (const [first, claimed] of [["task_get", false], ["task_claim", false], ["task_claim", true], ["escrow_refund", false]] as const) {
      const timeline = payoutPostedFixture(first, { reverse, claimed });
      const label = `${first}, claimed ${claimed}, reverse ${reverse}`;
      expect(timeline[0].replies[0].tasks.map(({ id }) => id), label).toEqual([payoutTask]);
      const groups = projection.taskGroups({ timeline });
      expect(groups, label).toEqual({
        POSTED: [{ id: payoutTask, via: "escrow_payout_approval" }],
        BIDDING: [], "WORKING ON": claimed ? [{ id: payoutTask, via: "task_claim" }] : [],
      });
    }
  }
});

const later = "22222222-2222-4222-8222-222222222222";
const post = (task: string) => ["post_task", postReply(task)] as const;
const recorded = { action: "payout_approval_recorded" }, refused = { failed: "Approval refused." };
const postPostRepair = (body: object = recorded) => payoutTimeline([post(payoutTask), post(later), ["escrow_payout_approval", body]], { separate: true });

it("docs/posted-order/README.md: a repair keeps a listed task in its first Posted position", () => {
  for (const body of [recorded, refused]) {
    expect(projection.taskGroups({ timeline: postPostRepair(body) })).toEqual({
      POSTED: [{ id: payoutTask, via: "escrow_payout_approval" }, { id: later, via: "post_task" }], BIDDING: [], "WORKING ON": [],
    });
  }
});

it("docs/posted-order/README.md: a task listed by its repair stays above a task posted later", () => {
  const first = payoutPostedFixture("task_get");
  const posted = (timeline: typeof first) => projection.taskGroups({ timeline }).POSTED.map(({ id }) => id);
  expect(posted(first)).toEqual([payoutTask]);
  expect(posted([...first, ...payoutTimeline([post(later)])])).toEqual([payoutTask, later]);
});

it("docs/posted-order/README.md: a repair adds a task that was only read below the tasks already listed", () => {
  const timeline = payoutTimeline([["task_get", { task: { id: payoutTask } }], post(later), ["escrow_payout_approval", { action: "payout_approval_recorded" }]], { separate: true });
  expect(projection.taskGroups({ timeline }).POSTED).toEqual([{ id: later, via: "post_task" }, { id: payoutTask, via: "escrow_payout_approval" }]);
});

const postedEverywhere = (timeline: ReturnType<typeof payoutTimeline>) => {
  const browser = (new Function(`return (${consoleProjection.toString()})()`) as typeof consoleProjection)();
  const view = { ...pausedView(), env: "local", queuedMessages: [], spec: parseAgentSpec(example("brisk-poster")), attention: [], timeline, conversations: { counts: { needs: 0 }, slots: { running: [] }, line: { rows: [] } } } as unknown as ConsoleView;
  return [projection.taskGroups({ timeline }), browser.taskGroups({ timeline }), screen(view, 120, new Date(0)).sidebar.tasks].map((groups) => groups.POSTED.map(({ id }) => id));
};

it("docs/posted-order/README.md: the browser copy and the terminal sidebar list the repaired task first", () => {
  expect(postedEverywhere(postPostRepair())).toEqual(Array(3).fill([payoutTask, later]));
});

it("docs/posted-order/README.md: a later repair in the same reply lists its task below one already listed", () => {
  for (const body of [recorded, refused]) {
    const reply = (second?: object) => payoutTimeline([["task_get", { task: { id: payoutTask } }], ["escrow_payout_approval", body], ["escrow_payout_approval", second, later]]);
    expect(postedEverywhere(reply()), "B pending").toEqual(Array(3).fill([payoutTask]));
    expect(postedEverywhere(reply(recorded)), "B finished").toEqual(Array(3).fill([payoutTask, later]));
  }
});

it("docs/payout-approval-posted: a refused claim without a repair retains merge-base grouping", () => {
  const [turn] = payoutPostedFixture("task_claim", { separate: true });
  const timeline = [{ ...turn, replies: turn.replies.slice(0, 1) }];
  expect(projection.taskGroups({ timeline })).toEqual({ POSTED: [], BIDDING: [], "WORKING ON": [{ id: payoutTask, via: "task_claim" }] });
});

it("docs/payout-approval-posted: a repair still counts behind a refund card", () => {
  const [claim] = payoutPostedFixture("task_claim", { separate: true });
  const [refund] = payoutPostedFixture("escrow_refund");
  const timeline = [{ ...claim, replies: [claim.replies[0], ...refund.replies] }];
  expect(refund.replies[0].tasks).toEqual([{ id: payoutTask, via: "escrow_refund" }]);
  expect(projection.taskGroups({ timeline })).toEqual({ POSTED: [{ id: payoutTask, via: "escrow_payout_approval" }], BIDDING: [], "WORKING ON": [] });
});

it("docs/refund-posted: a successful refund without a repair is listed under Posted in both orders", () => {
  for (const reverse of [false, true]) {
    const timeline = payoutPostedFixture("escrow_refund", { reverse, refundOnly: true });
    expect(timeline[0].replies[0].tasks).toEqual([{ id: payoutTask, via: reverse ? "escrow_refund" : "task_get" }]);
    expect(projection.taskGroups({ timeline }).POSTED).toEqual([{ id: payoutTask, via: "escrow_refund" }]);
  }
});

const readThen = (name: string, body?: object) => [["task_get", { task: { id: payoutTask } }], [name, body]] as const;

it("gh#283: a task read and then refunded in one reply is listed once under Posted in every client", () => {
  const refunded = readThen("escrow_refund", { action: "refund_submitted" });
  expect(postedEverywhere(payoutTimeline(refunded))).toEqual(Array(3).fill([payoutTask]));
  expect(postedEverywhere(payoutTimeline([...refunded, post(later)]))).toEqual(Array(3).fill([payoutTask, later]));
});

it("gh#283: a pending or failed refund and any other write after a read keep their old groups", () => {
  const cases = [readThen("escrow_refund"), readThen("escrow_refund", { failed: "No." }), readThen("escrow_refund", { uncertain: "Lost." }),
    readThen("escrow_sign", { status: "ok" }), readThen("task_approve", { status: "ok" }), readThen("bond_post", { status: "ok" })];
  for (const calls of cases) expect(projection.taskGroups({ timeline: payoutTimeline(calls) }), calls[1][0]).toEqual({ POSTED: [], BIDDING: [], "WORKING ON": [] });
});

it("keys turns by their input id and replies by id plus first call, or by place", () => {
  const turn = { id: "abc", at: 5, replies: [{ calls: [{ id: "call-1" }] }, { calls: [] }] };
  expect(projection.turnKey(turn)).toBe("abc");
  expect(projection.replyKey(turn, turn.replies[0], 0)).toBe("abc:call-1");
  expect(projection.replyKey(turn, turn.replies[1], 1)).toBe("abcr1");
});

it("keys terminal rows by turn id and place, apart from the browser's call-based link key", () => {
  expect(projection.rowKey({ id: "abc" }, 2)).toBe("abcr2");
});

it("pins the limits a spec save was drafted against, and an absent limit becomes an empty object", () => {
  const spec = pausedView().spec;
  expect(projection.specBody(spec, spec.limits)).toEqual({ ...spec, expectLimits: { dailyUsd: 50 } });
  const bare = { ...spec, limits: undefined };
  expect(projection.specBody(bare, undefined)).toMatchObject({ expectLimits: {} });
});

it("formats money, USDC, links and the environment banner", () => {
  expect(projection.money(15)).toBe("$15.00");
  expect(projection.money(undefined)).toBe("$0.00");
  expect(projection.usdc({ balance: { available_balance: "20000000" } })).toBe("20.00 USDC");
  expect(projection.usdc({ error: "no route" })).toBe("unavailable: no route");
  expect(projection.usdc(undefined)).toBe("unknown");
  expect(projection.taskLink("staging", TASK)).toBe(`https://staging.taskfast.app/tasks/${TASK}`);
  expect(projection.banner("prod")).toEqual({ tone: "production", text: "PRODUCTION · real money · every post and escrow spends USDC" });
});

it("reports spend, uncertain spend and readiness from one view", () => {
  const view = { ...pausedView(), spend: { "2026-10-13": 15 }, actions: { a: { status: "uncertain", day: "2026-10-13", amount: 15 }, b: { status: "ok", day: "2026-10-13", amount: 9 } } } as unknown as ConsoleView;
  expect(projection.spend(view, "2026-10-13")).toEqual({ spent: 15, limit: 50, uncertain: 15 });
  expect(projection.readiness(view).map(({ label, ok }) => [label, ok])).toEqual([["Wallet balance", false], ["Wallet unlock file", false], ["Event stream", false], ["Model", true], ["Spending limits", true]]);
});

it("splits a task read into its parts", () => {
  const view = { ...pausedView(), host: { tasks: { [TASK]: { task: { title: "Edit", status: "open", budget_max: "15.00", execution_deadline: "2026-10-14T00:00:00Z", pickup_deadline: "2026-10-13T00:00:00Z" } }, bad: { error: "gone" } } } } as unknown as ConsoleView;
  expect(projection.taskParts(view, TASK)).toEqual({ title: "Edit", status: "open", budget: "$15.00", worker: false, due: Date.parse("2026-10-14T00:00:00Z"), pickup: Date.parse("2026-10-13T00:00:00Z") });
  expect(projection.taskParts(view, "bad")).toMatchObject({ title: "bad", error: "gone" });
});

// gh#120: a dollar amount in an order earns the "nothing enforces it" hint.
it.each([["Never spend more than $5", true], ["Cap bids at $20.50", true], ["Skip phone jobs", false], ["Bid in $ only", false], ["Spend 5 dollars", false]])("mentionsMoney(%j) is %s", (text, expected) => {
  expect(mentionsMoney(text)).toBe(expected);
});

it("offers two or three self-running samples per role, none that wait on the owner or name money", () => {
  expect(Object.keys(ORDER_SAMPLES).sort()).toEqual(["both", "poster", "worker"]);
  for (const samples of Object.values(ORDER_SAMPLES)) {
    expect(samples.length).toBeGreaterThanOrEqual(2);
    expect(samples.length).toBeLessThanOrEqual(3);
    for (const sample of samples) {
      expect(sample).not.toMatch(/\bask\b|\bme\b|\bwait\b/i);
      expect(mentionsMoney(sample)).toBe(false);
    }
  }
});

// Every tool that puts a task under Posted, apart from the repair itself.
const POSTED_SOURCES = ["post_task", "escrow_sign", "bid_accept", "bid_reject", "task_open", "task_edit", "task_cancel", "escrow_refund", "task_reopen", "task_approve", "task_dispute", "task_retry_fee"];

it("docs/posted-order/README.md: the mixed same-reply cases cover every Posted source", () => {
  expect(POSTED_SOURCES).toEqual(Object.keys(projection.TASK_GROUPS).filter((name) => projection.TASK_GROUPS[name] === "POSTED" && name !== "escrow_payout_approval"));
});

it.each(POSTED_SOURCES)("docs/posted-order/README.md: a task listed by %s later in the reply stays below the one a repair listed", (source) => {
  for (const body of [recorded, refused]) {
    const success = source === "post_task" ? postReply(later) : { task: { id: later } };
    for (const answer of [success, { failed: "Approval recorded, payout approval missing." }]) {
      const reply = (listed?: object, repaired?: object) => payoutTimeline([
        ["task_get", { task: { id: payoutTask } }], ["escrow_payout_approval", body], [source, listed, later], ["escrow_payout_approval", repaired, later],
      ]);
      expect(postedEverywhere(reply()), "after A's repair").toEqual(Array(3).fill([payoutTask]));
      const listsB = source !== "post_task" || answer === success;
      expect(postedEverywhere(reply(answer)), "B listed, its repair pending").toEqual(Array(3).fill(listsB ? [payoutTask, later] : [payoutTask]));
      const done = reply(answer, recorded);
      expect(postedEverywhere(done), "B repaired").toEqual(Array(3).fill([payoutTask, later]));
      expect(projection.taskGroups({ timeline: done })).toMatchObject({ BIDDING: [], "WORKING ON": [] });
    }
  }
});

it.each(POSTED_SOURCES)("docs/posted-order/README.md: a task listed by %s earlier in the reply stays above one a repair lists", (source) => {
  for (const body of [recorded, refused]) {
    const reply = (repaired?: object) => payoutTimeline([[source, source === "post_task" ? postReply(later) : { task: { id: later } }, later], ["task_get", { task: { id: payoutTask } }], ["escrow_payout_approval", repaired]]);
    expect(postedEverywhere(reply()), "A's repair pending").toEqual(Array(3).fill([later]));
    expect(postedEverywhere(reply(body)), "A repaired").toEqual(Array(3).fill([later, payoutTask]));
  }
});

it("docs/posted-order/README.md: a repaired card keeps its place when an unrecorded approval and its repair list a second task", () => {
  const unrecorded = { failed: "Approval recorded, payout approval missing." };
  for (const body of [recorded, refused]) {
    const reply = (approval?: object, repair?: object) => payoutTimeline([
      ["task_get", { task: { id: payoutTask } }], ["escrow_payout_approval", body], ["task_approve", approval, later], ["escrow_payout_approval", repair, later],
    ]);
    expect(postedEverywhere(reply()), "after A's repair").toEqual(Array(3).fill([payoutTask]));
    expect(postedEverywhere(reply(unrecorded)), "after B's approval").toEqual(Array(3).fill([payoutTask, later]));
    expect(postedEverywhere(reply(unrecorded, recorded)), "after B's repair").toEqual(Array(3).fill([payoutTask, later]));
  }
});

it("docs/posted-order/README.md: a repaired card keeps its place when the same reply then posts a task", () => {
  for (const body of [recorded, refused]) {
    const reply = (posted?: object) => payoutTimeline([["escrow_payout_approval", body], ["post_task", posted, later]]);
    expect(postedEverywhere(reply()), "after the repair").toEqual(Array(3).fill([payoutTask]));
    expect(postedEverywhere(reply(postReply(later))), "after the post").toEqual(Array(3).fill([payoutTask, later]));
  }
});

it("docs/posted-order/README.md: a post adds one card from its reply, and a failed post with no task ID adds none", () => {
  const posted = payoutTimeline([post(later)]);
  const [call] = posted[0].replies[0].calls;
  expect(call.arguments).not.toHaveProperty("task_id");
  expect(() => TOOLS.post_task.args(call.arguments as Record<string, unknown>)).not.toThrow();
  expect(postedEverywhere(posted)).toEqual(Array(3).fill([later]));
  expect(postedEverywhere(payoutTimeline([["post_task", { failed: "Not enough USDC." }]]))).toEqual(Array(3).fill([]));
});

// starter#356: the conversation list and the selected heading, decided once for the page and the terminal UI.
const NOW = Date.parse("2026-10-13T12:00:00Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 3600_000;
const row = (id: number, over: Partial<ListRow> = {}): ListRow => ({ id, kind: "job", title: `Job ${id}`, state: "idle", createdAt: ago(30 * HOUR), activityAt: ago(HOUR), ...over });
const overview = (over: Partial<Overview> = {}): Overview => ({
  revision: 1, default: 1,
  counts: { needs: 1, active: 40, doneToday: 5, running: 1, waiting: 2 }, byState: {},
  needs: [row(1, { state: "needs-you", needs: { kind: "question", text: "Which?", at: ago(HOUR) } })],
  slots: { limit: 2, running: [row(2, { state: "running" })] }, line: { total: 2, rows: [row(3, { state: "waiting", place: 1 })] }, ...over,
});
const page = (rows: ListRow[], over: { next?: string; doneEarlier?: number } = {}): ListPage =>
  ({ rows, next: over.next, byState: {}, counts: { needs: 1, active: 40, doneToday: 5, doneEarlier: over.doneEarlier ?? 9 } });
const finished = (id: number, msAgo: number, over: Partial<ListRow> = {}) => row(id, { state: "done", activityAt: ago(msAgo), done: { at: ago(msAgo) }, ...over });
const fullPages = () => ({ active: page([row(4)], { next: "a" }), done: page([finished(5, HOUR), finished(6, 48 * HOUR)], { next: "d" }) });
const list = (c: Overview, pages: ListPages = fullPages(), filtered = false) => projection.conversationList(c, { pages, filtered, now: NOW });
const section = (built: ConversationList, key: string) => built.sections.find((entry) => entry.key === key)!;

it("starter#356: conversationList gives sections, counts and slot bands in drawn order", () => {
  const shape = (built: ConversationList) => built.sections.map(({ key, count, more }) => [key, count, more]);
  expect(shape(list(overview()))).toEqual([["needs", 1, false], ["slots", undefined, false], ["line", 2, false], ["active", 40, true], ["today", 5, true], ["earlier", 9, true]]);
  // Break one precondition at a time: the line is one below the slot limit, then a filter is on.
  expect(shape(list(overview({ line: { total: 1, rows: [] } })))).toEqual([["needs", 1, false], ["active", 40, true], ["today", 5, true], ["earlier", 9, true]]);
  expect(shape(list(overview(), { needs: page([]), ...fullPages() }, true))).toEqual([["needs", undefined, false], ["active", undefined, true], ["today", undefined, true], ["earlier", undefined, true]]);
});

it("starter#356: chip order, row order and the Done split hold for generated lists", () => {
  // The job's life order, as an operator reads it. A state not named here goes last, by name.
  const LIFE = ["bid placed", "bid accepted", "assigned", "working", "delivered", "in review", "settling", "disputed", "paid", "posted", "closed", "chats"];
  const states = [...LIFE, "zeta", "mystery"];
  let bothSplit = false;
  for (let seed = 1; seed <= 200; seed++) {
    let next = seed;
    const pick = (n: number) => { next = (next * 48271) % 2147483647; return next % n; };
    const shuffle = <T>(items: T[]) => items.map((item) => [pick(1_000_000), item] as const).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
    const byState = Object.fromEntries(shuffle(states).slice(0, pick(states.length + 1)).map((key) => [key, pick(4)]));
    const present = Object.keys(byState).filter((key) => byState[key] > 0);
    const done = shuffle(Array.from({ length: pick(12) }, (_, id) => finished(id, pick(48) * HOUR)));
    const built = list(overview({ byState }), { done: page(done) });
    expect(built.chips.map((chip) => chip.key), `seed ${seed}`).toEqual(["", ...LIFE.filter((key) => present.includes(key)), ...present.filter((key) => !LIFE.includes(key)).sort()]);
    expect(built.chips.map((chip) => chip.n), `seed ${seed}`).toEqual([41, ...built.chips.slice(1).map((chip) => byState[chip.key])]);
    const ids = done.map((entry) => entry.id);
    const today = section(built, "today").rows!.map((entry) => entry.row.id), earlier = section(built, "earlier").rows!.map((entry) => entry.row.id);
    // Each row once, and each section in the page's own order.
    expect([...today, ...earlier].sort((a, b) => a - b), `seed ${seed}`).toEqual([...ids].sort((a, b) => a - b));
    for (const part of [today, earlier]) expect(ids.filter((id) => part.includes(id)), `seed ${seed}`).toEqual(part);
    bothSplit ||= today.length > 0 && earlier.length > 0;
  }
  expect(bothSplit).toBe(true);
});

it("starter#356: a finished row carries done.at and splits at exactly 24 hours", () => {
  const edge = finished(1, 24 * HOUR), past = finished(2, 24 * HOUR + 1);
  const later = finished(3, 25 * HOUR, { activityAt: ago(24 * HOUR) }), bare = row(4, { state: "done", activityAt: ago(2 * HOUR) });
  const built = list(overview(), { done: page([edge, past, later, bare]) });
  expect(section(built, "today").rows!.map((entry) => [entry.row.id, entry.at])).toEqual([[1, ago(24 * HOUR)], [4, ago(2 * HOUR)]]);
  expect(section(built, "earlier").rows!.map((entry) => [entry.row.id, entry.at])).toEqual([[2, ago(24 * HOUR + 1)], [3, ago(25 * HOUR)]]);
});

it("starter#356: live slots and the waiting line win over an older page row", () => {
  const stale = [row(2), row(3), row(7, { state: "waiting", place: 4 }), row(8, { state: "waiting", place: 5 })];
  const c = overview({ slots: { limit: 3, running: [row(2), row(8)] }, line: { total: 3, rows: [row(3, { place: 2 }), row(8, { place: 1 })] } });
  const built = list(c, { active: page(stale) });
  expect(section(built, "active").rows!.map((entry) => [entry.row.id, entry.running, entry.place])).toEqual([[2, true, undefined], [3, false, 2], [7, false, 4], [8, true, undefined]]);
  // A row under Model slots runs, and a row under Waiting line keeps its place.
  expect(section(built, "slots").rows!.map((entry) => entry.running)).toEqual([true, true]);
  expect(section(built, "line").rows!.map((entry) => [entry.running, entry.place])).toEqual([[false, 2], [true, undefined]]);
});

it("starter#356: rowStatus and headingStatus choose in their own order", () => {
  const needs = { kind: "refused" as const, text: "limit", at: ago(0) }, done = { at: ago(0) };
  const cases: [Partial<ListRow>, string | undefined, string | undefined][] = [
    [{ needs, jobState: "working", state: "needs-you" }, "needs", "state"],
    [{ needs, state: "needs-you" }, "needs", "needs"],
    [{ done, state: "done" }, "done", "done"],
    [{ done, state: "done", jobState: "paid" }, "done", "state"],
    [{}, undefined, undefined],
  ];
  for (const [over, inList, inHeading] of cases) {
    expect(projection.rowStatus(row(1, over)), JSON.stringify(over)).toEqual(inList && { from: inList });
    expect(projection.headingStatus(row(1, over)), JSON.stringify(over)).toEqual(inHeading && { from: inHeading });
  }
});

it("starter#356: an unloaded page has no rows and an empty page has zero rows", () => {
  const rows = (built: ConversationList) => ["needs", "active", "today", "earlier"].map((key) => section(built, key).rows);
  expect(rows(list(overview(), {}, true))).toEqual([undefined, undefined, undefined, undefined]);
  expect(rows(list(overview(), { needs: page([]), active: page([]), done: page([]) }, true))).toEqual([[], [], [], []]);
  // Any loaded page carries the Done earlier count; no loaded page, no count.
  for (const key of ["needs", "active", "done"] as const) expect(section(list(overview(), { [key]: page([], { doneEarlier: 7 }) }), "earlier").count, key).toBe(7);
  expect(section(list(overview(), {}), "earlier").count).toBeUndefined();
});

it("starter#356: the browser copy builds the same conversation list and statuses", () => {
  const browser = (new Function(`return (${consoleProjection.toString()})()`) as typeof consoleProjection)();
  const c = overview({ byState: { chats: 1, assigned: 2 } });
  const input = { pages: fullPages(), filtered: false, now: NOW };
  const built = projection.conversationList(c, input);
  expect(built.sections.map((entry) => entry.rows?.length)).toEqual([1, 1, 1, 1, 1, 1]);
  expect(browser.conversationList(c, input)).toEqual(built);
  const one = row(1, { state: "done", jobState: "paid" });
  expect([browser.rowStatus(one), browser.headingStatus(one)]).toEqual([{ from: "done" }, { from: "state" }]);
});

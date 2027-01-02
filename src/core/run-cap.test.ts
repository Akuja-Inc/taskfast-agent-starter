import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InboxDoc } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi, type TestContext } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { openAgentKit } from "../../test/agent-kit.js";
import type { MarketplaceAgent } from "./agent.js";
import { lineOrder, STARVED_MS, type Waiting } from "./run-cap.js";

const barrier = vi.hoisted(() => ({ afterWanting: async () => {} }));
vi.mock("./operator.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./operator.js")>();
  return { ...real, openOperatorQueue: (host: Parameters<typeof real.openOperatorQueue>[0]) => {
    const queue = real.openOperatorQueue(host);
    return { ...queue, wanting: async () => { const found = await queue.wanting(); await barrier.afterWanting(); return found; } };
  } };
});

// The run cap (plan 7.6) against real SQLite and Pi stores: at most `conversations.running` conversations run
// at once, and the rest wait in a line that serves operator work first.
const context = BACKGROUND_CONTEXT;
const opened: (() => void)[] = [];
// The kit closes the agent after this hook, so a held run ends first.
afterEach(() => opened.splice(0).forEach((release) => release()));
// A model that holds every run until the test releases it, and records which input each run began with, in start order.
function heldModel() {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const wait = new Map<string, Promise<void>>();
  const gateOf = (name: string) => {
    if (!wait.has(name)) wait.set(name, new Promise<void>((resolve) => { gates.set(name, resolve); opened.push(resolve); }));
    return wait.get(name)!;
  };
  const nameOf = (text: string) => ["chat A", "chat B", "chat C", "chat D", "Marketplace event", "Check your marketplace"].find((name) => text.includes(name)) ?? "other";
  faux.setResponses(Array.from({ length: 60 }, () => async (ctx: { messages: unknown }) => {
    const name = nameOf(JSON.stringify(ctx.messages));
    started.push(name);
    await gateOf(name);
    return fauxAssistantMessage(`done ${name}`);
  }));
  return { faux, started, release: (name: string) => { gateOf(name); gates.get(name)?.(); } };
}
async function kit(test: TestContext, options: { dir?: string; running?: number; held?: ReturnType<typeof heldModel>; log?: (line: string) => void } = {}) {
  const held = options.held ?? heldModel();
  const spec = options.running ? { conversations: { running: options.running } } : undefined;
  const { agent, dir } = await openAgentKit(test, { dir: options.dir, faux: held.faux, spec, log: options.log, recoverEveryMs: 60_000 });
  return { agent, dir, held };
}
const stateOf = async (agent: MarketplaceAgent, id: number) => (await agent.conversations.list()).find((row) => row.id === id)?.state;
const chat = async (agent: MarketplaceAgent, name: string) => (await agent.conversations.create({ requestId: `req-${name}`, text: name })).id;
const poll = (check: () => unknown) => expect.poll(async () => check(), { timeout: 8000 });

it("run cap (plan 7.6): with two slots and three chats the third waits, and starts when one run ends", async (test) => {
  const { agent, held } = await kit(test, { running: 2 });
  const [a, b, c] = [await chat(agent, "chat A"), await chat(agent, "chat B"), await chat(agent, "chat C")];
  await poll(() => held.started.length).toBe(2);
  expect(held.started).toEqual(["chat A", "chat B"]);
  expect(await stateOf(agent, a)).toBe("running");
  expect(await stateOf(agent, b)).toBe("running");
  expect(await stateOf(agent, c)).toBe("waiting");
  held.release("chat A");
  await poll(() => held.started.includes("chat C")).toBe(true);
  await poll(() => stateOf(agent, c)).toBe("running");
  held.release("chat B"); held.release("chat C");
  await agent.waitForIdle();
  expect(held.started).toEqual(["chat A", "chat B", "chat C"]);
});

it("run cap (plan 7.6): operator work jumps the line ahead of an event that was waiting longer", async (test) => {
  const { agent, held } = await kit(test, { running: 1 });
  await chat(agent, "chat A");
  await poll(() => held.started.length).toBe(1);
  await agent.deliver({ event_id: "evt-1", event: "message_received" });
  await poll(async () => (await agent.conversations.list()).some((row) => row.state === "waiting")).toBe(true);
  await chat(agent, "chat B");
  held.release("chat A");
  await poll(() => held.started.length).toBe(2);
  expect(held.started[1]).toBe("chat B");
  held.release("chat B");
  await poll(() => held.started.length).toBe(3);
  expect(held.started[2]).toBe("Marketplace event");
});

it("run cap (plan 7.6): a message to a running chat is never held, and one to a held chat goes when its turn comes", async (test) => {
  const { agent, held } = await kit(test, { running: 1 });
  const a = await chat(agent, "chat A");
  const b = await chat(agent, "chat B");
  await poll(() => held.started.length).toBe(1);
  // B waits for a slot; its message stays buffered, A's goes in at once as a busy follow-up.
  await agent.operator.message({ requestId: "to-b", text: "More for chat B.", conversation: b });
  await agent.operator.message({ requestId: "to-a", text: "More for chat A.", conversation: a });
  expect((await agent.operator.queued()).map((message) => [message.requestId, message.conversation])).toEqual([["to-b", b], ["to-a", a]]);
  expect(await stateOf(agent, b)).toBe("waiting");
  held.release("chat A");
  await poll(() => held.started.includes("chat B")).toBe(true);
  held.release("chat B");
  await agent.waitForIdle();
  expect(await agent.operator.queued()).toEqual([]);
});

it("run cap (plan 7.6): after a restart that resumes three interrupted runs with two slots, nothing new starts until fewer than two run", async (test) => {
  const lines: string[] = [];
  const first = await kit(test, { running: 3 });
  await chat(first.agent, "chat A"); await chat(first.agent, "chat B"); await chat(first.agent, "chat C");
  await poll(() => first.held.started.length).toBe(3);
  // The close interrupts the held runs; Pi restarts all three when the store opens again.
  const closing = first.agent.close();
  first.held.release("chat A"); first.held.release("chat B"); first.held.release("chat C");
  await closing.catch(() => {});
  const held = heldModel();
  const second = await kit(test, { dir: first.dir, running: 2, held, log: (line) => lines.push(line) });
  await poll(() => held.started.length).toBe(3);
  const d = await chat(second.agent, "chat D");
  expect(await stateOf(second.agent, d)).toBe("waiting");
  held.release("chat A");
  await new Promise((done) => setTimeout(done, 300));
  // Two still run, which is not below the limit of two.
  expect(held.started).not.toContain("chat D");
  held.release("chat B");
  await poll(() => held.started.includes("chat D")).toBe(true);
  expect(lines.some((line) => /over the limit of 2/.test(line))).toBe(true);
});

it("run cap (plan 7.9): a check-in is not skipped while a peer chat runs", async (test) => {
  const { agent, held } = await kit(test, { running: 3 });
  await chat(agent, "chat A");
  await poll(() => held.started.length).toBe(1);
  await agent.ping();
  await poll(() => held.started).toEqual(["chat A", "Check your marketplace"]);
});

it("run cap (plan 7.9): quiesce waits for a peer chat's run, and holds new starts meanwhile", async (test) => {
  const { agent, held } = await kit(test, { running: 3 });
  await chat(agent, "chat A");
  await poll(() => held.started.length).toBe(1);
  let quiet = false;
  const quiescing = agent.quiesce(new AbortController().signal).then((release) => { quiet = true; return release; });
  await new Promise((done) => setTimeout(done, 200));
  expect(quiet).toBe(false);
  await chat(agent, "chat B");
  held.release("chat A");
  const release = await quiescing;
  expect(quiet).toBe(true);
  // Chat B was created under the hold: it has not started.
  expect(held.started).toEqual(["chat A"]);
  await release();
  await poll(() => held.started.includes("chat B")).toBe(true);
  held.release("chat B");
  await agent.waitForIdle();
});

it("run cap (plan 7.9): waitForIdle waits for a peer chat's run", async (test) => {
  const { agent, held } = await kit(test, { running: 3 });
  await chat(agent, "chat A");
  await poll(() => held.started.length).toBe(1);
  let idle = false;
  const waiting = agent.waitForIdle().then(() => { idle = true; });
  await new Promise((done) => setTimeout(done, 200));
  expect(idle).toBe(false);
  held.release("chat A");
  await waiting;
  expect(idle).toBe(true);
});

it("run cap (plan 7.9): a model change in agent.json reaches every open chat when the store opens", async (test) => {
  const first = await kit(test);
  const a = await chat(first.agent, "chat A");
  first.held.release("chat A");
  await first.agent.waitForIdle();
  await first.agent.close();
  const { agent: second } = await openAgentKit(test, { dir: first.dir, faux: fauxProvider({ models: [{ id: "other" }] }), recoverEveryMs: 60_000 });
  const peer = await second.conversations.open(a as never);
  expect((await peer!.agent(await import("@earendil-works/chord/context").then((m) => m.BACKGROUND_CONTEXT))).model).toEqual({ provider: "faux", modelId: "other" });
});

const at = (minutes: number) => new Date(Date.parse("2026-06-20T12:00:00Z") - minutes * 60_000).toISOString();
const now = Date.parse("2026-06-20T12:00:00Z");
const ids = (line: Waiting[]) => lineOrder(line, now).map((item) => item.id);

it("run cap (plan 7.6): the line serves operator, job, event, then background work, first come first served inside a class", () => {
  const line: Waiting[] = [
    { id: 1 as never, class: "background", since: at(1) }, { id: 2 as never, class: "event", since: at(2) }, { id: 3 as never, class: "job", since: at(3) },
    { id: 4 as never, class: "operator", since: at(0) }, { id: 5 as never, class: "event", since: at(4) }, { id: 6 as never, class: "operator", since: at(1) },
  ];
  expect(ids(line)).toEqual([6, 4, 3, 5, 2, 1]);
});

it("run cap (plan 7.6): a job waiting 10 minutes beats new event work, and never beats operator work", () => {
  const line: Waiting[] = [
    { id: 1 as never, class: "event", since: at(0.5) }, { id: 2 as never, class: "job", since: at(STARVED_MS / 60_000 + 1) },
    { id: 3 as never, class: "operator", since: at(0.1) },
  ];
  expect(ids(line)).toEqual([3, 2, 1]);
  // Event work past the same age moves ahead of newer job work, so a stream of jobs cannot starve it.
  expect(ids([{ id: 7 as never, class: "event", since: at(11) }, { id: 8 as never, class: "job", since: at(1) }])).toEqual([7, 8]);
  expect(ids([{ id: 7 as never, class: "event", since: at(11) }, { id: 9 as never, class: "operator", since: at(0) }])).toEqual([9, 7]);
});

it("run cap (plan 7.9): a chat that stalls repeatedly still reaches every queued message, and its resume lands in that chat", async (test) => {
  const { agent, faux } = await openAgentKit(test, { recoverEveryMs: 20 });
  const seen: string[] = [];
  const outage = (ctx: { messages: unknown }) => { seen.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage("", { stopReason: "error", errorMessage: "model unavailable" }); };
  const recovered = (ctx: { messages: unknown }) => { seen.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage("Handled."); };
  let fail = () => {};
  const failNow = new Promise<void>((resolve) => { fail = resolve; });
  const heldThenOutage = async (ctx: { messages: unknown }) => { await failNow; return outage(ctx); };
  // A provider outage that outlasts the first recovery pass: the held run and the next four requests fail, then the model answers.
  faux.setResponses([heldThenOutage, outage, outage, outage, outage, ...Array.from({ length: 10 }, () => recovered)]);
  const { id } = await agent.conversations.create({ requestId: "req-stall", text: "Look at today's bids." });
  await expect.poll(() => faux.state.callCount, { timeout: 8000 }).toBe(1);
  await agent.operator.message({ requestId: "m-1", text: "Second words.", conversation: id });
  await agent.operator.message({ requestId: "m-2", text: "Third words.", conversation: id });
  const queued = () => agent.conversation.commit(async (tx) => (await tx.doc(InboxDoc, id as never)).items.length, context);
  await expect.poll(queued, { timeout: 8000 }).toBe(2);
  fail();
  await agent.waitForIdle();
  await agent.operator.message({ requestId: "m-3", text: "Fourth words.", conversation: id });
  await agent.waitForIdle();
  await expect.poll(queued, { timeout: 8000 }).toBe(0);
  const modelSaw = (words: string) => seen.some((context) => context.includes(words));
  expect(["Look at today's bids.", "Second words.", "Third words.", "Fourth words."].map(modelSaw)).toEqual([true, true, true, true]);
  // The resume went to the chat that stalled, never to the root.
  expect(JSON.stringify(await agent.transcript(50))).not.toContain("Resume your queued marketplace work");
  expect(JSON.stringify(await agent.transcript(80, id as never))).toContain("Read current state before any write");
  expect((await agent.conversations.list()).find((row) => row.id === id)?.state).toBe("idle");
});

const taskId = (n: number) => `0000000${n}-0000-4000-8000-000000000000`;
function failingFirst(fail = 0) {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const order: string[] = [];
  let end = () => {};
  const held = new Promise<void>((r) => { end = r; opened.push(r); });
  faux.setResponses(Array.from({ length: 40 }, (_, n) => async (ctx: { messages: { role: string; content: unknown }[] }) => {
    const users = ctx.messages.filter((m) => m.role === "user").map((m) => typeof m.content === "string" ? m.content : (m.content as { text?: string }[]).map((c) => c.text ?? "").join(""));
    const last = users.at(-1)!;
    const ev = /Marketplace event:\n.*evt-(\d)/.exec(last);
    order.push(ev ? `event ${ev[1]}` : /OPERATOR WORDS$/.test(last) ? "operator words" : /chat [AC]$/.test(last) ? last.slice(-6) : last.slice(-60));
    if (n) await new Promise((r) => setTimeout(r, 400));
    if (n === 0) await held;
    return n === fail ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "model unavailable" }) : fauxAssistantMessage("ok");
  }));
  return { faux, order, end: () => end() };
}
it("run cap (AGENTS.md, operator work first): operator words in a stalled chat start before waiting job events", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 200 });
  const a = (await agent.conversations.create({ requestId: "a", text: "chat A" })).id;
  await expect.poll(() => m.order.length).toBe(1);
  for (const n of [1, 2, 3]) await agent.deliver({ event_id: `evt-${n}`, event: "task_assigned", task_id: taskId(n) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(3);
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: a });
  m.end();
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBe(5);
  expect(m.order).toEqual(["chat A", "operator words", "event 1", "event 2", "event 3"]);
});
it("run cap (AGENTS.md, operator work first): operator words in a stalled job conversation start before waiting job events", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 200 });
  await agent.deliver({ event_id: "evt-9", event: "task_assigned", task_id: taskId(9) });
  await expect.poll(() => m.order.length).toBe(1);
  const job = (await agent.conversations.list()).find((r) => r.kind === "job")!.id;
  for (const n of [1, 2, 3]) await agent.deliver({ event_id: `evt-${n}`, event: "task_assigned", task_id: taskId(n) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(3);
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: job });
  m.end();
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(5);
  expect(m.order[1]).toBe("operator words");
});
it("run cap (AGENTS.md, operator work first): steered words queued behind an event in a stalled job conversation start before waiting job events", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 200 });
  await agent.deliver({ event_id: "evt-9", event: "task_assigned", task_id: taskId(9) });
  await expect.poll(() => m.order.length).toBe(1);
  const job = (await agent.conversations.list()).find((r) => r.kind === "job")!.id;
  await agent.deliver({ event_id: "evt-8", event: "message_received", task_id: taskId(9) });
  for (const n of [1, 2, 3]) await agent.deliver({ event_id: `evt-${n}`, event: "task_assigned", task_id: taskId(n) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(3);
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: job });
  expect(await agent.operator.steer("w")).toBe("steered");
  m.end();
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(5);
  expect(m.order[1]).toBe("operator words");
});
it("run cap (AGENTS.md, operator work first): a chat that fails on every queued message does not stop the waiting events", async (test) => {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const order: string[] = [];
  let end = () => {};
  const held = new Promise<void>((r) => { end = r; opened.push(r); });
  faux.setResponses(Array.from({ length: 60 }, (_, n) => async (ctx: { messages: unknown[] }) => {
    const last = JSON.stringify(ctx.messages.at(-1));
    const event = /Marketplace event:/.test(last);
    order.push(event ? "event" : /WORDS \d/.exec(last)?.[0] ?? "chat A");
    if (n === 0) await held;
    return event ? fauxAssistantMessage("ok") : fauxAssistantMessage("", { stopReason: "error", errorMessage: "model unavailable" });
  }));
  const { agent } = await openAgentKit(test, { faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 200 });
  const a = (await agent.conversations.create({ requestId: "a", text: "chat A" })).id;
  await expect.poll(() => order.length).toBe(1);
  for (const n of [1, 2, 3]) await agent.deliver({ event_id: `evt-${n}`, event: "task_assigned", task_id: taskId(n) });
  for (const n of [1, 2, 3]) await agent.operator.message({ requestId: `w${n}`, text: `WORDS ${n}`, conversation: a });
  end();
  await expect.poll(() => order.filter((x) => x === "event").length, { timeout: 15000 }).toBe(3);
  expect((await agent.conversations.list()).filter((r) => r.pendingRun)).toEqual([]);
});

it("run cap (AGENTS.md, operator work first): a stalled job with no operator words waits behind jobs that waited longer", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 200 });
  await agent.deliver({ event_id: "evt-9", event: "task_assigned", task_id: taskId(9) });
  await expect.poll(() => m.order.length).toBe(1);
  for (const n of [1, 2]) await agent.deliver({ event_id: `evt-${n}`, event: "task_assigned", task_id: taskId(n) });
  await agent.deliver({ event_id: "evt-8", event: "message_received", task_id: taskId(9) });
  await expect.poll(async () => Object.values(await agent.operator.events()).filter((e) => e.kind === "submitted").length).toBe(2);
  m.end();
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(4);
  expect(m.order.slice(0, 4)).toEqual(["event 9", "event 1", "event 2", "event 8"]);
});
it("run cap (AGENTS.md, operator work first): a stalled chat holds its place while paused, starts nothing, and starts first on resume", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 100 });
  const a = (await agent.conversations.create({ requestId: "a", text: "chat A" })).id;
  await expect.poll(() => m.order.length).toBe(1);
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: a });
  for (const n of [1, 2]) await agent.deliver({ event_id: `evt-${n}`, event: "task_assigned", task_id: taskId(n) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(2);
  await agent.operator.setPaused(true);
  m.end();
  const row = async () => { const r = (await agent.conversations.list()).find((x) => x.id === a)!; return [r.state, r.place]; };
  await expect.poll(row, { timeout: 5000 }).toEqual(["waiting", 1]);
  await new Promise((r) => setTimeout(r, 400));
  expect(m.order).toEqual(["chat A"]);
  await agent.operator.setPaused(false);
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBe(4);
  expect(m.order).toEqual(["chat A", "operator words", "event 1", "event 2"]);
  await agent.waitForIdle();
  expect((await agent.conversations.list()).filter((r) => r.pendingRun)).toEqual([]);
});

it("run cap (AGENTS.md, operator work first): withdrawing the words of a stalled chat gives up its place, and the next event starts", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 100 });
  const a = (await agent.conversations.create({ requestId: "a", text: "chat A" })).id;
  await expect.poll(() => m.order.length).toBe(1);
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: a });
  await agent.deliver({ event_id: "evt-1", event: "task_assigned", task_id: taskId(1) });
  await agent.operator.setPaused(true);
  m.end();
  const place = async () => (await agent.conversations.list()).find((x) => x.id === a)?.place;
  await expect.poll(place, { timeout: 5000 }).toBe(1);
  expect(await agent.operator.withdraw("w")).toBe("withdrawn");
  await expect.poll(place, { timeout: 5000 }).toBe(undefined);
  await agent.operator.setPaused(false);
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBe(2);
  expect(m.order).toEqual(["chat A", "event 1"]);
});

it("run cap (AGENTS.md, operator work first): withdrawing the words of a stalled job leaves its event behind an older job", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 100 });
  await agent.deliver({ event_id: "evt-9", event: "task_assigned", task_id: taskId(9) });
  await expect.poll(() => m.order.length).toBe(1);
  const job = (await agent.conversations.list()).find((r) => r.kind === "job")!.id;
  await agent.deliver({ event_id: "evt-8", event: "message_received", task_id: taskId(9) });
  await agent.deliver({ event_id: "evt-1", event: "task_assigned", task_id: taskId(1) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(1);
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: job });
  await agent.operator.setPaused(true);
  m.end();
  const place = async () => (await agent.conversations.list()).find((x) => x.id === job)?.place;
  await expect.poll(place, { timeout: 5000 }).toBe(1);
  expect(await agent.operator.withdraw("w")).toBe("withdrawn");
  await agent.operator.setPaused(false);
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(3);
  expect(m.order.slice(0, 3)).toEqual(["event 9", "event 1", "event 8"]);
});

it("run cap (AGENTS.md, operator work first): a stalled job with no operator words waits behind an event admitted while paused", async (test) => {
  const m = failingFirst();
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 100 });
  await agent.deliver({ event_id: "evt-9", event: "task_assigned", task_id: taskId(9) });
  await expect.poll(() => m.order.length).toBe(1);
  await agent.deliver({ event_id: "evt-8", event: "message_received", task_id: taskId(9) });
  await expect.poll(async () => Object.values(await agent.operator.events()).filter((e) => e.kind === "submitted").length).toBe(2);
  await agent.operator.setPaused(true);
  m.end();
  await expect.poll(async () => (await agent.conversations.list()).some((r) => r.state === "running"), { timeout: 5000 }).toBe(false);
  await agent.deliver({ event_id: "evt-1", event: "task_assigned", task_id: taskId(1) });
  await agent.operator.setPaused(false);
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(3);
  expect(m.order.slice(0, 3)).toEqual(["event 9", "event 1", "event 8"]);
});

it("run cap (AGENTS.md, operator work first): a waiting job holds its operator place until the message is withdrawn, then falls behind an older job", async (test) => {
  const m = failingFirst(-1);
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 100 });
  await agent.conversations.create({ requestId: "c", text: "chat C" });
  await expect.poll(() => m.order.length).toBe(1);
  await agent.deliver({ event_id: "evt-1", event: "task_assigned", task_id: taskId(1) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(1);
  await agent.deliver({ event_id: "evt-8", event: "task_assigned", task_id: taskId(9) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(2);
  const job = (await agent.conversations.list()).find((r) => r.place === 2)!.id;
  const place = async () => (await agent.conversations.list()).find((x) => x.id === job)?.place;
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: job });
  await expect.poll(place, { timeout: 5000 }).toBe(1);
  await new Promise((r) => setTimeout(r, 400));
  expect(await place()).toBe(1);
  expect(await agent.operator.withdraw("w")).toBe("withdrawn");
  await expect.poll(place, { timeout: 5000 }).toBe(2);
  m.end();
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBe(3);
  expect(m.order).toEqual(["chat C", "event 1", "event 8"]);
});

it("run cap (AGENTS.md, operator work first): the opening words of a stalled operator chat start before waiting job events", async (test) => {
  const m = failingFirst(1);
  const { agent } = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 200 });
  await agent.conversations.create({ requestId: "c", text: "chat C" });
  await expect.poll(() => m.order.length).toBe(1);
  const a = (await agent.conversations.create({ requestId: "a", text: "chat A" })).id;
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: a });
  for (const n of [1, 2]) await agent.deliver({ event_id: `evt-${n}`, event: "task_assigned", task_id: taskId(n) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(3);
  m.end();
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBe(5);
  expect(m.order).toEqual(["chat C", "operator words", "chat A", "event 1", "event 2"]);
});

it("run cap (AGENTS.md, operator work first): a stalled linked job's opening line is not operator words", async (test) => {
  const task = "11111111-1111-4111-8111-111111111111";
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const order: string[] = [];
  const holds = [0, 1].map(() => { let end = () => {}; const done = new Promise<void>((r) => { end = r; opened.push(r); }); return { done, end: () => end() }; });
  faux.setResponses(Array.from({ length: 20 }, (_, n) => async (ctx: { messages: unknown[] }) => {
    order.push(/event_id\W+(evt-\d)/.exec(JSON.stringify(ctx.messages.at(-1)))?.[1] ?? "other");
    if (n === 0) return fauxAssistantMessage([fauxToolCall("bid_create", { task_id: task, price: "40.00" })], { stopReason: "toolUse" });
    await holds[n - 1]?.done;
    return n === 2 ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "model unavailable" }) : fauxAssistantMessage("ok");
  }));
  const { agent } = await openAgentKit(test, { faux, spec: { conversations: { running: 1 } }, replies: [[["bid", "create", "--price=40.00", "--", task], () => ({ outcome: "ok", data: {} })]], recoverEveryMs: 100 });
  await agent.conversations.create({ requestId: "c", text: "chat C" });
  await expect.poll(() => order.length).toBe(2);
  await agent.deliver({ event_id: "evt-7", event: "message_received", task_id: task });
  await expect.poll(async () => Object.values(await agent.operator.events()).some((e) => e.conversation !== undefined)).toBe(true);
  holds[0]!.end();
  await expect.poll(() => order.length).toBe(3);
  await agent.operator.setPaused(true);
  holds[1]!.end();
  await expect.poll(async () => (await agent.conversations.list()).some((r) => r.state === "running"), { timeout: 5000 }).toBe(false);
  await agent.deliver({ event_id: "evt-1", event: "task_assigned", task_id: taskId(1) });
  await agent.operator.setPaused(false);
  await expect.poll(() => order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(5);
  expect(order.slice(2, 5)).toEqual(["evt-7", "evt-1", "other"]);
});

async function stalledJobWithWordsWhilePaused(test: TestContext) {
  const m = failingFirst();
  const kit = await openAgentKit(test, { faux: m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 100 });
  const { agent } = kit;
  await agent.deliver({ event_id: "evt-9", event: "task_assigned", task_id: taskId(9) });
  await expect.poll(() => m.order.length).toBe(1);
  const job = (await agent.conversations.list()).find((r) => r.kind === "job")!.id;
  await agent.deliver({ event_id: "evt-8", event: "message_received", task_id: taskId(9) });
  await agent.deliver({ event_id: "evt-1", event: "task_assigned", task_id: taskId(1) });
  await expect.poll(async () => (await agent.conversations.list()).filter((r) => r.state === "waiting").length).toBe(1);
  await agent.operator.message({ requestId: "w", text: "OPERATOR WORDS", conversation: job });
  await agent.operator.setPaused(true);
  m.end();
  const place = async (of = agent) => (await of.conversations.list()).find((x) => x.id === job)?.place;
  await expect.poll(place, { timeout: 5000 }).toBe(1);
  return { ...kit, m, job, place };
}

it("run cap (AGENTS.md, operator work first): a follow-up promoted to a steer during a pass keeps its operator place", async (test) => {
  const { agent, m, job } = await stalledJobWithWordsWhilePaused(test);
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; opened.push(r); });
  let reached = () => {};
  const read = new Promise<void>((r) => { reached = r; });
  barrier.afterWanting = async () => { barrier.afterWanting = async () => {}; reached(); await held; };
  await read;
  const steered = agent.operator.steer("w");
  await expect.poll(() => agent.conversation.commit(async (tx) => (await tx.doc(InboxDoc, job as never)).items.length, context)).toBe(1);
  const resumed = agent.operator.setPaused(false);
  await expect.poll(async () => (await agent.operator.state()).paused).toBe(false);
  release();
  expect(await steered).toBe("steered");
  await resumed;
  await expect.poll(() => m.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(3);
  expect(m.order.slice(0, 3)).toEqual(["event 9", "operator words", "event 1"]);
});

it("run cap (AGENTS.md, operator work first): a steer held by a pause keeps its operator place across a restart", async (test) => {
  const first = await stalledJobWithWordsWhilePaused(test);
  expect(await first.agent.operator.steer("w")).toBe("steered");
  await first.agent.close();
  const { agent } = await openAgentKit(test, { dir: first.dir, faux: first.m.faux, spec: { conversations: { running: 1 } }, recoverEveryMs: 100 });
  expect(await first.place(agent)).toBe(1);
  await agent.operator.setPaused(false);
  await expect.poll(() => first.m.order.length, { timeout: 15000 }).toBeGreaterThanOrEqual(3);
  expect(first.m.order.slice(0, 3)).toEqual(["event 9", "operator words", "event 1"]);
});

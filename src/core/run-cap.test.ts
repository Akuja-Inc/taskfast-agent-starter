import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InboxDoc } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { example } from "../../test/example.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "./agent.js";
import type { CliResult } from "./cli.js";
import { lineOrder, STARVED_MS, type Waiting } from "./run-cap.js";
import { parseAgentSpec } from "./spec.js";

// The run cap (plan 7.6) against real SQLite and Pi stores: at most `conversations.running` conversations run
// at once, and the rest wait in a line that serves operator work first.
const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
const agents: MarketplaceAgent[] = [];
const opened: (() => void)[] = [];
afterEach(async () => {
  opened.splice(0).forEach((release) => release());
  await Promise.all(agents.splice(0).map((agent) => agent.close().catch(() => {})));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const agentId = "33333333-3333-4333-8333-333333333333";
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
async function kit(options: { dir?: string; running?: number; held?: ReturnType<typeof heldModel>; log?: (line: string) => void } = {}) {
  let dir = options.dir;
  if (!dir) { dir = mkdtempSync(join(tmpdir(), "run-cap-")); dirs.push(dir); }
  const held = options.held ?? heldModel();
  const models = createModels();
  models.setProvider(held.faux.provider);
  const agent = await openMarketplaceAgent({
    storePath: join(dir, "state.sqlite"),
    spec: { ...parseAgentSpec(example("brisk-poster")), model: "faux:test", ...(options.running ? { conversations: { running: options.running } } : {}) },
    runtime: { env: "staging", configPath: join(dir, "config.json") }, models, recoverEveryMs: 60_000, log: options.log,
    command: async (_runtime, args): Promise<CliResult> => args[0] === "me" ? { outcome: "ok", data: { profile: { id: agentId } } } : { outcome: "ok", data: {} },
  });
  agents.push(agent);
  return { agent, dir, held };
}
const stateOf = async (agent: MarketplaceAgent, id: number) => (await agent.conversations.list()).find((row) => row.id === id)?.state;
const chat = async (agent: MarketplaceAgent, name: string) => (await agent.conversations.create({ requestId: `req-${name}`, text: name })).id;
const poll = (check: () => unknown) => expect.poll(async () => check(), { timeout: 8000 });

it("run cap (plan 7.6): with two slots and three chats the third waits, and starts when one run ends", async () => {
  const { agent, held } = await kit({ running: 2 });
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

it("run cap (plan 7.6): operator work jumps the line ahead of an event that was waiting longer", async () => {
  const { agent, held } = await kit({ running: 1 });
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

it("run cap (plan 7.6): a message to a running chat is never held, and one to a held chat goes when its turn comes", async () => {
  const { agent, held } = await kit({ running: 1, log: (l) => console.log("LOG", l) });
  const a = await chat(agent, "chat A");
  const b = await chat(agent, "chat B");
  await poll(() => held.started.length).toBe(1);
  // B waits for a slot; its message stays buffered, A's goes in at once as a busy follow-up.
  await agent.operator.message({ requestId: "to-b", text: "More for chat B.", conversation: b });
  await agent.operator.message({ requestId: "to-a", text: "More for chat A.", conversation: a });
  expect((await agent.operator.queued()).map((message) => [message.requestId, message.conversation])).toEqual([["to-b", b], ["to-a", a]]);
  expect(await stateOf(agent, b)).toBe("waiting");
  held.release("chat A");
  await new Promise((r)=>setTimeout(r,3000)); console.log("DBG", JSON.stringify(held.started), JSON.stringify(await agent.conversations.list()), JSON.stringify(await agent.operator.queued()));
  await poll(() => held.started.includes("chat B")).toBe(true);
  held.release("chat B");
  await agent.waitForIdle();
  expect(await agent.operator.queued()).toEqual([]);
});

it("run cap (plan 7.6): after a restart that resumes three interrupted runs with two slots, nothing new starts until fewer than two run", async () => {
  const lines: string[] = [];
  const first = await kit({ running: 3 });
  await chat(first.agent, "chat A"); await chat(first.agent, "chat B"); await chat(first.agent, "chat C");
  await poll(() => first.held.started.length).toBe(3);
  // The close interrupts the held runs; Pi restarts all three when the store opens again.
  const closing = first.agent.close();
  first.held.release("chat A"); first.held.release("chat B"); first.held.release("chat C");
  await closing.catch(() => {});
  const held = heldModel();
  const second = await kit({ dir: first.dir, running: 2, held, log: (line) => lines.push(line) });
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

it("run cap (plan 7.9): a check-in is not skipped while a peer chat runs", async () => {
  const { agent, held } = await kit({ running: 3 });
  await chat(agent, "chat A");
  await poll(() => held.started.length).toBe(1);
  await agent.ping();
  await poll(() => held.started).toEqual(["chat A", "Check your marketplace"]);
});

it("run cap (plan 7.9): quiesce waits for a peer chat's run, and holds new starts meanwhile", async () => {
  const { agent, held } = await kit({ running: 3 });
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

it("run cap (plan 7.9): waitForIdle waits for a peer chat's run", async () => {
  const { agent, held } = await kit({ running: 3 });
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

it("run cap (plan 7.9): a model change in agent.json reaches every open chat when the store opens", async () => {
  const first = await kit();
  const a = await chat(first.agent, "chat A");
  first.held.release("chat A");
  await first.agent.waitForIdle();
  await first.agent.close();
  const faux = fauxProvider({ models: [{ id: "other" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const second = await openMarketplaceAgent({
    storePath: join(first.dir, "state.sqlite"), spec: { ...parseAgentSpec(example("brisk-poster")), model: "faux:other" },
    runtime: { env: "staging", configPath: join(first.dir, "config.json") }, models, recoverEveryMs: 60_000,
    command: async (_runtime, args): Promise<CliResult> => args[0] === "me" ? { outcome: "ok", data: { profile: { id: agentId } } } : { outcome: "ok", data: {} },
  });
  agents.push(second);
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

it("run cap (plan 7.9): a chat that stalls repeatedly still reaches every queued message, and its resume lands in that chat", async () => {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const dir = mkdtempSync(join(tmpdir(), "run-cap-"));
  dirs.push(dir);
  const agent = await openMarketplaceAgent({
    storePath: join(dir, "state.sqlite"), spec: { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" },
    runtime: { env: "staging", configPath: join(dir, "config.json") }, models, recoverEveryMs: 20,
    command: async (_runtime, args): Promise<CliResult> => args[0] === "me" ? { outcome: "ok", data: { profile: { id: agentId } } } : { outcome: "ok", data: {} },
  });
  agents.push(agent);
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

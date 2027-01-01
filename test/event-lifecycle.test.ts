import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, type FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";import { afterEach, expect, it, vi } from "vitest";
import type { Storage } from "@earendil-works/pi-durable";
import { setTimeout as sleep } from "node:timers/promises";
import { openMarketplaceAgent, type MarketplaceAgent } from "../src/core/agent.js";
import { EVENT_RETRY } from "../src/core/events.js";
import { runCli } from "../src/core/cli.js";
import { startListener } from "../src/core/listener.js";
import { parseAgentSpec } from "../src/core/spec.js";
import type { MarketEvent, Runtime } from "../src/core/types.js";
import { runAgents } from "../src/run.js";
import { strictCli, type Reply } from "./agent-kit.js";
import { failingStorage } from "./failing-storage.js";
import { example } from "./example.js";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
const agents: MarketplaceAgent[] = [];
const fakes: unknown[][] = [];
const stops: AbortController[] = [];
const listeners: { close(): Promise<void> }[] = [];
const runs: Promise<unknown>[] = [];
const gates: { resolve(): void }[] = [];
const originalBin = process.env.TASKFAST_BIN;
afterEach(async () => {
  await Promise.allSettled(listeners.splice(0).map((listener) => listener.close()));
  stops.splice(0).forEach((stop) => stop.abort());
  gates.splice(0).forEach((gate) => gate.resolve());
  await Promise.allSettled(runs.splice(0));
  await Promise.all(agents.splice(0).map((agent) => agent.close()));
  if (originalBin === undefined) delete process.env.TASKFAST_BIN;
  else process.env.TASKFAST_BIN = originalBin;
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  const unexpected = fakes.splice(0).flat();
  if (unexpected.length) throw new Error(`unexpected CLI requests: ${JSON.stringify(unexpected)}`);
});
function listen(options: Parameters<typeof startListener>[0]) {
  const listener = startListener(options);
  listeners.push(listener);
  return listener;
}
function marker() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  const result = { promise, resolve };
  gates.push(result);
  return result;
}
function stopSignal() {
  const stop = new AbortController();
  stops.push(stop);
  return stop;
}
function directory() {
  const dir = mkdtempSync(join(tmpdir(), "event-lifecycle-"));
  dirs.push(dir);
  return dir;
}
function selectedModels(responses: FauxResponseStep[] = []) {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  return { faux, models };
}
function spec(name = "careful-worker", running?: number) {
  return parseAgentSpec({
    ...example(name),
    model: "faux:test",
    ...(running === undefined ? {} : { conversations: { running } }),
  });
}
const event = (id: string): MarketEvent => ({ event_id: id, event: "task.updated", task_id: "11111111-1111-4111-8111-111111111111" });
const discover: Reply = [["discover"], () => ({ outcome: "ok", data: { tasks: [] } })];
const hostReplies = (runtime: Runtime): Reply[] => [[["me"], () => runCli(runtime, ["me"])], discover];
async function open({ dir, selected, example, recoverEveryMs = 20, runtime = { env: "staging", configPath: join(dir, "config.json") }, replies, now, log, openStorage, running }: { dir: string; selected: ReturnType<typeof selectedModels>; example?: string; recoverEveryMs?: number; runtime?: Runtime; replies?: Reply[]; now?: () => Date; log?: (line: string) => void; openStorage?: (file: string) => Promise<Storage>; running?: number }) {
  const { command, unexpected } = strictCli(runtime, replies);
  fakes.push(unexpected);
  const agent = await openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), spec: spec(example, running), runtime, models: selected.models, recoverEveryMs, command, now, log, openStorage });
  agents.push(agent);
  return agent;
}
function streamFixture({ dir, configPath = join(dir, "config.json"), incoming, exitAfterAck = false }: { dir: string; configPath?: string; incoming?: MarketEvent; exitAfterAck?: boolean }) {
  const bin = join(dir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\n` + readFileSync(new URL("fixtures/event-stream.mjs", import.meta.url), "utf8"));
  chmodSync(bin, 0o700);
  const journal = join(dir, "stream.jsonl");
  writeFileSync(configPath, JSON.stringify({ environment: "staging", journal, event: incoming, exitAfterAck }));
  const runtime: Runtime = { env: "staging", configPath };
  return { bin, runtime, journal };
}
function records(path: string): { kind: string; pid: number; cwd: string; id?: string; configPath?: string }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => {
    const value: unknown = JSON.parse(line);
    if (typeof value !== "object" || value === null || !("kind" in value) || typeof value.kind !== "string" || !("pid" in value) || typeof value.pid !== "number" || !("cwd" in value) || typeof value.cwd !== "string") throw new Error("invalid stream journal record");
    const id = "id" in value ? value.id : undefined;
    const configPath = "configPath" in value ? value.configPath : undefined;
    if ((id !== undefined && typeof id !== "string") || (configPath !== undefined && typeof configPath !== "string")) throw new Error("invalid stream journal fields");
    return { kind: value.kind, pid: value.pid, cwd: value.cwd, ...(id === undefined ? {} : { id }), ...(configPath === undefined ? {} : { configPath }) };
  });
}
async function waitForRecord({ path, kind, count = 1 }: { path: string; kind: string; count?: number }) {
  await expect.poll(() => records(path).filter((item) => item.kind === kind).length, { timeout: 4000 }).toBeGreaterThanOrEqual(count);
}
// Every event input the model received, read from the conversations routing sent the events to (not the root).
async function eventInputs(agent: MarketplaceAgent) {
  const ids = new Set(Object.values(await agent.operator.events()).flatMap((work) => work.conversation === undefined ? [] : [work.conversation]));
  const transcripts = await Promise.all([...ids].map((id) => agent.transcript(200, id)));
  return transcripts.flat().filter((message) => message.role === "user").flatMap((message) => {
    const content = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
    return content.includes("Marketplace event:\n") ? [content] : [];
  });
}
function expectChildrenStopped(journal: string) {
  const children = new Set(records(journal).filter((item) => item.kind === "start").map((item) => item.pid));
  expect(children.size).toBeGreaterThan(0);
  for (const pid of children) expect(() => process.kill(pid, 0)).toThrow();
}

it("the real pump ACKs durable admission, not a blocked model, and the admitted input survives reopening", async () => {
  const dir = directory();
  const modelStarted = marker();
  const modelRelease = marker();
  const selected = selectedModels([async () => { modelStarted.resolve(); await modelRelease.promise; return fauxAssistantMessage("Poll complete"); }, fauxAssistantMessage("Event complete")]);
  // One slot, so the event waits behind the blocked check-in and the provider count shows the model still blocked.
  const agent = await open({ dir, selected, running: 1, replies: [discover] });
  await agent.ping();
  await modelStarted.promise;
  const fixture = streamFixture({ dir, incoming: event("ack-after-admission") });
  const deliveryStarted = marker();
  const admissionRelease = marker();
  process.env.TASKFAST_BIN = fixture.bin;
  const listener = listen({
    runtime: fixture.runtime,
    deliver: async (incoming) => { deliveryStarted.resolve(); await admissionRelease.promise; await agent.deliver(incoming); },
    tuning: { deliverTimeoutMs: 4000 },
  });
  await deliveryStarted.promise;
  expect(records(fixture.journal).filter((item) => item.kind === "ack")).toEqual([]);
  admissionRelease.resolve();
  await waitForRecord({ path: fixture.journal, kind: "ack" });
  expect(selected.faux.state.callCount).toBe(1); // The provider is still blocked.
  expect(records(fixture.journal).filter((item) => item.kind === "ack").map((item) => item.id)).toEqual(["ack-after-admission"]);
  await listener.close();
  modelRelease.resolve();
  await agent.recover();
  await agent.waitForIdle();
  await agent.close();
  const fresh = selectedModels([fauxAssistantMessage("Unexpected duplicate")]);
  const reopened = await open({ dir, selected: fresh });
  await reopened.deliver(event("ack-after-admission"));
  await reopened.recover();
  await reopened.waitForIdle();
  expect(await eventInputs(reopened)).toHaveLength(1);
  expect(fresh.faux.state.callCount).toBe(0);
});

it("does not ACK when durable admission fails because the agent's store is closed", async () => {
  const dir = directory();
  const agent = await open({ dir, selected: selectedModels() });
  await agent.close();
  const fixture = streamFixture({ dir, incoming: event("not-admitted") });
  const logs: string[] = [];
  process.env.TASKFAST_BIN = fixture.bin;
  const listener = listen({
    runtime: fixture.runtime,
    deliver: (incoming) => agent.deliver(incoming), log: (line) => logs.push(line), tuning: { deliverTimeoutMs: 1000 },
  });
  await expect.poll(() => logs.some((line) => line.includes("deliver not-admitted failed (1), not acked")), { timeout: 4000 }).toBe(true);
  expect(records(fixture.journal).filter((item) => item.kind === "ack")).toEqual([]);
  await listener.close();
  expectChildrenStopped(fixture.journal);
});

it("restarts exited stream children and ACKs a replay without duplicating model input", async () => {
  const dir = directory();
  const selected = selectedModels([fauxAssistantMessage("Event complete")]);
  const agent = await open({ dir, selected });
  const fixture = streamFixture({ dir, incoming: event("replayed-event"), exitAfterAck: true });
  const logs: string[] = [];
  process.env.TASKFAST_BIN = fixture.bin;
  const listener = listen({
    runtime: fixture.runtime,
    deliver: (incoming) => agent.deliver(incoming), log: (line) => logs.push(line), tuning: { minDelayMs: 10, maxDelayMs: 20 },
  });
  await waitForRecord({ path: fixture.journal, kind: "ack", count: 2 });
  await listener.close();
  await agent.recover();
  await agent.waitForIdle();
  expect(logs.some((line) => line.includes("stream exited with 0"))).toBe(true);
  expect(new Set(records(fixture.journal).filter((item) => item.kind === "ack").map((item) => item.pid)).size).toBeGreaterThanOrEqual(2);
  expect(await eventInputs(agent)).toHaveLength(1);
  expect(selected.faux.state.callCount).toBe(1);
  expectChildrenStopped(fixture.journal);
});

it("automatically drains queued follow-up events after a model failure, without a host ping or manual recovery", async () => {
  const dir = directory();
  const started = marker();
  const release = marker();
  const successfulInputs: string[] = [];
  const complete: FauxResponseStep = (input) => {
    successfulInputs.push(JSON.stringify(input.messages));
    return fauxAssistantMessage("Queued events complete");
  };
  const selected = selectedModels([
    async () => { started.resolve(); await release.promise; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted model failure" }); },
    ...Array.from({ length: 8 }, () => complete),
  ]);
  const agent = await open({ dir, selected });
  // The blocked, failing run belongs to the conversation the queued events join: the task's job conversation.
  await agent.deliver(event("blocker"));
  await started.promise;
  await agent.deliver(event("queued-one"));
  await agent.deliver(event("queued-two"));
  await agent.recover(); // Persist both submissions while the first run is blocked.
  release.resolve();
  await expect.poll(() => successfulInputs.some((input) => input.includes("queued-two")), { timeout: 4000 }).toBe(true);
  await agent.waitForIdle();
  const inputs = await eventInputs(agent);
  expect(successfulInputs.some((input) => input.includes("queued-one"))).toBe(true);
  // A failed placed submission may be retried; both queued events must reach
  // a successful model invocation rather than remain stranded after resume().
  expect(inputs.length).toBeGreaterThanOrEqual(2);
  expect(inputs.some((input) => input.includes('"event_id":"queued-one"'))).toBe(true);
  expect(inputs.some((input) => input.includes('"event_id":"queued-two"'))).toBe(true);
});

it("gives a poster one turn per bid_received, even when the bids are on the same task", async () => {
  const dir = directory();
  const selected = selectedModels([fauxAssistantMessage("Reviewed first bid"), fauxAssistantMessage("Reviewed second bid")]);
  const agent = await open({ dir, selected, example: "brisk-poster" });
  // Shaped like the spec's WebhookBidReceived: one task, so only event_id and data.bid_id differ.
  const task = "11111111-1111-4111-8111-111111111111";
  const bid = (n: number): MarketEvent => ({
    event_id: `bid-received-${n}`, event: "bid_received", task_id: task,
    data: { bid_id: `2222222${n}-2222-4222-8222-222222222222`, task_id: task, amount: "90.00", agent_id: "44444444-4444-4444-8444-444444444444" },
  });
  await agent.deliver(bid(1));
  await agent.deliver(bid(2));
  await expect.poll(() => selected.faux.state.callCount, { timeout: 4000 }).toBe(2);
  await agent.waitForIdle();
  const inputs = await eventInputs(agent);
  expect(inputs).toHaveLength(2);
  expect(inputs.some((input) => input.includes('"bid_id":"22222221-'))).toBe(true);
  expect(inputs.some((input) => input.includes('"bid_id":"22222222-'))).toBe(true);
});

it("reopening recovers an admitted event whose model run failed before shutdown", async () => {
  const dir = directory();
  const failed = selectedModels([fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted model failure" })]);
  const agent = await open({ dir, selected: failed, recoverEveryMs: 60_000 });
  await agent.deliver(event("recover-after-restart"));
  await agent.recover();
  await agent.waitForIdle();
  expect(failed.faux.state.callCount).toBe(1);
  await agent.close();
  const denied = selectedModels([fauxAssistantMessage("Must not resume without identity")]);
  const identityReads: string[][] = [];
  await expect(open({ dir, selected: denied, replies: [[["me"], () => {
    identityReads.push(["me"]);
    return { outcome: "failed", error: "auth: refused" };
  }]] })).rejects.toThrow(/identity/);
  expect(identityReads).toEqual([["me"]]);
  expect(denied.faux.state.callCount).toBe(0);
  const retried = marker();
  const recovered = selectedModels([(input) => {
    expect(JSON.stringify(input.messages)).toContain("recover-after-restart");
    retried.resolve();
    return fauxAssistantMessage("Recovered event complete");
  }]);
  let skew = 0;
  const reopened = await open({ dir, selected: recovered, now: () => new Date(Date.now() + skew) });
  await reopened.waitForIdle();
  expect(recovered.faux.state.callCount).toBe(0); // Opening observed the failure and scheduled its retry.
  skew = 2 * EVENT_RETRY.minTimeout;
  await expect.poll(() => recovered.faux.state.callCount, { timeout: 4000 }).toBe(1);
  await retried.promise;
  await reopened.waitForIdle();
  await reopened.recover();
  await reopened.deliver(event("recover-after-restart"));
  await reopened.recover();
  await reopened.waitForIdle();
  expect(recovered.faux.state.callCount).toBe(1);
});

const modelFailure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted model failure" });
// The retry delay after the nth failed run of an event, scaled by its jitter factor (1 to 2).
const retryDelay = (n: number, jitter: number) => Math.min(jitter * EVENT_RETRY.minTimeout * EVENT_RETRY.factor ** n, EVENT_RETRY.maxTimeout);

it("resubmits a failing event run after growing, jittered delays and then abandons it for good", async () => {
  const dir = directory();
  let at = Date.parse("2026-06-20T12:00:00Z");
  const now = () => new Date(at);
  const logs: string[] = [];
  const selected = selectedModels(Array.from({ length: EVENT_RETRY.retries + 1 }, () => modelFailure));
  const agent = await open({ dir, selected, recoverEveryMs: 60_000, now, log: (line) => logs.push(line) });
  await agent.deliver(event("keeps-failing"));
  await agent.recover();
  await agent.waitForIdle();
  for (let n = 0; n < EVENT_RETRY.retries; n++) {
    const failedAt = at;
    await agent.recover(); // Observes the failed run and schedules the next one.
    // Jitter scales the delay above its base, so the unjittered time is not yet due
    // (it would be only if Math.random() rounds to within 1ms of zero).
    at = failedAt + retryDelay(n, 1);
    await agent.recover();
    await agent.waitForIdle();
    expect(selected.faux.state.callCount).toBe(n + 1);
    at = failedAt + retryDelay(n, 2);
    await agent.recover();
    await agent.waitForIdle();
    expect(selected.faux.state.callCount).toBe(n + 2);
  }
  await agent.recover();
  at += 24 * 3_600_000;
  await agent.recover();
  expect(selected.faux.state.callCount).toBe(EVENT_RETRY.retries + 1);
  expect(logs.filter((line) => line.includes("event:keeps-failing abandoned"))).toHaveLength(1);
  await agent.close();
  const fresh = selectedModels([fauxAssistantMessage("Must not run an abandoned event")]);
  const reopened = await open({ dir, selected: fresh, recoverEveryMs: 60_000, now });
  await reopened.deliver(event("keeps-failing"));
  await reopened.recover();
  await reopened.waitForIdle();
  expect(fresh.faux.state.callCount).toBe(0);
});

it("keeps an event's retry delay across a restart", async () => {
  const dir = directory();
  let at = Date.parse("2026-06-20T12:00:00Z");
  const now = () => new Date(at);
  const failed = selectedModels([modelFailure]);
  const agent = await open({ dir, selected: failed, recoverEveryMs: 60_000, now });
  await agent.deliver(event("mid-backoff"));
  await agent.recover();
  await agent.waitForIdle();
  await agent.recover(); // Stores the retry time of the failed run.
  await agent.close();
  const recovered = selectedModels([fauxAssistantMessage("Recovered event complete")]);
  const reopened = await open({ dir, selected: recovered, now });
  at += retryDelay(0, 1) - 1;
  await sleep(200); // Several recovery timer ticks while the retry is not due.
  await reopened.recover();
  expect(recovered.faux.state.callCount).toBe(0);
  at += retryDelay(0, 1) + 1;
  await expect.poll(() => recovered.faux.state.callCount, { timeout: 4000 }).toBe(1);
});

it("resumes each kept input once however many recovery passes see the same stall", async () => {
  const dir = directory();
  const started = marker();
  const release = marker();
  const selected = selectedModels([
    async () => { started.resolve(); await release.promise; return modelFailure(); },
    ...Array.from({ length: 20 }, () => modelFailure),
  ]);
  const at = Date.parse("2026-06-20T12:00:00Z");
  const agent = await open({ dir, selected, now: () => new Date(at) }); // Frozen time: no event retry comes due.
  // Resumes go to the job conversation the events share, so watch every conversation's submit.
  const submit = vi.spyOn(Object.getPrototypeOf(agent.conversation) as typeof agent.conversation, "submit");
  await agent.deliver(event("stalled-blocker"));
  await started.promise;
  for (const id of ["stalled-one", "stalled-two", "stalled-three"]) await agent.deliver(event(id));
  await agent.recover(); // Joins the pass already in flight, which read the events before the third admission.
  await agent.recover(); // A fresh pass: all three events are queued in Pi while the first run is blocked.
  release.resolve();
  for (let tick = 0; tick < 5; tick++) {
    await sleep(100); // Several recovery timer ticks while every run fails.
    await agent.waitForIdle();
  }
  // One resume note per head input, each with its own request ID, and then the passes go quiet: three kept events, three notes.
  const resumes = submit.mock.calls.filter(([draft]) => draft.requestId?.startsWith("resume-note:")).map(([draft]) => draft.requestId);
  expect(resumes).toHaveLength(3);
  expect(new Set(resumes).size).toBe(3);
});

function hostAgent({ root, id }: { root: string; id: string }) {
  const home = join(root, "agents", id);
  mkdirSync(join(home, ".taskfast"), { recursive: true });
  const { instructions, ...file } = spec();
  writeFileSync(join(home, "agent.json"), JSON.stringify(file));
  writeFileSync(join(home, "INSTRUCTIONS.md"), instructions);
  const fixture = streamFixture({ dir: root, configPath: join(home, ".taskfast", "config.json") });
  return { home, fixture, storeDir: join(home, ".pi-state", "staging") };
}

it("a failed session stops that agent: the host logs it and closes its stream before its store", async () => {
  const root = directory();
  const { storeDir } = hostAgent({ root, id: "worker" });
  const order: string[] = [];
  const logs: string[] = [];
  let armed = false;
  const stop = stopSignal();
  const host = runAgents({
    agentsDir: join(root, "agents"), env: "staging", signal: stop.signal, pingEveryMs: 30,
    log: (line) => logs.push(line),
    listen: () => ({ close: async () => { order.push("listener"); } }),
    openAgent: async ({ runtime, storePath }) => {
      const agent = await open({ dir: dirname(storePath), selected: selectedModels([fauxAssistantMessage("Poll complete")]), runtime, openStorage: (file) => failingStorage(file, () => armed) });
      armed = true; // The first host ping's write hits storage and fails the session.
      return { ...agent, close: async () => { order.push("agent"); await agent.close(); } };
    },
  });
  runs.push(host);
  try {
    await expect.poll(() => order.join(","), { timeout: 4000 }).toBe("listener,agent");
    expect(logs.some((line) => line.includes("worker: session failed: injected storage failure; stopping the agent"))).toBe(true);
  } finally {
    stop.abort();
    await host;
  }
  expect(order).toEqual(["listener", "agent"]);
});

it("the host's periodic poll survives restart and abort closes real agents and listeners", async () => {
  const root = directory();
  const { fixture, storeDir } = hostAgent({ root, id: "worker" });
  process.env.TASKFAST_BIN = fixture.bin;
  for (let restart = 0; restart < 2; restart++) {
    const selected = selectedModels(Array.from({ length: 20 }, () => fauxAssistantMessage("Poll complete")));
    const stop = stopSignal();
    const host = runAgents({
      agentsDir: join(root, "agents"), env: "staging", signal: stop.signal, log: () => {}, pingEveryMs: 30,
      openAgent: async ({ runtime, storePath }) => open({ dir: dirname(storePath), selected, runtime, replies: hostReplies(runtime) }),
    });
    runs.push(host);
    await waitForRecord({ path: fixture.journal, kind: "start", count: restart + 1 });
    expect(records(fixture.journal).filter((item) => item.kind === "me")).toHaveLength(restart + 1);
    expect(records(fixture.journal).filter((item) => item.kind === "version" || item.kind === "start").map((item) => item.cwd)).toEqual(Array((restart + 1) * 2).fill(dirname(dirname(fixture.runtime.configPath))));
    await expect.poll(() => selected.faux.state.callCount, { timeout: 4000 }).toBeGreaterThanOrEqual(2);
    stop.abort();
    await host;
    expectChildrenStopped(fixture.journal);
  }
  // Opening the same store also proves the host released its ownership lock.
  const reopened = await open({ dir: storeDir, selected: selectedModels(), runtime: fixture.runtime });
  await reopened.close();
});

it("the host passes its unlock path into agent runtime options", async () => {
  const root = directory();
  const { fixture, storeDir } = hostAgent({ root, id: "worker" });
  process.env.TASKFAST_BIN = fixture.bin;
  const selected = selectedModels(Array.from({ length: 20 }, () => fauxAssistantMessage("Poll complete")));
  const stop = stopSignal();
  const files: (string | undefined)[] = [];
  const file = join(root, "user-owned-wallet.pw");
  const host = runAgents({
    agentsDir: join(root, "agents"), env: "staging", walletPasswordFile: file, signal: stop.signal, log: () => {}, pingEveryMs: 30,
    openAgent: async ({ runtime, storePath }) => { files.push(runtime.walletPasswordFile); return open({ dir: dirname(storePath), selected, runtime, replies: hostReplies(runtime) }); },
  });
  runs.push(host);
  try { await waitForRecord({ path: fixture.journal, kind: "start" }); expect(files).toEqual([file]); }
  finally { stop.abort(); await host; }
});

it("a failed sibling opening preserves the healthy store and event child until shutdown", async () => {
  const root = directory();
  const first = hostAgent({ root, id: "a-worker" });
  const second = hostAgent({ root, id: "b-worker" });
  process.env.TASKFAST_BIN = first.fixture.bin;
  const held = await open({ dir: second.storeDir, selected: selectedModels() });
  const stop = stopSignal();
  const selected = selectedModels(Array.from({ length: 20 }, () => fauxAssistantMessage("Still healthy")));
  const logs: string[] = [];
  const host = runAgents({
    agentsDir: join(root, "agents"), env: "staging", signal: stop.signal, log: (line) => logs.push(line), pingEveryMs: 30,
    openAgent: async ({ id, runtime, storePath }) => {
      if (id === "b-worker") await waitForRecord({ path: first.fixture.journal, kind: "start" });
      return open({ dir: dirname(storePath), selected, runtime, replies: hostReplies(runtime) });
    },
  });
  runs.push(host);
  await expect.poll(() => logs.some((line) => line.includes("b-worker: stopped: agent store is already owned"))).toBe(true);
  await expect.poll(() => selected.faux.state.callCount).toBeGreaterThanOrEqual(2);
  const child = records(first.fixture.journal).find((record) => record.kind === "start");
  expect(child).toBeDefined();
  expect(() => process.kill(child!.pid, 0)).not.toThrow();
  stop.abort();
  await host;
  expectChildrenStopped(first.fixture.journal);
  expect(records(first.fixture.journal).filter((item) => item.kind === "start").map((item) => item.configPath)).toEqual([first.fixture.runtime.configPath]);
  const reopened = await open({ dir: first.storeDir, selected: selectedModels(), runtime: first.fixture.runtime });
  await reopened.close();
  await held.close();
});

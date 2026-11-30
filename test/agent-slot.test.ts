import { expect, it } from "vitest";
import { AgentSlot, type AgentItem, type SlotHost } from "../src/agent-slot.js";
import type { CapabilityActivation } from "../src/capability-types.js";
import { CleanupError } from "../src/core/cleanup-error.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { example } from "./example.js";
import { stubAgent } from "./agent-stub.js";

const spec = parseAgentSpec(example("careful-worker"));
const gate = () => { let release = () => {}; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; };
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

// A host whose openers, closers and sleeps the test controls. Everything is logged in order.
function fixture(over: Partial<SlotHost> & { open?: SlotHost["open"] } = {}) {
  const log: string[] = [];
  const lines: string[] = [];
  const state = { ended: false, opened: 0, sleeps: [] as { ms: number; wake(): void }[] };
  let n = 0;
  const host: SlotHost = {
    ended: () => state.ended, log: (line) => lines.push(line),
    load: (id): AgentItem => ({ id, agentDir: "/x", spec, specPath: "/x/agent.json", instructionsPath: "/x/INSTRUCTIONS.md", storePath: "/x/state.sqlite", runtime: { env: "local", configPath: "/x/.taskfast/config.json" } }),
    selectConfig: () => {}, recover: () => {},
    open: async () => { const id = ++n; log.push(`open ${id}`); return stubAgent({ close: async () => { log.push(`close ${id}`); }, ping: async () => { log.push(`ping ${id}`); } }); },
    listen: () => ({ close: async () => { log.push("listener close"); } }),
    closeStreams: async () => { log.push("console streams close"); },
    factSource: () => ({ run: async () => ({ outcome: "failed" }), unlockFile: () => undefined, pollIntervalMs: 1_000, deadLetterPath: "/nonexistent" }),
    pollIntervalMs: () => 1_000,
    sleep: (ms, signal) => new Promise<void>((resolve) => { const wake = () => resolve(); state.sleeps.push({ ms, wake }); signal.addEventListener("abort", wake, { once: true }); }),
    opened: () => { state.opened++; },
    ...over,
  };
  const slot = new AgentSlot("me", host);
  return { slot, log, lines, state };
}

it("AgentSlot keeps a CleanupError barrier across a queued retry", async () => {
  const { slot, log } = fixture({ open: async () => { throw new CleanupError("store still owned"); } });
  slot.schedule();
  await slot.pending;
  expect(slot.entry.state).toBe("stopped");
  expect(slot.startup(slot.entry.generation, "retry")).toBe(false);
  await slot.pending;
  expect(log.filter((line) => line.startsWith("open"))).toEqual([]);
  expect(slot.entry.state).toBe("stopped");
});

it("AgentSlot ignores an open that finishes after cancel", async () => {
  const opening = gate();
  const { slot, log } = fixture({ open: async () => { await opening.promise; return stubAgent({ close: async () => { log.push("close late"); } }); } });
  slot.schedule();
  await settle();
  const generation = slot.entry.generation;
  expect(slot.startup(generation, "cancel")).toBe(true);
  expect(slot.entry).toMatchObject({ state: "stopped", generation: generation + 1 });
  opening.release();
  await slot.pending;
  expect(log).toContain("close late");
  expect(slot.entry.state).toBe("stopped");
  expect(slot.readyAgent()).toBeUndefined();
  expect(log).not.toContain("listener close");
});

it("an opener CleanupError after cancel still blocks retry", async () => {
  const opening = gate();
  const { slot } = fixture({ open: async () => { await opening.promise; throw new CleanupError("store still owned"); } });
  slot.schedule();
  await settle();
  slot.startup(slot.entry.generation, "cancel");
  opening.release();
  await slot.pending;
  expect(slot.startup(slot.entry.generation, "retry")).toBe(false);
});

it("AgentSlot retry waits for prior cleanup", async () => {
  const closing = gate();
  const failing = gate();
  let n = 0;
  const { slot, log } = fixture({ open: async () => {
    const id = ++n; log.push(`open ${id}`);
    return stubAgent({
      closed: id === 1 ? failing.promise.then(() => ({ reason: "failed" as const, error: new Error("session failed") })) : new Promise(() => {}),
      close: async () => { if (id === 1) await closing.promise; log.push(`close ${id}`); },
    });
  } });
  slot.schedule();
  await slot.pending;
  failing.release();
  await settle();
  expect(slot.entry.state).toBe("stopped");
  expect(slot.startup(slot.entry.generation, "retry")).toBe(true);
  expect(slot.entry).toMatchObject({ state: "starting", phase: "waiting-for-close" });
  await settle();
  expect(log).toEqual(["open 1", "console streams close", "listener close"]);
  closing.release();
  await slot.pending;
  expect(log).toEqual(["open 1", "console streams close", "listener close", "close 1", "open 2"]);
  await slot.close();
});

it("the old owner closes before the replacement opens", async () => {
  const { slot, log } = fixture();
  slot.schedule();
  await slot.pending;
  const capabilities: CapabilityActivation = { signal: new AbortController().signal, publish: async () => { log.push("publish"); }, rollback: async () => {}, afterCommit: () => {} };
  await slot.activateCapabilities(capabilities);
  expect(log.filter((line) => /^(open|close|publish)/.test(line))).toEqual(["open 1", "publish", "close 1", "open 2", "publish"]);
});

it("streams close before the store closes", async () => {
  const { slot, log } = fixture();
  slot.schedule();
  await slot.pending;
  log.length = 0;
  await slot.close();
  expect(log).toEqual(["console streams close", "listener close", "close 1"]);
});

it("poll waits for each ping before the injected sleep", async () => {
  const ping = gate();
  const { slot, log, state } = fixture({ open: async () => stubAgent({ ping: async () => { log.push("ping start"); await ping.promise; log.push("ping end"); } }) });
  slot.schedule();
  await slot.pending;
  await settle();
  expect(state.sleeps).toHaveLength(0);
  ping.release();
  await settle();
  expect(log.filter((line) => line.startsWith("ping"))).toEqual(["ping start", "ping end"]);
  expect(state.sleeps.map((sleep) => sleep.ms)).toEqual([1_000]);
  await slot.close();
});

it("a ready slot is in both roster and readyAgent, and a stopped one is in neither", async () => {
  const { slot } = fixture();
  slot.schedule();
  await slot.pending;
  expect(slot.rosterEntry()).toMatchObject({ id: "me", state: "ready" });
  expect(slot.readyAgent()).toMatchObject({ id: "me" });
  slot.stopped(new Error("down"));
  expect(slot.rosterEntry().state).toBe("stopped");
  expect(slot.readyAgent()).toBeUndefined();
  await slot.close();
});

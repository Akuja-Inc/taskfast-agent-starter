import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const faults = vi.hoisted(() => ({ journalRemoval: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, rmSync: (path: Parameters<typeof fs.rmSync>[0], options?: Parameters<typeof fs.rmSync>[1]) => {
    if (faults.journalRemoval && String(path).endsWith("journal.json")) throw new Error("journal removal failed");
    return fs.rmSync(path, options);
  } };
});
import { CapabilityManager } from "../src/capabilities.js";
import { AgentSlot, type AgentItem, type SlotHost } from "../src/agent-slot.js";
import type { CapabilityApplyHandle } from "../src/capability-types.js";
import { CleanupError } from "../src/core/cleanup-error.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { copyExample, example } from "./example.js";
import { loadSkills } from "../src/core/skills.js";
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
    factSource: () => ({ run: async () => ({ outcome: "failed" }), unlockFile: () => undefined, pollIntervalMs: 1_000, deadLetters: () => [] }),
    pollIntervalMs: () => 1_000,
    sleep: (ms, signal) => new Promise<void>((resolve) => { const wake = () => resolve(); state.sleeps.push({ ms, wake }); signal.addEventListener("abort", wake, { once: true }); }),
    opened: () => { state.opened++; },
    ...over,
  };
  const slot = new AgentSlot("me", host);
  return { slot, log, lines, state };
}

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
  const apply: CapabilityApplyHandle = {
    signal: new AbortController().signal, rollback: async () => true,
    stage: async () => { log.push("stage"); }, verify: () => { log.push("verify"); }, commit: async () => { log.push("commit"); },
  };
  await slot.activateCapabilities(apply);
  expect(log.filter((line) => /^(open|close|stage|verify|commit)/.test(line))).toEqual(["open 1", "stage", "close 1", "open 2", "verify", "commit"]);
});

it("a typed stream status from the listener sets the console's stream state, and a log line alone does not", async () => {
  let report: { onStatus(status: "reconnecting" | "connected"): void; log(line: string): void } | undefined;
  const { slot } = fixture({ listen: (_item, _agent, hooks) => { report = hooks; return { close: async () => {} }; } });
  slot.schedule();
  await slot.pending;
  const stream = async () => (await slot.readyAgent()!.host!([], { actions: {}, events: {} })).stream;
  expect(await stream()).toBe("starting");
  report!.log("sentinel connected");
  expect(await stream()).toBe("starting");
  report!.onStatus("reconnecting");
  expect(await stream()).toBe("reconnecting");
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

// A capability apply whose steps log in order. Override a step to make it fail or wait.
function applying(log: string[], over: Partial<CapabilityApplyHandle> = {}): CapabilityApplyHandle {
  return {
    signal: new AbortController().signal,
    stage: async () => { log.push("stage"); }, verify: () => { log.push("verify"); }, commit: async () => { log.push("commit"); },
    rollback: async () => { log.push("rollback"); return true; },
    ...over,
  };
}
async function readySlot(over: Partial<SlotHost> = {}) {
  const made = fixture(over);
  made.slot.schedule();
  await made.slot.pending;
  made.log.length = 0;
  return made;
}
const heldOpen = (log: string[], fail: boolean, onHeld = () => {}): Partial<SlotHost> => {
  let n = 0;
  return { open: async (_item, _signal, held) => {
    const id = ++n;
    log.push(held ? `open held ${id}` : `open ${id}`);
    if (held && fail) throw new Error("held open failed");
    if (held) onHeld();
    return stubAgent({ close: async () => { log.push(`close ${id}`); }, releaseInitialHold: async () => { log.push("release hold"); } });
  } };
};

it("a failed held reopen restores the previous files and reopens once", async () => {
  const log: string[] = [];
  const { slot } = await readySlot(heldOpen(log, true));
  log.length = 0;
  await expect(slot.activateCapabilities(applying(log))).rejects.toThrow("held open failed");
  expect(log.filter((line) => /^(open|close|stage|verify|commit|rollback)/.test(line))).toEqual(["stage", "close 1", "open held 2", "rollback", "open 3"]);
  expect(slot.entry.state).toBe("ready");
});

it("a failure after commit stops the agent and keeps the new configuration", async () => {
  const log: string[] = [];
  const { slot } = await readySlot({ open: async (_item, _signal, held) => stubAgent({
    close: async () => { log.push(held ? "close replacement" : "close old"); },
    releaseInitialHold: async () => { throw new Error("hold failed"); },
  }) });
  await expect(slot.activateCapabilities(applying(log))).rejects.toThrow("hold failed");
  expect(log).toEqual(["stage", "close old", "verify", "commit", "close replacement"]);
  expect(slot.entry.state).toBe("stopped");
  expect(slot.readyAgent()).toBeUndefined();
});

it.each(["quiesce", "stage", "held open", "verify", "commit", "release hold"])("the editing lock is released when activation fails at %s", async (point) => {
  const log: string[] = [];
  const boom = () => { throw new Error(`${point} failed`); };
  const { slot } = await readySlot({ open: async (_item, _signal, held) => stubAgent({
    quiesce: async () => { if (point === "quiesce") boom(); return async () => {}; },
    releaseInitialHold: async () => { if (point === "release hold") boom(); },
    ...(held && point === "held open" ? boom() : {}),
  }) });
  await expect(slot.activateCapabilities(applying(log, {
    stage: async () => { if (point === "stage") boom(); },
    verify: () => { if (point === "verify") boom(); },
    commit: async () => { if (point === "commit") boom(); },
  }))).rejects.toThrow(`${point} failed`);
  expect(slot.editing).toBe(false);
});

it("cancel while waiting stages nothing and leaves the old agent running", async () => {
  const log: string[] = [];
  const { slot } = await readySlot();
  const controller = new AbortController();
  controller.abort();
  await expect(slot.activateCapabilities(applying(log, { signal: controller.signal }))).rejects.toThrow();
  expect(log).toEqual([]);
  expect(slot.entry.state).toBe("ready");
  expect(slot.editing).toBe(false);
});

it("activation stages nothing when the host ends while it waits for idle", async () => {
  const log: string[] = [];
  const idle = gate();
  const { slot, state } = await readySlot({ open: async () => stubAgent({ quiesce: async () => { await idle.promise; return async () => {}; } }) });
  const applyingNow = slot.activateCapabilities(applying(log));
  state.ended = true;
  idle.release();
  await expect(applyingNow).rejects.toThrow("nothing was applied");
  expect(log).toEqual([]);
});

it("activation restores and does not reopen when the host ends during the held open", async () => {
  const log: string[] = [];
  const hooks = { onHeld: () => {} };
  const { slot, state } = await readySlot(heldOpen(log, false, () => hooks.onHeld()));
  hooks.onHeld = () => { state.ended = true; };
  log.length = 0;
  await expect(slot.activateCapabilities(applying(log))).rejects.toThrow("could not reopen");
  expect(log).toContain("rollback");
  expect(log).not.toContain("commit");
  expect(log.filter((line) => /^open \d/.test(line))).toEqual([]);
});

it("activation does not release the replacement when the host ends during commit", async () => {
  const log: string[] = [];
  const { slot, state } = await readySlot(heldOpen(log, false));
  log.length = 0;
  await expect(slot.activateCapabilities(applying(log, { commit: async () => { log.push("commit"); state.ended = true; } }))).rejects.toThrow("host stopped");
  expect(log).not.toContain("release hold");
  expect(log).not.toContain("rollback");
  expect(slot.entry.state).toBe("stopped");
});

it("reopenWithSpec restores both files when the reopen fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-slot-"));
  try {
    copyExample("careful-worker", dir);
    const specPath = join(dir, "agent.json");
    const instructionsPath = join(dir, "INSTRUCTIONS.md");
    const before = [readFileSync(specPath, "utf8"), readFileSync(instructionsPath, "utf8")];
    let opens = 0;
    const { slot } = await readySlot({
      load: (id) => ({ id, agentDir: dir, spec, specPath, instructionsPath, storePath: join(dir, "state.sqlite"), runtime: { env: "local", configPath: join(dir, ".taskfast/config.json") } }),
      open: async () => { if (++opens > 1) throw new Error("reopen refused"); return stubAgent(); },
    });
    const saved = slot.readyAgent()?.saveSpec;
    await expect(saved?.({ ...spec, instructions: "New instructions.", pollIntervalMinutes: 5 })).rejects.toThrow("reopen refused");
    expect([readFileSync(specPath, "utf8"), readFileSync(instructionsPath, "utf8")]).toEqual(before);
    expect(slot.entry.state).toBe("stopped");
    expect(slot.editing).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("activation stops the slot and starts no polling when the host ends while it releases the hold", async () => {
  const log: string[] = [];
  const hooks = { onRelease: () => {} };
  const { slot, state } = await readySlot({ open: async (_item, _signal, held) => stubAgent({
    close: async () => { log.push(held ? "close replacement" : "close old"); },
    releaseInitialHold: async () => { hooks.onRelease(); },
    ping: async () => { if (held) log.push("replacement ping"); },
  }) });
  hooks.onRelease = () => { state.ended = true; };
  await expect(slot.activateCapabilities(applying(log))).rejects.toThrow("stopped during capability activation");
  expect(log).not.toContain("rollback");
  expect(log).not.toContain("replacement ping");
  expect(slot.entry.state).toBe("stopped");
});

it("a rejecting release from the old agent fails the apply before commit and leaves no running replacement", async () => {
  const log: string[] = [];
  const { slot } = await readySlot({ open: async (_item, _signal, held) => stubAgent({
    quiesce: async () => async () => { throw new Error("release failed"); },
    close: async () => { log.push(held ? "close replacement" : "close old"); },
    ping: async () => { if (held) log.push("replacement ping"); },
  }) });
  await expect(slot.activateCapabilities(applying(log))).rejects.toThrow("release failed");
  expect(log).not.toContain("commit");
  expect(log).not.toContain("replacement ping");
  expect(log.indexOf("rollback")).toBeGreaterThan(-1);
  expect(slot.editing).toBe(false);
});

it("a persistent private storage failure at commit closes the held replacement, never polls and keeps the journal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-slot-commit-"));
  try {
    const log: string[] = [];
    const hooks = { onHeld: () => {} };
    const { slot } = await readySlot({
      open: async (_item, _signal, held) => { if (held) hooks.onHeld(); return stubAgent({
        close: async () => { log.push(held ? "close replacement" : "close old"); },
        ping: async () => { if (held) log.push("replacement ping"); },
        releaseInitialHold: async () => { log.push("release hold"); },
      }); },
    });
    const manager = new CapabilityManager({ agentDir: dir, env: "staging", active: false, activate: (apply) => slot.activateCapabilities(apply) });
    slot.capabilities = manager;
    try {
      const file = [{ path: "sample/SKILL.md", text: "---\nname: sample\ndescription: A sample skill\n---\nGuidance only." }];
      const staged = await manager.command("stage-skill", { revision: (await manager.view()).revision, files: file, replace: false, enabled: true });
      hooks.onHeld = () => { rmSync(join(dir, ".capabilities/pending.json")); mkdirSync(join(dir, ".capabilities/pending.json")); };
      await manager.command("apply", { revision: staged.revision, requestId: "disk" });
      await vi.waitFor(() => expect(log).toContain("close replacement"));
      await slot.pending;
      expect(log).not.toContain("release hold");
      expect(log).not.toContain("replacement ping");
      expect(existsSync(join(dir, ".capabilities/journal.json"))).toBe(true);
      expect(slot.entry.state).toBe("stopped");
    } finally { await manager.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// A real slot and manager over one folder. The held replacement breaks pending.json so commit fails once;
// its close puts the file back. `onClose` and `onReopen` let a test add what happens next.
async function failedCommit(opts: { closeFails?: boolean; onReopen?: (dir: string) => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-slot-failed-commit-"));
  const pendingPath = join(dir, ".capabilities/pending.json");
  const log: string[] = [];
  let saved = "";
  const { slot } = await readySlot({
    open: async (_item, _signal, held) => {
      if (held) { saved = readFileSync(pendingPath, "utf8"); rmSync(pendingPath); mkdirSync(pendingPath); }
      else if (log.includes("close replacement")) opts.onReopen?.(dir);
      return stubAgent({
        close: async () => {
          if (!held) return;
          log.push("close replacement");
          rmSync(pendingPath, { recursive: true }); writeFileSync(pendingPath, saved, { mode: 0o600 });
          if (opts.closeFails) throw new Error("close failed");
        },
      });
    },
  });
  const manager = new CapabilityManager({ agentDir: dir, env: "staging", active: false, activate: (apply) => slot.activateCapabilities(apply) });
  slot.capabilities = manager;
  const file = [{ path: "sample/SKILL.md", text: "---\nname: sample\ndescription: A sample skill\n---\nGuidance only." }];
  const staged = await manager.command("stage-skill", { revision: (await manager.view()).revision, files: file, replace: false, enabled: true });
  await manager.command("apply", { revision: staged.revision, requestId: "failed-commit" });
  await vi.waitFor(async () => expect((await manager.view()).apply.state).toBe("failed"));
  await slot.pending;
  return { dir, slot, manager, log, done: async () => { await manager.close(); rmSync(dir, { recursive: true, force: true }); } };
}

it("an owner edit while the old agent reconnects after a failed commit does not make the manager report a running agent as stopped", async () => {
  const made = await failedCommit({ onReopen: (dir) => writeFileSync(join(dir, "mcp.json"), '{"servers":{}}') });
  try {
    expect(made.slot.entry.state).toBe("ready");
    expect((await made.manager.view()).activeRevision).not.toBeNull();
  } finally { await made.done(); }
});

it("a failed replacement close after a failed commit keeps capability commands blocked even though the files were restored", async () => {
  const made = await failedCommit({ closeFails: true });
  try {
    expect(made.slot.entry.state).toBe("stopped");
    expect(loadSkills(made.dir)).toEqual([]);
    await expect(made.manager.command("discard", { revision: (await made.manager.view()).revision })).rejects.toMatchObject({ status: 409 });
    expect((await made.manager.view()).apply).toMatchObject({ state: "failed", error: expect.stringMatching(/ownership/) });
  } finally { await made.done(); }
});

it("a failed journal removal and a failed replacement close keep capability commands blocked, keep the committed files and never offer a retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-slot-committed-close-"));
  try {
    const { slot } = await readySlot({
      open: async (_item, _signal, held) => stubAgent({ close: async () => { if (held) throw new Error("close failed"); } }),
    });
    const manager = new CapabilityManager({ agentDir: dir, env: "staging", active: false, activate: (apply) => slot.activateCapabilities(apply) });
    slot.capabilities = manager;
    try {
      const file = [{ path: "sample/SKILL.md", text: "---\nname: sample\ndescription: A sample skill\n---\nGuidance only." }];
      const staged = await manager.command("stage-skill", { revision: (await manager.view()).revision, files: file, replace: false, enabled: true });
      faults.journalRemoval = true;
      await manager.command("apply", { revision: staged.revision, requestId: "both-fail" });
      await vi.waitFor(async () => expect((await manager.view()).apply.state).toBe("failed"));
      faults.journalRemoval = false;
      await slot.pending;
      const { apply, revision } = await manager.view();
      expect(apply).toMatchObject({ error: expect.stringMatching(/ownership/) });
      expect(JSON.stringify(apply)).not.toMatch(/retry startup/i);
      expect(loadSkills(dir)[0]?.name).toBe("sample");
      expect(slot.entry.state).toBe("stopped");
      await expect(manager.command("discard", { revision })).rejects.toMatchObject({ status: 409 });
    } finally { faults.journalRemoval = false; await manager.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

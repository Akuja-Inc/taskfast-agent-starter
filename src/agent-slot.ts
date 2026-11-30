import { readFileSync } from "node:fs";
import type { ConsoleAgent, Ledger } from "./console.js";
import type { AgentRosterEntry } from "./console-lifecycle.js";
import type { CapabilityManager } from "./capabilities.js";
import type { CapabilityActivation } from "./capability-types.js";
import { HostFactCache, streamStatus, type HostFactSource } from "./host-facts.js";
import type { MarketplaceAgent } from "./core/agent.js";
import { CleanupError } from "./core/cleanup-error.js";
import { providerSettings, writeFileAtomic } from "./core/folder.js";
import { createAgentModels } from "./core/model.js";
import { agentFile } from "./core/spec.js";
import type { AgentSpec, Runtime } from "./core/types.js";

export type AgentHandle = Pick<MarketplaceAgent, "closed" | "deliver" | "ping" | "close" | "quiesce" | "releaseInitialHold" | "capabilityConnections"> & ConsoleAgent["agent"];
export interface AgentItem { id: string; agentDir: string; spec: AgentSpec; specPath: string; instructionsPath: string; storePath: string; runtime: Runtime }
export interface SlotHost {
  ended(): boolean;
  log(line: string): void;
  load(id: string): AgentItem;
  selectConfig(id: string): void;
  recover(id: string): void;
  open(item: AgentItem, signal: AbortSignal, startHeld: boolean): Promise<AgentHandle>;
  listen(item: AgentItem, agent: AgentHandle, log: (line: string) => void): { close(): Promise<void> | void };
  closeStreams(id: string): Promise<void>;
  factSource(item: AgentItem): Omit<HostFactSource, "live">;
  pollIntervalMs(spec: AgentSpec): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  opened(): void;
}
interface Owned {
  item: AgentItem; agent: AgentHandle; listener?: { close(): Promise<void> | void };
  poll: AbortController; polling?: Promise<void>; cache: HostFactCache;
  active: boolean; streamsClosed?: Promise<void>;
}
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export class AgentSlot {
  entry: AgentRosterEntry;
  pending: Promise<void> = Promise.resolve();
  controller?: AbortController;
  owned?: Owned;
  cleanupFailed = false;
  editing = false;
  failure?: unknown;
  capabilities?: CapabilityManager;
  private recovered = false;
  constructor(id: string, private readonly host: SlotHost) {
    this.entry = { id, generation: 1, state: "starting", phase: "opening" };
  }

  private current(generation: number) { return !this.host.ended() && this.entry.generation === generation && this.entry.state === "starting"; }
  private ready(generation: number) { return !this.host.ended() && this.entry.generation === generation && this.entry.state === "ready"; }
  rosterEntry(): AgentRosterEntry { return { ...this.entry }; }
  connections() { return this.entry.state === "ready" ? this.owned?.agent.capabilityConnections() ?? [] : []; }

  // A ready slot appears in the roster and here from the same state, never in one alone.
  readyAgent(): ConsoleAgent | undefined {
    const owned = this.owned;
    if (!owned || !owned.active || this.entry.state !== "ready") return undefined;
    const { item, agent } = owned;
    return { id: item.id, spec: item.spec, agent: { operator: agent.operator, status: agent.status, transcript: agent.transcript, changes: (listener: () => void) => {
      const off = agent.changes(listener);
      const unsubscribe = owned.cache.subscribe(listener);
      return () => { unsubscribe(); off(); };
    } }, saveSpec: (next: AgentSpec) => this.reopen(owned, next), host: (taskIds: string[], seen: Ledger) => owned.cache.facts(taskIds, seen) };
  }

  stopped(error: unknown) {
    this.capabilities?.markStopped();
    this.failure = error;
    this.entry = { id: this.entry.id, generation: this.entry.generation, role: this.entry.role, state: "stopped", reason: message(error) };
    this.host.log(`${this.entry.id}: stopped: ${message(error)}`);
  }

  closeStreams(owned = this.owned): Promise<void> {
    if (!owned) return Promise.resolve();
    owned.active = false;
    owned.poll.abort();
    return owned.streamsClosed ??= (async () => {
      await this.host.closeStreams(owned.item.id);
      await owned.listener?.close();
    })();
  }

  // A cleanup error is a permanent barrier for this host. Never guess that a failed
  // close released ownership, even if the UI has already accepted a queued retry.
  private async closeOwned(owned: Owned): Promise<void> {
    if (this.owned === owned) this.owned = undefined;
    try {
      await this.closeStreams(owned);
      await owned.cache.close();
      await owned.agent.close();
      await owned.polling;
    } catch (error) {
      this.cleanupFailed = true;
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.owned) await this.closeOwned(this.owned);
  }

  abort() {
    this.controller?.abort();
    this.owned?.poll.abort();
  }

  private async poll(owned: Owned) {
    while (owned.active && !this.host.ended()) {
      try { await owned.agent.ping(); }
      catch (error) { this.host.log(`${owned.item.id}: ping failed: ${message(error)}`); }
      if (!owned.active || this.host.ended()) break;
      await this.host.sleep(this.host.pollIntervalMs(owned.item.spec), owned.poll.signal).catch(() => {});
    }
  }

  private async start(generation: number, controller: AbortController, held = false): Promise<void> {
    if (this.cleanupFailed) throw new Error("previous cleanup failed; restart the host after checking ownership");
    this.host.selectConfig(this.entry.id);
    // Recover an interrupted publication only on first opening in this host. A
    // deliberate apply leaves its journal live until the new registry has opened.
    if (!this.recovered) {
      this.host.recover(this.entry.id);
      this.recovered = true;
    }
    const item = this.host.load(this.entry.id);
    if (!this.current(generation)) return;
    this.entry = { id: item.id, generation, role: item.spec.role, state: "starting", phase: "opening" };
    let agent: AgentHandle;
    try { agent = await this.host.open(item, controller.signal, held); }
    catch (error) {
      // Failed opening can still retain ownership. Preserve that barrier even if
      // cancellation or a queued retry has already replaced this generation.
      if (error instanceof CleanupError) this.cleanupFailed = true;
      throw error;
    }
    const cache = new HostFactCache({ ...this.host.factSource(item), live: () => owned.active && !this.host.ended() });
    const owned: Owned = { item, agent, poll: new AbortController(), active: false, cache };
    if (!this.current(generation)) { await this.closeOwned(owned); return; }
    try {
      owned.listener = this.host.listen(item, agent, (line) => {
        const stream = streamStatus(line);
        if (stream) cache.stream = stream;
        this.host.log(`${item.id}: ${line}`);
      });
    } catch (error) { await this.closeOwned(owned); throw error; }
    this.owned = owned;
    owned.active = true;
    if (!held) {
      this.entry = { id: item.id, generation, role: item.spec.role, state: "ready" };
      void this.capabilities?.markActive();
      this.host.opened();
    }
    void agent.closed.then((end) => {
      if (end.reason !== "failed" || this.host.ended() || this.owned !== owned) return;
      this.host.log(`${item.id}: session failed: ${message(end.error)}; stopping the agent`);
      this.stopped(end.error);
      owned.active = false;
      this.pending = this.pending.then(() => this.closeOwned(owned)).catch((error: unknown) => this.stopped(error));
    }).catch((error: unknown) => this.host.log(`${item.id}: session close failed: ${message(error)}`));
    if (!held) owned.polling = this.poll(owned);
  }

  schedule() {
    const generation = this.entry.generation;
    const controller = new AbortController();
    this.controller = controller;
    this.pending = this.pending.then(() => {
      if (this.entry.generation !== generation || this.host.ended()) return;
      return this.start(generation, controller);
    }).catch((error: unknown) => {
      if (this.entry.generation === generation || this.cleanupFailed) this.stopped(error);
    });
  }

  startup(generation: number, action: "retry" | "cancel"): boolean {
    const id = this.entry.id;
    if (this.host.ended() || this.editing || this.entry.generation !== generation) return false;
    if (action === "cancel") {
      if (this.entry.state !== "starting") return false;
      this.entry = { id, generation: generation + 1, role: this.entry.role, state: "stopped", reason: "Opening cancelled" };
      this.controller?.abort();
      return true;
    }
    if (this.entry.state !== "stopped" || this.cleanupFailed) return false;
    this.entry = { id, generation: generation + 1, role: this.entry.role, state: "starting", phase: "waiting-for-close" };
    this.schedule();
    return true;
  }

  // Settings saves and startup intents share one slot. Lock the intent before the
  // first await, and keep it locked through file rollback and ownership cleanup.
  private async reopen(owned: Owned, spec: AgentSpec): Promise<void> {
    if (this.host.ended()) throw new Error("the host is shutting down; agent file not saved");
    if (this.editing || this.entry.state !== "ready" || this.owned !== owned) throw new Error("agent lifecycle changed; refresh before saving");
    this.editing = true;
    const work = async () => {
      const item = owned.item;
      this.host.selectConfig(item.id);
      try {
        await createAgentModels(spec.model, { agentDir: item.agentDir, settings: providerSettings(item.agentDir) });
      } catch (error) { throw new Error(`agent file rejected, nothing was saved: ${message(error)}`); }
      if (this.host.ended() || this.owned !== owned || this.entry.state !== "ready") throw new Error("agent lifecycle changed; agent file not saved");
      const previous = { text: readFileSync(item.specPath, "utf8"), instructions: readFileSync(item.instructionsPath, "utf8") };
      writeFileAtomic(item.specPath, `${JSON.stringify(agentFile(spec), null, 2)}\n`);
      try { writeFileAtomic(item.instructionsPath, spec.instructions); }
      catch (error) { writeFileAtomic(item.specPath, previous.text); throw error; }
      const generation = this.entry.generation + 1;
      const controller = new AbortController();
      this.controller = controller;
      this.entry = { id: item.id, generation, role: spec.role, state: "starting", phase: "waiting-for-close" };
      try {
        await this.closeOwned(owned);
        await this.start(generation, controller);
        if (!this.ready(generation)) throw new Error("agent lifecycle changed; agent file not saved");
      } catch (error) {
        this.stopped(error);
        // A failed reopen leaves the slot visible and restores both files.
        writeFileAtomic(item.specPath, previous.text);
        writeFileAtomic(item.instructionsPath, previous.instructions);
        throw error;
      }
    };
    const result = this.pending.then(work);
    this.pending = result.then(() => {}, () => {});
    try { await result; }
    finally { this.editing = false; }
  }
  // A capability apply holds only new scheduling, not durable event admission or
  // the owner's Pause choice. Publication starts only after the held run finishes.
  async activateCapabilities(change: CapabilityActivation): Promise<void> {
    if (this.host.ended() || this.editing || this.cleanupFailed || this.entry.state === "starting") throw new Error("agent lifecycle changed; refresh before applying");
    this.editing = true;
    let commitRegistered = false;
    const work = async () => {
      const owned = this.owned;
      let release: (() => Promise<void>) | undefined;
      let published = false;
      try {
        if (owned) {
          if (!owned.agent.quiesce) throw new Error("this host cannot safely wait for idle capability activation");
          release = await owned.agent.quiesce(change.signal);
        }
        change.signal.throwIfAborted();
        if (this.host.ended() || this.owned !== owned) throw new Error("agent lifecycle changed; nothing was applied");
        // The old registry is an immutable lifetime snapshot. Publishing while it
        // is held lets the manager forbid Cancel before ownership starts closing.
        await change.publish();
        published = true;
        const generation = this.entry.generation + 1;
        const controller = new AbortController();
        this.controller = controller;
        this.entry = { id: this.entry.id, generation, role: this.entry.role, state: "starting", phase: "waiting-for-close" };
        if (owned) await this.closeOwned(owned);
        await this.start(generation, controller, true);
        const replacement = this.owned;
        if (!replacement || replacement === owned || !this.current(generation)) throw new Error("agent could not reopen after applying capabilities");
        if (!replacement.agent.releaseInitialHold) throw new Error("this host cannot activate a dormant capability registry");
        // Verify after asynchronous connection work, while recovery, model runs and
        // polling remain held. Only a durable commit may release this new registry.
        await change.publish();
        change.afterCommit(async () => {
          try {
            if (this.host.ended() || this.owned !== replacement || !this.current(generation)) throw new Error("host stopped before capability activation");
            this.entry = { id: replacement.item.id, generation, role: replacement.item.spec.role, state: "ready" };
            await this.capabilities?.markActive();
            await replacement.agent.releaseInitialHold?.();
            if (!this.ready(generation)) throw new Error("agent stopped during capability activation");
            this.host.opened();
            replacement.polling = this.poll(replacement);
          } catch (error) {
            this.stopped(error);
            if (this.owned === replacement) await this.closeOwned(replacement);
            throw error;
          } finally { this.editing = false; }
        }, async (restored) => {
          try {
            this.stopped(new Error(restored ? "capability publication failed; previous configuration restored" : "capability publication failed; check the private recovery journal"));
            if (this.owned === replacement) await this.closeOwned(replacement);
            if (restored && !this.cleanupFailed && !this.host.ended()) {
              const retryGeneration = this.entry.generation + 1;
              const retryController = new AbortController();
              this.controller = retryController;
              this.entry = { id: this.entry.id, generation: retryGeneration, role: this.entry.role, state: "starting", phase: "waiting-for-close" };
              try { await this.start(retryGeneration, retryController); }
              catch (error) { this.stopped(error); }
            }
          } finally { this.editing = false; }
        });
        commitRegistered = true;
      } catch (error) {
        if (published) {
          this.stopped(error);
          const replacement = this.owned;
          if (replacement && replacement !== owned) await this.closeOwned(replacement);
          await change.rollback();
          // A failed close is an ownership barrier, never permission to open again.
          // Otherwise restore the previous configuration in the same durable store.
          if (!this.cleanupFailed && !this.host.ended()) {
            const generation = this.entry.generation + 1;
            const controller = new AbortController();
            this.controller = controller;
            this.entry = { id: this.entry.id, generation, role: this.entry.role, state: "starting", phase: "waiting-for-close" };
            try { await this.start(generation, controller); }
            catch (recovery) { this.stopped(recovery); }
          }
        }
        throw error;
      } finally { await release?.(); }
    };
    const result = this.pending.then(work);
    this.pending = result.then(() => {}, () => {});
    try { await result; }
    finally { if (!commitRegistered) this.editing = false; }
  }
}

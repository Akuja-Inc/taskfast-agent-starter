import { existsSync, readFileSync, statSync } from "node:fs";
import { PING_MS, type HostFacts, type Ledger } from "./console.js";
import type { CliResult } from "./core/cli.js";
import { isMarketEvent } from "./core/event.js";
import { UUID } from "./core/tools.js";

export const READ_TTL_MS = 60_000;
// Slightly less than an SSE ping, so every idle ping can refresh the wallet.
export const WALLET_TTL_MS = PING_MS - 1_000;
const PAYMENTS = new Set(["payment_held", "payment_released", "payment_disbursed", "dispute_resolved"]);

export function moves({ actions, events }: Ledger): number {
  const settled = Object.values(actions).filter((action) => action.amount > 0 && (action.status === "done" || action.status === "uncertain"));
  const paid = Object.values(events).filter(({ event }) => isMarketEvent(event) && PAYMENTS.has(event.event));
  return settled.length + paid.length;
}

export function streamStatus(line: string): HostFacts["stream"] | undefined {
  if (line === "sentinel connected" || line === "sentinel resumed") return "connected";
  if (line === "sentinel reconnecting") return "reconnecting";
  if (line === "sentinel auth_failed") return "auth failed";
  if (line.startsWith("stream exited")) return "restarting";
  return undefined;
}

function deadLetter(line: string): HostFacts["deadLetters"][number] | undefined {
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.at !== "string" || typeof record.reason !== "string" || typeof record.line !== "string") return undefined;
  return { at: record.at, reason: record.reason, line: record.line };
}

export interface HostFactSource {
  run(args: string[]): Promise<CliResult>;
  // False once the owner stops admitting work, or the host is ending.
  live(): boolean;
  unlockFile(): string | undefined;
  pollIntervalMs: number;
  deadLetterPath: string;
  now?(): number;
}

type Read = { at: number; moves: number; running: boolean; done: Promise<void>; value: unknown };

// One cache per generation. Return the last known result immediately; complete
// remote reads in the background and announce them like local commits.
// Invalidations queue behind an existing child, preserving per-command singleflight.
export class HostFactCache {
  stream: HostFacts["stream"] = "starting";
  private readonly reads = new Map<string, Read>();
  private readonly listeners = new Set<() => void>();
  private deadLetters?: { stat: { mtimeMs: number; size: number }; lines: HostFacts["deadLetters"] };
  constructor(private readonly source: HostFactSource) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.reads.values()].map((read) => read.done));
  }

  async facts(taskIds: string[], seen: Ledger): Promise<HostFacts> {
    const unlock = this.source.unlockFile();
    return {
      unlockFile: unlock !== undefined && existsSync(unlock), stream: this.stream,
      wallet: this.read(["wallet", "balance"], WALLET_TTL_MS, moves(seen)),
      tasks: Object.fromEntries(taskIds.filter((id) => UUID.test(id)).map((id) => [id, this.read(["task", "get", "--", id])])),
      deadLetters: this.readDeadLetters(),
      pollIntervalMs: this.source.pollIntervalMs,
    };
  }

  private read(args: string[], ttlMs = READ_TTL_MS, moved = 0): unknown {
    const now = this.source.now ?? Date.now;
    const key = args.join(" ");
    const cached = this.reads.get(key);
    if (!this.source.live()) return cached?.value;
    if (cached && cached.moves >= moved && (cached.running || now() - cached.at < ttlMs)) return cached.value;
    const entry: Read = { at: now(), moves: Math.max(moved, cached?.moves ?? 0), running: true, done: Promise.resolve(), value: cached?.value };
    this.reads.set(key, entry);
    entry.done = (cached?.running ? cached.done : Promise.resolve()).then(async () => {
      if (!this.source.live()) return;
      const result = await this.source.run(args);
      entry.value = result.outcome === "ok" ? result.data ?? null : { error: result.error ?? result.outcome };
      entry.running = false;
      if (this.source.live() && this.reads.get(key) === entry) this.listeners.forEach((listener) => listener());
    }).catch(() => {
      if (this.reads.get(key) === entry) this.reads.delete(key);
    });
    return entry.value;
  }

  private readDeadLetters(): HostFacts["deadLetters"] {
    const path = this.source.deadLetterPath;
    let stat: { mtimeMs: number; size: number };
    try { stat = statSync(path); } catch { return []; }
    const cached = this.deadLetters;
    if (cached && cached.stat.mtimeMs === stat.mtimeMs && cached.stat.size === stat.size) return cached.lines;
    const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((line) => deadLetter(line) ?? []);
    this.deadLetters = { stat: { mtimeMs: stat.mtimeMs, size: stat.size }, lines };
    return lines;
  }
}

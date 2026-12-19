import { execFile, execFileSync, spawn } from "node:child_process";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { atLeast, cliEnv, MIN_CLI, parseTaskfastVersion, taskfastBin } from "./cli.js";
import { eventIdProblem, eventProblem } from "./event.js";
import { agentDirectory } from "./folder.js";
import type { MarketEvent, Runtime } from "./types.js";

export type StreamStatus = "connected" | "reconnecting" | "restarting" | "auth failed";
export interface DeadLetter { id: string; at: string; reason: string; line: string }

interface PumpOptions {
  bin: string;
  env: NodeJS.ProcessEnv;
  runtime: Runtime;
  deliver(event: MarketEvent): Promise<void>;
  deadLetter(line: string, reason: string): void;
  onStatus?(status: StreamStatus): void;
  maxAttempts?: number;
  deliverTimeoutMs?: number;
  failures?: Map<string, number>;
  idleRestartMs?: number;
  log?(line: string): void;
  signal?: AbortSignal;
}

const CHECK_MS = 10_000;

function judge(out: string): string {
  const version = parseTaskfastVersion(out.trim());
  if (!version?.semver) throw new Error("cannot read a taskfast version from `taskfast --version`");
  if (!atLeast(version.semver, MIN_CLI)) throw new Error(`taskfast ${version.semver.join(".")} is older than ${MIN_CLI.join(".")}, the oldest this kit supports; upgrade taskfast`);
  return version.semver.join(".");
}

export function assertPumpCli(bin: string, runtime: Runtime, env: NodeJS.ProcessEnv = cliEnv(runtime)): string {
  let out = "";
  try {
    out = execFileSync(bin, ["--version"], { encoding: "utf8", env, cwd: agentDirectory(runtime), stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error("cannot run `taskfast --version`");
  }
  return judge(out);
}

export interface CheckedCli { version: string; bin: string; cwd: string }

export function checkCli(bin: string, runtime: Runtime, o: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<string> {
  const ms = o.timeoutMs ?? CHECK_MS;
  return new Promise((resolve, reject) => {
    execFile(bin, ["--version"], { encoding: "utf8", env: cliEnv(runtime), cwd: agentDirectory(runtime), timeout: ms, signal: o.signal }, (error, stdout) => {
      if (o.signal?.aborted) return reject(o.signal.reason ?? new Error("cancelled"));
      if (error) return reject(new Error((error as NodeJS.ErrnoException & { killed?: boolean }).killed ? `\`taskfast --version\` did not answer within ${ms / 1000} s` : "cannot run `taskfast --version`"));
      try { resolve(judge(stdout)); }
      catch (failure) { reject(failure); }
    });
  });
}

// Whether this CLI has `artifact download` (taskfast-cli 3.1 or later, taskfast-cli PR #432): the help of a
// command it lacks exits non-zero. Asked once at open; an answer of no only hides artifact_read.
export function checkArtifactDownload(bin: string, runtime: Runtime, o: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<boolean> {
  return new Promise((resolve, reject) => {
    execFile(bin, ["artifact", "download", "--help"], { env: cliEnv(runtime), cwd: agentDirectory(runtime), timeout: o.timeoutMs ?? CHECK_MS, signal: o.signal }, (error) => {
      if (o.signal?.aborted) return reject(o.signal.reason ?? new Error("cancelled"));
      resolve(!error);
    });
  });
}

// Runs one `taskfast events stream --ack-stdin` child for one agent until the
// signal aborts or the child exits. The server pushes one event at a time and holds
// the rest until that one is acked, so events are delivered in order and each is
// acked only after deliver() resolves. A failed deliver() is not acked: the server
// re-pushes the same event after its ack timeout, and after maxAttempts the event is
// dead-lettered and acked, so one undeliverable event cannot park the stream.
// Returns the child's exit code.
function runEventPump(opts: PumpOptions): Promise<number | null> {
  const o = guarded(opts);
  const args = ["events", "stream", "--ack-stdin", "--env", o.runtime.env];
  const child = spawn(o.bin, args, {
    env: o.env,
    cwd: agentDirectory(o.runtime),
    stdio: ["pipe", "pipe", "pipe"],
    signal: o.signal,
  });
  const log = o.log;
  child.stderr.on("data", (b: Buffer) => log(`stderr: ${b.toString().trimEnd()}`));
  let idle: NodeJS.Timeout | undefined;
  const resetIdle = () => {
    clearTimeout(idle);
    const ms = o.idleRestartMs ?? 600_000;
    idle = setTimeout(() => {
      log(`no output for ${ms}ms, restarting the stream`);
      child.kill();
    }, ms);
  };
  resetIdle();
  child.stdin.on("error", () => {}); // the child may exit while an ack is in flight

  // Lines are handled one after another, so a slow deliver() never reorders acks.
  const failures = o.failures ?? new Map<string, number>();
  let chain = Promise.resolve();
  createInterface({ input: child.stdout }).on("line", (line) => {
    resetIdle();
    chain = chain.then(() => handle(line, o, child.stdin, failures, () => child.kill())).catch((e) => log(`line handling failed: ${e instanceof Error ? e.message : String(e)}`));
  });

  return new Promise((resolve) => {
    child.on("error", (e) => {
      if (e.name !== "AbortError") log(`spawn failed: ${e.message}`);
    });
    // On abort, settle at once: the child is already killed, and a pending line would
    // otherwise hold shutdown for up to deliverTimeoutMs.
    child.on("close", (code) => {
      clearTimeout(idle);
      if (o.signal?.aborted) resolve(code);
      else void chain.then(() => resolve(code));
    });
  });
}

// The caller's callbacks with every throw contained, so neither can break the line
// chain, withhold an ack or stop the restart loop. Each entry point calls this first;
// everything below takes the Guarded shape and never sees a raw callback. Wrap only
// raw options: a second wrap would turn the inner false into true.
// deadLetter returns whether the sink took the event.
type Guarded<T extends PumpOptions = PumpOptions> = Omit<T, "log" | "deadLetter" | "onStatus"> & { log(line: string): void; deadLetter(line: string, reason: string): boolean; onStatus(status: StreamStatus): void };
function guarded<T extends PumpOptions>(o: T): Guarded<T> {
  const log = (l: string) => {
    try {
      o.log?.(l);
    } catch {}
  };
  const onStatus = (status: StreamStatus) => {
    try {
      o.onStatus?.(status);
    } catch {}
  };
  const deadLetter = (line: string, reason: string) => {
    try {
      o.deadLetter(line, reason);
      return true;
    } catch (e) {
      log(`dead-letter sink failed (${e instanceof Error ? e.message : String(e)}), dropping (${reason}): ${line}`);
      return false;
    }
  };
  return { ...o, log, deadLetter, onStatus };
}

// Keeps a pump running until the signal aborts. The CLI reconnects dropped sockets
// itself, so this covers the process going away (crash, bad key). The delay doubles
// on each quick exit up to maxDelayMs, and resets after a stream that stayed up.
async function runEventPumpForever(opts: PumpOptions & { signal: AbortSignal; minDelayMs?: number; maxDelayMs?: number }): Promise<void> {
  const { log, onStatus } = guarded(opts);
  const o = opts;
  const min = o.minDelayMs ?? 5_000;
  const max = o.maxDelayMs ?? 300_000;
  let delay = min;
  const failures = new Map<string, number>();
  while (!o.signal.aborted) {
    const started = Date.now();
    // The raw options: runEventPump wraps them itself.
    const code = await runEventPump({ ...opts, failures });
    if (o.signal.aborted) return;
    if (Date.now() - started > max) delay = min;
    onStatus("restarting");
    log(`stream exited with ${code}, restarting in ${delay}ms`);
    await sleep(delay, undefined, { signal: o.signal }).catch(() => {});
    delay = Math.min(delay * 2, max);
  }
}

const SENTINEL_STATUS: Record<string, StreamStatus> = { connected: "connected", resumed: "connected", reconnecting: "reconnecting", auth_failed: "auth failed" };

async function handle(line: string, o: Guarded, stdin: NodeJS.WritableStream, failures: Map<string, number>, stop: () => void): Promise<void> {
  const log = o.log;
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    msg = undefined;
  }
  if (msg === null || typeof msg !== "object" || Array.isArray(msg)) return log(`not a JSON object, skipped: ${line.slice(0, 200)}`);
  const m = msg as Record<string, unknown>;
  if (typeof m.sentinel === "string") {
    if (Object.hasOwn(SENTINEL_STATUS, m.sentinel)) o.onStatus(SENTINEL_STATUS[m.sentinel]!);
    return log(`sentinel ${m.sentinel}`);
  }
  const id = eventIdProblem(m) ? null : (m.event_id as string);
  // The ack waits on the sink. If the sink could not store the event, it stays
  // unacked and the stream is stopped: the server keeps the event, and the caller's
  // restart loop retries the sink with backoff instead of losing the only copy.
  const giveUp = (reason: string) => {
    if (!o.deadLetter(line, reason)) {
      log(`not acking ${id}: dead-letter sink failed; stopping the stream`);
      return stop();
    }
    log(`dead-lettered ${id}: ${reason}`);
    failures.delete(id!);
    stdin.write(`${id}\n`);
  };
  // The same rule MarketplaceAgent.deliver applies. Without an id there is nothing the server
  // could be holding for us to ack; with one, the event can never be stored, so it is
  // dead-lettered rather than left to stall the stream.
  const problem = eventProblem(m);
  if (problem) return id ? giveUp(problem) : log(`${problem}, skipped: ${line.slice(0, 200)}`);
  let timer: NodeJS.Timeout | undefined;
  try {
    const limit = o.deliverTimeoutMs ?? 60_000;
    await Promise.race([
      o.deliver(m as unknown as MarketEvent),
      new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${limit}ms`)), limit))),
    ]);
  } catch (e) {
    const n = (failures.get(id!) ?? 0) + 1;
    const why = e instanceof Error ? e.message : String(e);
    if (n >= (o.maxAttempts ?? 5)) return giveUp(`delivery failed ${n} times: ${why}`);
    failures.set(id!, n);
    return log(`deliver ${id} failed (${n}), not acked: ${why}`);
  } finally {
    clearTimeout(timer);
  }
  failures.delete(id!);
  stdin.write(`${id}\n`);
}

const deadLetterFile = (runtime: Pick<Runtime, "configPath">) => join(dirname(runtime.configPath), "dead-letter.jsonl");

function appendDeadLetter(runtime: Runtime, line: string, reason: string): void {
  const path = deadLetterFile(runtime);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const file = openSync(path, "a", 0o600);
  try {
    writeSync(file, JSON.stringify({ at: new Date().toISOString(), reason, line }) + "\n");
    fsyncSync(file);
  } finally { closeSync(file); }
  const directory = openSync(dirname(path), "r");
  try { fsyncSync(directory); }
  finally { closeSync(directory); }
}

function parseDeadLetter(text: string): DeadLetter | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { at, reason, line } = value as Record<string, unknown>;
  if (typeof at !== "string" || typeof reason !== "string" || typeof line !== "string") return undefined;
  let id = at;
  try {
    const event = (JSON.parse(line) as Record<string, unknown> | null)?.event_id;
    if (typeof event === "string") id = event;
  } catch {}
  return { id: `dead-letter:${id}`, at, reason, line };
}

export function deadLettersFor(runtime: Pick<Runtime, "configPath">): () => DeadLetter[] {
  const path = deadLetterFile(runtime);
  let cached: { mtimeMs: number; size: number; letters: DeadLetter[] } | undefined;
  return () => {
    let stat: { mtimeMs: number; size: number };
    try { stat = statSync(path); } catch { return []; }
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.letters;
    const letters = readFileSync(path, "utf8").split("\n").filter(Boolean).flatMap((text) => parseDeadLetter(text) ?? []);
    cached = { mtimeMs: stat.mtimeMs, size: stat.size, letters };
    return letters;
  };
}

export function startListener(o: {
  runtime: Runtime;
  checked?: CheckedCli;
  deliver(event: MarketEvent): Promise<void>;
  onStatus?(status: StreamStatus): void;
  log?(line: string): void;
  tuning?: { maxAttempts?: number; deliverTimeoutMs?: number; idleRestartMs?: number; minDelayMs?: number; maxDelayMs?: number };
}): { close(): Promise<void> } {
  const bin = taskfastBin();
  const env = cliEnv(o.runtime);
  if (o.checked?.bin !== bin || o.checked.cwd !== agentDirectory(o.runtime)) assertPumpCli(bin, o.runtime, env);
  const stop = new AbortController();
  const running = runEventPumpForever({
    ...o.tuning, bin, env, runtime: o.runtime, signal: stop.signal, deliver: o.deliver, onStatus: o.onStatus, log: o.log,
    deadLetter: (line, reason) => appendDeadLetter(o.runtime, line, reason),
  });
  return { close: async () => { stop.abort(); await running; } };
}

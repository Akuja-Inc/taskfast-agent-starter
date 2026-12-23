import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentDirectory } from "./folder.js";
import { cliEnv } from "./cli.js";
import { assertPumpCli, checkCli, deadLettersFor, startListener, type StreamStatus } from "./listener.js";
import type { MarketEvent, Runtime } from "./types.js";

const sync = vi.hoisted(() => ({ calls: [] as string[], failing: false }));
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return {
    ...real,
    fsyncSync: (fd: number) => {
      sync.calls.push(real.fstatSync(fd).isDirectory() ? "directory" : "file");
      if (sync.failing) throw new Error("synthetic fsync failure");
      real.fsyncSync(fd);
    },
  };
});

const FIXTURE = new URL("../../test/fixtures/event-stream.mjs", import.meta.url);
const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
const originalBin = process.env.TASKFAST_BIN;
const originalPath = process.env.PATH;
beforeEach(() => { sync.calls = []; sync.failing = false; });
afterEach(async () => {
  await Promise.allSettled(closers.splice(0).map((close) => close()));
  if (originalBin === undefined) delete process.env.TASKFAST_BIN;
  else process.env.TASKFAST_BIN = originalBin;
  process.env.PATH = originalPath;
  delete process.env.TASKFAST_API_KEY;
  delete process.env.TASKFAST_HUMAN_API_KEY;
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

const MARKET_EVENT = (id: string): MarketEvent => ({ event_id: id, event: "task.updated", task_id: "11111111-1111-4111-8111-111111111111" });

function folder(script: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "listener-"));
  dirs.push(dir);
  const bin = join(dir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\n${readFileSync(FIXTURE, "utf8")}`);
  chmodSync(bin, 0o700);
  const journal = join(dir, "stream.jsonl");
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify({ environment: "staging", journal, ...script }));
  process.env.TASKFAST_BIN = bin;
  const runtime: Runtime = { env: "staging", configPath };
  return { dir, bin, journal, runtime };
}
function records(path: string): { kind: string; pid: number; cwd: string; id?: string; deadLetterOnDisk?: boolean }[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const acks = (journal: string) => records(journal).filter((item) => item.kind === "ack");
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
function listen(runtime: Runtime, over: Partial<Parameters<typeof startListener>[0]> = {}) {
  const logs: string[] = [];
  const statuses: StreamStatus[] = [];
  const listener = startListener({
    runtime, deliver: async () => {}, log: (line) => logs.push(line), onStatus: (status) => statuses.push(status),
    tuning: { minDelayMs: 10, maxDelayMs: 20 }, ...over,
  });
  closers.push(() => listener.close());
  return { listener, logs, statuses };
}
const letters = (runtime: Runtime) => join(agentDirectory(runtime), "dead-letter.jsonl");

function versionBin(output: string, status = 0, record?: string) {
  const dir = mkdtempSync(join(tmpdir(), "listener-cli-"));
  dirs.push(dir);
  const path = join(dir, "taskfast");
  const save = record ? `require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ cwd: process.cwd(), keys: Object.keys(process.env).sort() }));` : "";
  writeFileSync(path, `#!${process.execPath}\n${save}process.stdout.write(${JSON.stringify(output)});\nprocess.stderr.write("synthetic-private-stderr");\nprocess.exit(${status});\n`);
  chmodSync(path, 0o700);
  return { bin: path, runtime: { env: "staging", configPath: join(dir, ".taskfast", "config.json") } satisfies Runtime };
}
const refusal = (cli: ReturnType<typeof versionBin>) => { try { assertPumpCli(cli.bin, cli.runtime); } catch (e) { return (e as Error).message; } return ""; };

it("assertPumpCli accepts exactly 2.1.0 and a version followed by build lines", () => {
  const exact = versionBin("taskfast 2.1.0\n");
  expect(assertPumpCli(exact.bin, exact.runtime)).toBe("2.1.0");
  const built = versionBin("taskfast 2.1.3\nbuilt 2026-11-01 abc123\n");
  expect(assertPumpCli(built.bin, built.runtime)).toBe("2.1.3");
});

it("assertPumpCli refuses taskfast 2.0.0, whose task cancel takes no wallet password file", () => {
  expect(refusal(versionBin("taskfast 2.0.0\n"))).toBe("taskfast 2.0.0 is older than 2.1.0, the oldest this kit supports; upgrade taskfast");
});

it.each(["0.22.0", "0.28.4", "1.9.9"])("assertPumpCli refuses taskfast %s, older than 2.1.0, with a message that says to upgrade", (version) => {
  expect(refusal(versionBin(`taskfast ${version}\n`))).toBe(`taskfast ${version} is older than 2.1.0, the oldest this kit supports; upgrade taskfast`);
});

it("assertPumpCli gives fixed reasons that never echo the child's output", () => {
  expect(refusal(versionBin("synthetic-private-stdout\n"))).toBe("cannot read a taskfast version from `taskfast --version`");
  expect(refusal(versionBin("taskfast 2.1.0\n", 3))).toBe("cannot run `taskfast --version`");
  expect(refusal({ bin: join(tmpdir(), "no-such-taskfast"), runtime: { env: "staging", configPath: join(tmpdir(), "config.json") } })).toBe("cannot run `taskfast --version`");
});

it("assertPumpCli runs the CLI in the runtime's agent folder with exactly the restricted environment", () => {
  const record = join(mkdtempSync(join(tmpdir(), "listener-record-")), "child.json");
  dirs.push(join(record, ".."));
  const cli = versionBin("taskfast 2.1.0\n", 0, record);
  mkdirSync(join(cli.runtime.configPath, ".."), { recursive: true });
  assertPumpCli(cli.bin, cli.runtime);
  const seen = JSON.parse(readFileSync(record, "utf8")) as { cwd: string; keys: string[] };
  expect(seen.cwd).toBe(agentDirectory(cli.runtime));
  expect(seen.keys).toEqual(Object.keys(cliEnv(cli.runtime)).sort());
});

it("startListener refuses an old CLI before any stream child starts", () => {
  const { runtime, journal } = folder({ version: "0.18.0" });
  expect(() => startListener({ runtime, deliver: async () => {}, log: () => {} })).toThrow("taskfast 0.18.0 is older than 2.1.0, the oldest this kit supports; upgrade taskfast");
  expect(records(journal).filter((item) => item.kind === "start")).toEqual([]);
});

it("the version and stream children get only PATH, HOME and TASKFAST_CONFIG, and run in the agent folder", async () => {
  process.env.TASKFAST_API_KEY = "synthetic-host-api-key-that-must-not-reach-the-child";
  process.env.TASKFAST_HUMAN_API_KEY = "synthetic-human-api-key-that-must-not-reach-the-child";
  const { runtime, journal } = folder({ event: MARKET_EVENT("environment-event") });
  listen(runtime);
  await expect.poll(() => acks(journal).length, { timeout: 4000 }).toBe(1);
  expect(records(journal).filter((item) => item.kind === "version" || item.kind === "start").map((item) => item.cwd)).toEqual([agentDirectory(runtime), agentDirectory(runtime)]);
});

it("ACKs only after deliver resolves", async () => {
  const { runtime, journal } = folder({ event: MARKET_EVENT("admitted-event") });
  let release = () => {};
  const admitted = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  listen(runtime, { deliver: async () => { started = true; await admitted; } });
  await expect.poll(() => started, { timeout: 4000 }).toBe(true);
  await wait(150);
  expect(acks(journal)).toEqual([]);
  release();
  await expect.poll(() => acks(journal).map((item) => item.id), { timeout: 4000 }).toEqual(["admitted-event"]);
});

it("does not ACK an event whose admission failed, and reports the attempt", async () => {
  const { runtime, journal } = folder({ event: MARKET_EVENT("refused-event") });
  const { logs } = listen(runtime, { deliver: async () => { throw new Error("store closed"); } });
  await expect.poll(() => logs.some((line) => line.includes("deliver refused-event failed (1), not acked: store closed")), { timeout: 4000 }).toBe(true);
  expect(acks(journal)).toEqual([]);
});

it("dead-letters an invalid event to disk, fsynced, before it ACKs", async () => {
  const invalid = { event_id: "invalid-event-for-dead-letter" };
  const { runtime, journal } = folder({ event: invalid });
  const { logs } = listen(runtime);
  await expect.poll(() => acks(journal).length, { timeout: 4000 }).toBe(1);
  expect(acks(journal)[0]).toMatchObject({ id: "invalid-event-for-dead-letter", deadLetterOnDisk: true });
  expect(sync.calls.slice(0, 2)).toEqual(["file", "directory"]);
  expect(statSync(letters(runtime)).mode & 0o777).toBe(0o600);
  expect(logs).toContain("dead-lettered invalid-event-for-dead-letter: no event name");
  expect(JSON.parse(readFileSync(letters(runtime), "utf8"))).toEqual({ at: expect.any(String), reason: "no event name", line: JSON.stringify(invalid) });
});

it("a failing dead-letter fsync stops the stream and never ACKs", async () => {
  sync.failing = true;
  const { runtime, journal } = folder({ event: { event_id: "unstorable-event-for-dead-letter" } });
  const { logs, statuses } = listen(runtime, { tuning: { minDelayMs: 60_000, maxDelayMs: 60_000 } });
  await expect.poll(() => logs.some((line) => line === "not acking unstorable-event-for-dead-letter: dead-letter sink failed; stopping the stream"), { timeout: 4000 }).toBe(true);
  await expect.poll(() => statuses.includes("restarting"), { timeout: 4000 }).toBe(true);
  expect(acks(journal)).toEqual([]);
  expect(records(journal).filter((item) => item.kind === "stop")).toHaveLength(1);
});

it("close resolves with the stream stopped, so a late admission cannot ACK", async () => {
  const { runtime, journal } = folder({ event: MARKET_EVENT("late-admission-event") });
  let release = () => {};
  const admitted = new Promise<void>((resolve) => { release = resolve; });
  let started = false;
  const { listener } = listen(runtime, { deliver: async () => { started = true; await admitted; } });
  await expect.poll(() => started, { timeout: 4000 }).toBe(true);
  await listener.close();
  release();
  await wait(300);
  expect(acks(journal)).toEqual([]);
  expect(records(journal).filter((item) => item.kind === "stop")).toHaveLength(1);
});

it("reports typed stream status and ignores sentinels that are not a status", async () => {
  const { runtime } = folder({ sentinels: ["connected", "constructor", "__proto__", "closing", "toString", "reconnecting", "resumed", "acked", "auth_failed"], exitAfterSentinels: true });
  const { statuses } = listen(runtime);
  await expect.poll(() => statuses.length, { timeout: 4000 }).toBeGreaterThanOrEqual(6);
  expect(statuses.slice(0, 6)).toEqual(["connected", "reconnecting", "connected", "auth failed", "restarting", "connected"]);
});

it("keeps launching the CLI that passed the version check, even after TASKFAST_BIN changes", async () => {
  const { runtime, journal, dir } = folder({ sentinels: ["connected"], exitAfterSentinels: true });
  const old = join(dir, "old-taskfast");
  const launched = join(dir, "old-launched");
  writeFileSync(old, `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(launched)}, "launched");\nif (process.argv[2] === "--version") process.stdout.write("taskfast 0.18.0\\n");\n`);
  chmodSync(old, 0o700);
  listen(runtime);
  await expect.poll(() => records(journal).filter((item) => item.kind === "start").length, { timeout: 4000 }).toBeGreaterThanOrEqual(1);
  process.env.TASKFAST_BIN = old;
  const before = records(journal).filter((item) => item.kind === "start").length;
  await expect.poll(() => records(journal).filter((item) => item.kind === "start").length, { timeout: 4000 }).toBeGreaterThanOrEqual(before + 2);
  expect(existsSync(launched)).toBe(false);
});

it("keeps launching the CLI that passed the version check, even after PATH changes", async () => {
  const { runtime, journal, dir } = folder({ sentinels: ["connected"], exitAfterSentinels: true });
  delete process.env.TASKFAST_BIN;
  process.env.PATH = `${dir}:${originalPath}`;
  const older = join(dir, "older");
  const launched = join(dir, "older-launched");
  mkdirSync(older);
  writeFileSync(join(older, "taskfast"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(launched)}, "launched");\nif (process.argv[2] === "--version") process.stdout.write("taskfast 0.18.0\\n");\n`);
  chmodSync(join(older, "taskfast"), 0o700);
  listen(runtime);
  await expect.poll(() => records(journal).filter((item) => item.kind === "start").length, { timeout: 4000 }).toBeGreaterThanOrEqual(1);
  process.env.PATH = `${older}:${originalPath}`;
  const before = records(journal).filter((item) => item.kind === "start").length;
  await expect.poll(() => records(journal).filter((item) => item.kind === "start").length, { timeout: 4000 }).toBeGreaterThanOrEqual(before + 2);
  expect(existsSync(launched)).toBe(false);
});

it("a throwing onStatus does not stop ACKs", async () => {
  const { runtime, journal } = folder({ sentinels: ["connected"], event: MARKET_EVENT("status-throws-event") });
  listen(runtime, { onStatus: () => { throw new Error("synthetic status failure"); } });
  await expect.poll(() => acks(journal).length, { timeout: 4000 }).toBe(1);
});

it("round-trips dead letters, with the alert ID derived from the streamed line", async () => {
  const invalid = { event_id: "round-trip-invalid" };
  const { runtime, journal } = folder({ event: invalid });
  listen(runtime);
  await expect.poll(() => acks(journal).length, { timeout: 4000 }).toBe(1);
  expect(deadLettersFor(runtime)()).toEqual([{ id: "dead-letter:round-trip-invalid", at: expect.any(String), reason: "no event name", line: JSON.stringify(invalid) }]);
});

it("dead-letters an event whose delivery kept failing", async () => {
  const { runtime, journal } = folder({ event: MARKET_EVENT("keeps-failing") });
  listen(runtime, { deliver: async () => { throw new Error("store closed"); }, tuning: { maxAttempts: 1, minDelayMs: 10, maxDelayMs: 20 } });
  await expect.poll(() => acks(journal).length, { timeout: 4000 }).toBe(1);
  expect(deadLettersFor(runtime)().map(({ id, reason }) => ({ id, reason }))).toEqual([{ id: "dead-letter:keeps-failing", reason: "delivery failed 1 times: store closed" }]);
});

it("keeps the alert ID exactly dead-letter:event_id, falling back to the time", () => {
  const dir = mkdtempSync(join(tmpdir(), "listener-letters-"));
  dirs.push(dir);
  const runtime: Runtime = { env: "staging", configPath: join(dir, "config.json") };
  const record = (line: string) => JSON.stringify({ at: "2026-10-13T08:00:00Z", reason: "synthetic reason", line });
  writeFileSync(letters(runtime), [
    record(JSON.stringify({ event_id: "plain-id" })), record(JSON.stringify({ event_id: "" })), record(JSON.stringify({ event_id: "two\nlines" })),
    record(JSON.stringify({ event_id: 7 })), record("not json"), record(JSON.stringify([1])),
  ].join("\n") + "\n");
  expect(deadLettersFor(runtime)().map((letter) => letter.id)).toEqual([
    "dead-letter:plain-id", "dead-letter:", "dead-letter:two\nlines",
    "dead-letter:2026-10-13T08:00:00Z", "dead-letter:2026-10-13T08:00:00Z", "dead-letter:2026-10-13T08:00:00Z",
  ]);
});

it("rereads dead letters only after the file's mtime or size changes, and skips lines that are not records", () => {
  const dir = mkdtempSync(join(tmpdir(), "listener-cache-"));
  dirs.push(dir);
  const runtime: Runtime = { env: "staging", configPath: join(dir, "config.json") };
  const path = letters(runtime);
  const read = deadLettersFor(runtime);
  expect(read()).toEqual([]);
  const record = (n: number) => JSON.stringify({ at: "t", reason: "r", line: `l${n}` });
  writeFileSync(path, `${record(1)}\nnot json\n[1]\n${JSON.stringify({ at: 1 })}\n`);
  utimesSync(path, 1_000, 1_000);
  const first = read();
  expect(first.map((letter) => letter.line)).toEqual(["l1"]);
  expect(read()).toBe(first);
  appendFileSync(path, `${record(2)}\n`);
  utimesSync(path, 1_000, 1_000);
  const second = read();
  expect(second.map((letter) => letter.line)).toEqual(["l1", "l2"]);
  expect(read()).toBe(second);
  writeFileSync(path, readFileSync(path, "utf8").replace("l1", "l8").replace("l2", "l9"));
  utimesSync(path, 2_000, 2_000);
  expect(read().map((letter) => letter.line)).toEqual(["l8", "l9"]);
  rmSync(path);
  expect(read()).toEqual([]);
});

it("checkCli times out a hung version command with a clear error and leaves the event loop free", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hung-cli-"));
  dirs.push(dir);
  const bin = join(dir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\nsetTimeout(() => {}, 60000);\n`, { mode: 0o700 });
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 10);
  try {
    await expect(checkCli(bin, { env: "staging", configPath: join(dir, "config.json") }, { timeoutMs: 300 })).rejects.toThrow("`taskfast --version` did not answer within 0.3 s");
  } finally { clearInterval(timer); }
  expect(ticks).toBeGreaterThan(5);
});

it("checkCli stops when the open is cancelled, and every check probes the binary again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hung-cli-"));
  dirs.push(dir);
  const bin = join(dir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\nsetTimeout(() => {}, 60000);\n`, { mode: 0o700 });
  const stop = new AbortController();
  const pending = checkCli(bin, { env: "staging", configPath: join(dir, "config.json") }, { signal: stop.signal });
  stop.abort(new Error("cancelled by owner"));
  await expect(pending).rejects.toThrow("cancelled by owner");
  const ok = versionBin("taskfast 2.1.0\n");
  expect(await checkCli(ok.bin, ok.runtime)).toBe("2.1.0");
  writeFileSync(ok.bin, `#!${process.execPath}\nprocess.stdout.write("taskfast 1.9.9\\n");\n`, { mode: 0o700 });
  await expect(checkCli(ok.bin, ok.runtime)).rejects.toThrow("taskfast 1.9.9 is older than 2.1.0");
  expect(() => assertPumpCli(ok.bin, ok.runtime)).toThrow("taskfast 1.9.9 is older than 2.1.0");
});

it("startListener checks again when the executable changed after the check", () => {
  const old = versionBin("taskfast 2.1.0\n");
  const swapped = versionBin("taskfast 1.9.9\n");
  const before = process.env.TASKFAST_BIN;
  process.env.TASKFAST_BIN = swapped.bin;
  try {
    expect(() => startListener({ runtime: old.runtime, checked: { version: "2.1.0", bin: old.bin, cwd: agentDirectory(old.runtime) }, deliver: async () => {} })).toThrow("taskfast 1.9.9 is older than 2.1.0");
  } finally {
    if (before === undefined) delete process.env.TASKFAST_BIN; else process.env.TASKFAST_BIN = before;
  }
});

it("startListener trusts the version its start attempt checked and probes only when it has none", () => {
  const ok = versionBin("taskfast 2.1.0\n");
  const before = process.env.TASKFAST_BIN;
  process.env.TASKFAST_BIN = ok.bin;
  try {
    rmSync(ok.bin);
    const listener = startListener({ runtime: ok.runtime, checked: { version: "2.1.0", bin: ok.bin, cwd: agentDirectory(ok.runtime) }, deliver: async () => {} });
    void listener.close();
    expect(() => startListener({ runtime: ok.runtime, deliver: async () => {} })).toThrow("cannot run `taskfast --version`");
  } finally {
    if (before === undefined) delete process.env.TASKFAST_BIN; else process.env.TASKFAST_BIN = before;
  }
});

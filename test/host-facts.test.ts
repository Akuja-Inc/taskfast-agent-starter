import { appendFileSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { Ledger } from "../src/console.js";
import type { CliResult } from "../src/core/cli.js";
import type { Json } from "../src/core/types.js";
import { HostFactCache, WALLET_TTL_MS, READ_TTL_MS } from "../src/host-facts.js";

const TASK = "11111111-1111-4111-8111-111111111111";
const empty: Ledger = { actions: {}, events: {} };
const paid = (n: number): Ledger => ({ actions: Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${i}`, { amount: 5, status: "done" }])), events: {} }) as unknown as Ledger;
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const gate = () => { let release = () => {}; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; };

function cache(run: (args: string[]) => Promise<CliResult>, extra: { deadLetters?: () => { id: string; at: string; reason: string; line: string }[] } = {}) {
  const state = { now: 1_000, live: true };
  const subject = new HostFactCache({
    run, live: () => state.live, now: () => state.now, unlockFile: () => undefined, pollIntervalMs: 60_000,
    deadLetters: extra.deadLetters ?? (() => []),
  });
  return { subject, state };
}
const ok = (data: Json): CliResult => ({ outcome: "ok", data });
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

it("HostFactCache returns the cached value at once and refreshes in the background", async () => {
  const hold = gate();
  let value = 1;
  const { subject, state } = cache(async () => { await hold.promise; return ok(value++); });
  const seen: number[] = [];
  subject.subscribe(() => seen.push(1));
  expect((await subject.facts([], empty)).wallet).toBeUndefined();
  hold.release();
  await settle();
  expect(seen).toEqual([1]);
  expect((await subject.facts([], empty)).wallet).toBe(1);
  state.now += WALLET_TTL_MS;
  expect((await subject.facts([], empty)).wallet).toBe(1);
  await settle();
  expect((await subject.facts([], empty)).wallet).toBe(2);
});

it("HostFactCache keeps the wallet just under one ping interval and a task for a minute", async () => {
  const calls: string[] = [];
  const { subject, state } = cache(async (args) => { calls.push(args[0]); return ok(null); });
  await subject.facts([TASK], empty);
  await settle();
  expect(calls).toEqual(["wallet", "task"]);
  state.now += WALLET_TTL_MS - 1;
  await subject.facts([TASK], empty);
  await settle();
  expect(calls).toEqual(["wallet", "task"]);
  state.now += 1;
  await subject.facts([TASK], empty);
  await settle();
  expect(calls).toEqual(["wallet", "task", "wallet"]);
  state.now += READ_TTL_MS;
  await subject.facts([TASK], empty);
  await settle();
  expect(calls).toEqual(["wallet", "task", "wallet", "wallet", "task"]);
});

it("task reads refresh at exactly one minute, not one millisecond before", async () => {
  const calls: string[] = [];
  const { subject, state } = cache(async (args) => { calls.push(args[0]); return ok(null); });
  await subject.facts([TASK], empty);
  await settle();
  state.now += READ_TTL_MS - 1;
  await subject.facts([TASK], empty);
  await settle();
  expect(calls.filter((call) => call === "task")).toHaveLength(1);
  state.now += 1;
  await subject.facts([TASK], empty);
  await settle();
  expect(calls.filter((call) => call === "task")).toHaveLength(2);
});

it("HostFactCache singleflights concurrent reads of one command", async () => {
  const hold = gate();
  let running = 0, peak = 0, calls = 0;
  const { subject, state } = cache(async () => { calls++; peak = Math.max(peak, ++running); await hold.promise; running--; return ok(null); });
  await Promise.all([subject.facts([], empty), subject.facts([], empty), subject.facts([], empty)]);
  state.now += WALLET_TTL_MS + READ_TTL_MS;
  await subject.facts([], empty);
  hold.release();
  await settle();
  expect([calls, peak]).toEqual([1, 1]);
});

it("ledger movement invalidates the wallet read, queued behind the running one", async () => {
  const holds = [gate(), gate()];
  const order: string[] = [];
  let calls = 0;
  const { subject } = cache(async () => { const n = calls++; order.push(`start ${n}`); await holds[n]?.promise; order.push(`end ${n}`); return ok(n); });
  await subject.facts([], empty);
  await subject.facts([], paid(1));
  await settle();
  expect(order).toEqual(["start 0"]);
  holds[0].release();
  await settle();
  expect(order).toEqual(["start 0", "end 0", "start 1"]);
  holds[1].release();
  await settle();
  await subject.facts([], paid(1));
  expect(calls).toBe(2);
});

it("HostFactCache runs no queued read once it is no longer live", async () => {
  const hold = gate();
  let calls = 0;
  const { subject, state } = cache(async () => { calls++; await hold.promise; return ok(null); });
  await subject.facts([], empty);
  await subject.facts([], paid(1));
  state.live = false;
  hold.release();
  await subject.close();
  expect(calls).toBe(1);
});

it("HostFactCache announces nothing after it stops being live", async () => {
  const hold = gate();
  const { subject, state } = cache(async () => { await hold.promise; return ok(1); });
  const seen: number[] = [];
  subject.subscribe(() => seen.push(1));
  await subject.facts([], empty);
  state.live = false;
  hold.release();
  await subject.close();
  expect(seen).toEqual([]);
});

it("HostFactCache stops notifying an unsubscribed listener", async () => {
  const { subject } = cache(async () => ok(1));
  const seen: number[] = [];
  const off = subject.subscribe(() => seen.push(1));
  off();
  await subject.facts([], empty);
  await settle();
  expect(seen).toEqual([]);
});

it("close drains in-flight reads before resolving", async () => {
  const hold = gate();
  const order: string[] = [];
  const { subject } = cache(async () => { await hold.promise; order.push("read done"); return ok(null); });
  await subject.facts([], empty);
  const closing = subject.close().then(() => order.push("closed"));
  await settle();
  expect(order).toEqual([]);
  hold.release();
  await closing;
  expect(order).toEqual(["read done", "closed"]);
});

it("HostFactCache does not keep a read that threw", async () => {
  let calls = 0;
  const { subject } = cache(async () => { if (++calls === 1) throw new Error("spawn failed"); return ok("5"); });
  await subject.facts([], empty);
  await settle();
  expect((await subject.facts([], empty)).wallet).toBeUndefined();
  await settle();
  expect((await subject.facts([], empty)).wallet).toBe("5");
});

it("HostFactCache shows a refused read as an error, not as data", async () => {
  const { subject } = cache(async () => ({ outcome: "failed", error: "offline" }));
  await subject.facts([], empty);
  await settle();
  expect((await subject.facts([], empty)).wallet).toEqual({ error: "offline" });
});

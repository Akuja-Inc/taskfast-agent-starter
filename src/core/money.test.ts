import { describe, expect, it } from "vitest";
import type { CliResult, Outcome } from "./cli.js";
import * as money from "./money.js";
import { amountOf, moneyPreflight, recheck, reserve, settle, today, type Ledger } from "./money.js";
import type { Limits } from "./types.js";
import { planning, readWallet } from "./wallet.js";

const T = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const B = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const NOON = new Date("2026-10-10T12:00:00Z");
// The UTC rollover boundary: reserved just before midnight, dispatched just after.
const EVE = new Date("2026-10-10T23:59:59Z");
const NEXT = new Date("2026-10-11T00:00:00Z");

it("exports only the ledger, amount and day helpers", () => {
  expect(Object.keys(money).sort()).toEqual(["amountOf", "fund", "moneyPreflight", "recheck", "release", "reserve", "settle", "today", "withOptions"]);
});

describe("limits", () => {
  const AT = "2026-10-10T12:00:00.000Z";
  const reserveBid = (limits: Limits | undefined, spent: number, amount: number) => {
    const l: Ledger = { actions: {}, spend: spent ? { "2026-10-10": spent } : {} };
    return reserve(l, "bid:b1", { amount, limits, day: "2026-10-10", at: AT });
  };
  it("checks nothing without limits", () => {
    expect(reserveBid(undefined, 1e6, 1e6)).toBeNull();
    expect(reserveBid({}, 1e6, 1e6)).toBeNull();
  });
  it("refuses over the per-job limit, and over the day once today's spend is counted", () => {
    expect(reserveBid({ perJobUsd: 30 }, 0, 30)).toBeNull();
    expect(reserveBid({ perJobUsd: 30 }, 0, 30.01)).toMatch(/\$30.01 is more than your \$30 per job/);
    expect(reserveBid({ dailyUsd: 50 }, 30, 20)).toBeNull();
    expect(reserveBid({ dailyUsd: 50 }, 30, 25)).toMatch(/\$30 spent today plus \$25 is more than your \$50 a day/);
  });
});

describe("ledger guards", () => {
  const AT = "2026-10-10T12:00:00.000Z";
  const with_ = (status: "reserved" | "done" | "failed" | "uncertain"): Ledger => ({
    actions: { "bid:b1": { status, at: AT, amount: 5, day: "2026-10-10" } },
    spend: { "2026-10-10": status === "failed" ? 0 : 5 },
  });
  it.each(["reserved", "done", "uncertain"] as const)("reserve refuses a %s key and leaves the ledger as it was", (status) => {
    const l = with_(status);
    const before = structuredClone(l);
    expect(() => reserve(l, "bid:b1", { amount: 5, limits: undefined, day: "2026-10-10", at: AT })).toThrow(/already/);
    expect(l).toEqual(before);
  });
  it("reserve allows a failed key again", () => {
    const l = with_("failed");
    expect(reserve(l, "bid:b1", { amount: 5, limits: undefined, day: "2026-10-10", at: AT })).toBeNull();
    expect(l.actions["bid:b1"]!.status).toBe("reserved");
    expect(l.spend["2026-10-10"]).toBe(5);
  });
  it.each(["done", "failed", "uncertain"] as const)("recheck and settle refuse a %s action and leave spend unchanged", (status) => {
    const l = with_(status);
    const before = structuredClone(l);
    expect(() => recheck(l, "bid:b1", { limits: undefined, day: "2026-10-11" })).toThrow(/not reserved/);
    expect(() => settle(l, "bid:b1", "failed", AT)).toThrow(/not reserved/);
    expect(l).toEqual(before);
  });
  it("recheck and settle refuse a key that was never reserved", () => {
    const l: Ledger = { actions: {}, spend: {} };
    expect(() => recheck(l, "bid:b1", { limits: undefined, day: "2026-10-10" })).toThrow(/not reserved/);
    expect(() => settle(l, "bid:b1", "ok", AT)).toThrow(/not reserved/);
    expect(l).toEqual({ actions: {}, spend: {} });
  });
});

describe("reserve", () => {
  const AT = "2026-10-10T12:00:00.000Z";
  const reserveBid = (l: Ledger, key: string, amount: number, limits?: Limits) => reserve(l, key, { amount, limits, day: "2026-10-10", at: AT });

  it("commits the spend at reservation, with and without limits", () => {
    const noLimits: Ledger = { actions: {}, spend: {} };
    expect(reserveBid(noLimits, "bid:b1", 5)).toBeNull();
    expect(noLimits.actions["bid:b1"]).toEqual({ status: "reserved", at: AT, amount: 5, day: "2026-10-10" });
    expect(noLimits.spend).toEqual({ "2026-10-10": 5 });
    const limited: Ledger = { actions: {}, spend: {} };
    expect(reserveBid(limited, "bid:b1", 5, { dailyUsd: 50 })).toBeNull();
    expect(limited.spend).toEqual({ "2026-10-10": 5 });
  });

  it("a daily limit counts prior reservations", () => {
    const l: Ledger = { actions: {}, spend: {} };
    expect(reserveBid(l, "bid:b1", 30, { dailyUsd: 50 })).toBeNull();
    expect(reserveBid(l, "bid:b2", 25, { dailyUsd: 50 })).toMatch(/\$30 spent today plus \$25 is more than your \$50 a day/);
    expect(l.spend["2026-10-10"]).toBe(30);
    expect(l.actions["bid:b2"]).toBeUndefined();
  });
});

describe("recheck", () => {
  // One stake reserved just before midnight, dispatched just after.
  const reservedBeforeMidnight = (): Ledger => {
    const l: Ledger = { actions: {}, spend: {} };
    expect(today(EVE)).toBe("2026-10-10");
    expect(today(NEXT)).toBe("2026-10-11");
    reserve(l, "stake:t1", { amount: 40, limits: undefined, day: today(EVE), at: EVE.toISOString() });
    return l;
  };

  it("moves the spend to the new day at the UTC rollover boundary", () => {
    const l = reservedBeforeMidnight();
    expect(recheck(l, "stake:t1", { limits: undefined, day: today(NEXT) })).toBeNull();
    expect(l.actions["stake:t1"]!.day).toBe("2026-10-11");
    expect(l.spend).toEqual({ "2026-10-10": 0, "2026-10-11": 40 });
  });

  it("the new day's limit can refuse, releasing the spend and failing the action", () => {
    const l = reservedBeforeMidnight();
    reserve(l, "stake:t2", { amount: 30, limits: { dailyUsd: 50 }, day: today(NEXT), at: NEXT.toISOString() });
    expect(recheck(l, "stake:t1", { limits: { dailyUsd: 50 }, day: today(NEXT) })).toMatch(/\$30 spent today plus \$40 is more than your \$50 a day/);
    expect(l.actions["stake:t1"]!.status).toBe("failed");
    expect(l.spend).toEqual({ "2026-10-10": 0, "2026-10-11": 30 });
  });

  it("excludes its own reservation while testing the daily limit", () => {
    const l: Ledger = {
      actions: { "bid:b1": { status: "reserved", at: NOON.toISOString(), amount: 40, day: "2026-10-10" } },
      spend: { "2026-10-10": 40 },
    };
    expect(recheck(l, "bid:b1", { limits: { dailyUsd: 50 }, day: "2026-10-10" })).toBeNull();
    expect(l.spend["2026-10-10"]).toBe(40);
  });
});

describe("settle", () => {
  const settled = (outcome: Outcome): Ledger => {
    const l: Ledger = { actions: {}, spend: {} };
    reserve(l, "bid:b1", { amount: 5, limits: undefined, day: "2026-10-10", at: NOON.toISOString() });
    settle(l, "bid:b1", outcome, "2026-10-10T12:00:01.000Z");
    return l;
  };

  it("releases spend only on failed; done and uncertain stay counted", () => {
    const done = settled("ok");
    expect(done.actions["bid:b1"]!.status).toBe("done");
    expect(done.spend["2026-10-10"]).toBe(5);
    const uncertain = settled("uncertain");
    expect(uncertain.actions["bid:b1"]!.status).toBe("uncertain");
    expect(uncertain.spend["2026-10-10"]).toBe(5);
    const failed = settled("failed");
    expect(failed.actions["bid:b1"]!.status).toBe("failed");
    expect(failed.spend["2026-10-10"]).toBe(0);
  });
});

it("daily records are never evicted", () => {
  const l: Ledger = { actions: {}, spend: {} };
  reserve(l, "bid:b1", { amount: 5, limits: undefined, day: "2026-10-09", at: "2026-10-09T12:00:00.000Z" });
  reserve(l, "bid:b2", { amount: 6, limits: undefined, day: "2026-10-10", at: NOON.toISOString() });
  settle(l, "bid:b2", "failed", NOON.toISOString());
  recheck(l, "bid:b1", { limits: undefined, day: "2026-10-10" });
  // The released and moved days keep their records; a released day stays at 0.
  expect(Object.keys(l.spend).sort()).toEqual(["2026-10-09", "2026-10-10"]);
  expect(l.spend).toEqual({ "2026-10-09": 0, "2026-10-10": 5 });
});

const T2 = "8a9639cc-6132-4e11-bcd6-1c0af240e266";
const postedArgs = ["task", "list", "--kind=posted", "--limit=100"];
const walletArgs = ["wallet", "balance"];
const balance = (hex: string): CliResult => ({ outcome: "ok", data: { balance: { chain: "tempo", currency: "USDC", available_balance: hex } } });
const job = (id: string, status: string, budget_max: string) => ({ id, status, budget_max });
const bid = (id: string, status: string, price: string) => ({ id, task_id: T2, status, price });
const meta = (total_count: number, next_cursor: string | null) =>
  ({ total_count, has_more: next_cursor !== null, ...(next_cursor === null ? {} : { next_cursor }) });
const posted = (tasks: ReturnType<typeof job>[], total = tasks.length, cursor: string | null = null): CliResult =>
  ({ outcome: "ok", data: { kind: "posted", tasks, meta: meta(total, cursor) } });
const bids = (bids: ReturnType<typeof bid>[], total: number, cursor: string | null = null): CliResult =>
  ({ outcome: "ok", data: { task_id: T2, bids, meta: meta(total, cursor) } });
const pendingHold: CliResult = { outcome: "ok", data: { task: {
  id: T2, status: "payment_pending", settlement: { payment_status: "pending_hold", escrow_id: null, completion_fee: "0.15" },
} } };

async function walletRead(...requests: [string[], CliResult][]) {
  const unexpected: string[][] = [];
  let next = 0;
  const result = await readWallet(async (args) => {
    const request = requests[next++];
    if (!request || JSON.stringify(args) !== JSON.stringify(request[0])) {
      unexpected.push(args);
      return { outcome: "failed" };
    }
    return request[1];
  });
  expect(unexpected).toEqual([]);
  expect(next).toBe(requests.length);
  return result;
}

it("README wallet planning: distinguish absent caps from an empty wallet", async () => {
  const facts = await walletRead([postedArgs, posted([job(T, "open", "3.00")])], [walletArgs, balance("0x989680")]);
  const day = "2026-10-10";
  expect(planning(facts, day, 0)).toEqual({ day, balanceUsd: "10", promisedUsd: "3.004999", spentTodayUsd: "0", freeNowUsd: "6.995001" });
  expect(planning(facts, day, 0, { perJobUsd: 4 })).toMatchObject({ perJobUsd: "4", freeNowUsd: "4" });
  expect(planning(facts, day, 2, { dailyUsd: 8 })).toMatchObject({ dailyUsd: "8", spentTodayUsd: "2", freeNowUsd: "2.995001" });
  expect(planning(facts, day, 0.0000006, { dailyUsd: 3.0050015 })).toMatchObject({ freeNowUsd: "0.000001" });
  const empty = await walletRead([postedArgs, posted([])], [walletArgs, balance("0x0000")]);
  expect(planning(empty, day, 0)).toEqual({ day, balanceUsd: "0", promisedUsd: "0", spentTodayUsd: "0", freeNowUsd: "0" });
});

it("README wallet planning: combine open budgets and pending prices across pages", async () => {
  const facts = await walletRead(
    [postedArgs, posted([job(T, "open", "5.00")], 2, "p2")],
    [[...postedArgs, "--cursor=p2"], posted([job(T2, "payment_pending", "12.00")], 2)],
    [["task", "bids", "--limit=100", "--", T2], bids([bid(T, "pending", "4.00")], 2, "b2")],
    [["task", "bids", "--limit=100", "--cursor=b2", "--", T2], bids([bid(B, "accepted_pending_escrow", "7.00")], 2)],
    [["task", "get", "--", T2], pendingHold],
    [walletArgs, balance("0x1312d00")],
  );
  expect(planning(facts, "2026-10-10", 0)).toMatchObject({ promisedUsd: "12.009998", balanceUsd: "20", freeNowUsd: "7.835003" });
});

it("README wallet planning: release only ended jobs and restore reopened budgets", async () => {
  const budget = ["pending_evaluation", "blocked_on_submission_fee_debt", "open", "bidding"];
  const released = ["assigned", "awaiting_stake", "unassigned", "in_progress", "under_review", "disputed", "remedied", "abandoned", "complete", "disbursement_pending", "settled", "cancelled", "expired", "rejected"];
  const statuses = [...budget, ...released, "open"];
  for (const status of statuses) {
    const facts = await walletRead([postedArgs, posted([job(T, status, "10.00")])], [walletArgs, balance("0x989680")]);
    const promised = released.includes(status) ? "0" : "10.004999";
    expect(planning(facts, "2026-10-10", 0), status).toMatchObject({ promisedUsd: promised });
  }
  const afterAnEndedBid = await walletRead(
    [postedArgs, posted([job(T2, "payment_pending", "10.00")])],
    [["task", "bids", "--limit=100", "--", T2], bids([
      bid(B, "accepted_pending_escrow", "7.00"), bid(T, "rejected", "9.00"), bid(T2, "withdrawn", "9.00"),
    ], 3)],
    [["task", "get", "--", T2], pendingHold],
    [walletArgs, balance("0x989680")],
  );
  expect(planning(afterAnEndedBid, "2026-10-10", 0)).toMatchObject({ promisedUsd: "7.004999", freeNowUsd: "2.840002" });
});

describe("AGENTS.md wallet planning", () => {
  it("checks the terminal price page after finding the accepted bid", async () => {
    const cheap = "7f1d2c3b-4a59-4e48-9d37-6c2b1a0f9e8d";
    const dear = "c1b2a3f4-e5d6-4c7b-8a09-f8e7d6c5b4a3";
    const afterAccepted = "eyJ2IjoxLCJkIjoiRjNBOUMxRTIiLCJoIjoxNywiayI6WyI3LjAwIiwiLTEiLCIwIiwiNSJdfQ";
    const unreconciled: CliResult = { outcome: "ok", data: { task: { id: T2, status: "payment_pending" } } };
    const cases: [CliResult, CliResult, string][] = [
      [bids([bid(cheap, "pending", "4.00"), bid(B, "accepted_pending_escrow", "7.00")], 3, afterAccepted), pendingHold, "7.835003"],
      [bids([bid(cheap, "pending", "4.00"), bid(B, "accepted", "7.00")], 3, afterAccepted), pendingHold, "7.835003"],
      [bids([bid(cheap, "pending", "4.00"), bid(B, "accepted", "7.00")], 3, afterAccepted), unreconciled, "0.985003"],
    ];
    for (const [first, settlement, freeNowUsd] of cases) {
      const facts = await walletRead(
        [postedArgs, posted([job(T, "open", "5.00"), job(T2, "payment_pending", "12.00")])],
        [["task", "bids", "--limit=100", "--", T2], first],
        [["task", "bids", "--limit=100", `--cursor=${afterAccepted}`, "--", T2], bids([bid(dear, "pending", "9.00")], 3)],
        [["task", "get", "--", T2], settlement],
        [walletArgs, balance("0x1312d00")],
      );
      expect(planning(facts, "2026-10-10", 0)).toMatchObject({ balanceUsd: "20", promisedUsd: "12.009998", freeNowUsd });
    }
  });
});

describe("amountOf", () => {
  // A fake `task bids` that serves the given pages in order and records each call.
  function pages(...ps: CliResult[]) {
    const calls: string[][] = [];
    const read = async (args: string[]) => {
      calls.push(args);
      return ps[calls.length - 1] ?? { outcome: "uncertain" as const, error: "no more pages in fake" };
    };
    return { read, calls };
  }
  const page = (bids: object[], next?: string, total = bids.length): CliResult => ({ outcome: "ok", data: { task_id: T, bids: bids as never, meta: { has_more: next !== undefined, total_count: total, ...(next ? { next_cursor: next } : {}) } } });
  const listed = (id: string, status: string, price: string) => ({ id, task_id: T, status, price });
  function serving(...requests: [string[], CliResult][]) {
    const unexpected: string[][] = [];
    let served = 0;
    const read = async (args: string[]): Promise<CliResult> => {
      const request = requests[served];
      if (request && JSON.stringify(args) === JSON.stringify(request[0])) { served++; return request[1]; }
      unexpected.push(args);
      return { outcome: "failed" };
    };
    return { read, unexpected, served: () => served };
  }

  it("reads escrow's amount from the server's bid list", async () => {
    const f = pages(page([{ id: "other", price: "99.00" }, { id: B, price: "18.50" }]));
    expect(await amountOf("bidPrice", { task_id: T, bid_id: B }, f.read)).toBe(18.5);
    expect(f.calls).toEqual([["task", "bids", "--limit=100", "--", T]]);
  });

  it("follows every page, so a bid past the first page is found", async () => {
    // AGENTS.md, Code sets every amount, never the model: escrow's amount is the server's price for the chosen bid.
    const afterMid = "eyJ2IjoxLCJkIjoiRjNBOUMxRTIiLCJoIjo0MiwiayI6WyI1LjUwIiwiLTEiLCIxIiwiMiJdfQ";
    const afterTaken = "eyJ2IjoxLCJkIjoiRjNBOUMxRTIiLCJoIjo0MiwiayI6WyI2Ljc1IiwiLTEiLCIzIiwiNCJdfQ";
    const bidArgs = ["task", "bids", "--limit=100"];
    const f = serving(
      [[...bidArgs, "--", T], page([listed("7f1d2c3b-4a59-4e48-9d37-6c2b1a0f9e8d", "pending", "4.00"), listed("0e1f2a3b-4c5d-4e6f-8a7b-9c0d1e2f3a4b", "pending", "5.50")], afterMid, 5)],
      [[...bidArgs, `--cursor=${afterMid}`, "--", T], page([listed("5a6b7c8d-9e0f-4a1b-8c2d-3e4f5a6b7c8d", "accepted_pending_escrow", "6.10"), listed("c1b2a3f4-e5d6-4c7b-8a09-f8e7d6c5b4a3", "accepted", "6.75")], afterTaken, 5)],
      [[...bidArgs, `--cursor=${afterTaken}`, "--", T], page([listed(B, "accepted_pending_escrow", "7.25")], undefined, 5)],
    );
    expect(await amountOf("bidPrice", { task_id: T, bid_id: B }, f.read)).toBe(7.25);
    expect(f.unexpected).toEqual([]);
    expect(f.served()).toBe(3);
  });

  it.each([
    ["the bid is on no page", pages(page([{ id: "a", price: "1.00" }], "c2"), page([])), /is not among the bids on task/],
    ["the bid has no usable price", pages(page([{ id: B, price: "free" }])), /has no usable price/],
    ["the list has an unknown shape", pages({ outcome: "ok", data: [{ id: B, price: "18.50" }] }), /is not among the bids/],
    ["a page read fails", pages(page([], "c2"), { outcome: "uncertain", error: "network: reset" }), /could not read the bids: network: reset/],
    ["the list repeats a page", pages(page([], "c2"), page([], "c2")), /repeated a page/],
  ] as const)("gives a reason, not an amount, when %s", async (_n, f, why) => {
    expect(await amountOf("bidPrice", { task_id: T, bid_id: B }, f.read)).toMatch(why);
  });

  it("reads a post's cost from the platform's submission fee, not its budget", async () => {
    const f = pages({ outcome: "ok", data: { config: { submission_fee: "0.25" } } });
    expect(await amountOf("submissionFee", { budget: "40.00" }, f.read)).toBe(0.25);
    expect(f.calls).toEqual([["platform", "config"]]);
  });

  it.each([
    ["the read fails", { outcome: "uncertain", error: "network: reset" }, /could not read the submission fee: network: reset/],
    ["the config has no fee", { outcome: "ok", data: { config: {} } }, /has none/],
  ] as const)("gives a reason, not a fee, when %s", async (_n, r, why) => {
    expect(await amountOf("submissionFee", {}, pages(r as CliResult).read)).toMatch(why);
  });

  it("refuses a money tool with no amount source", async () => {
    expect(await amountOf(undefined, {}, pages().read)).toMatch(/no amount source/);
  });

  const DRY: CliResult = { outcome: "ok", data: { action: "would_post_bond", amount: 2500000, token: "0x20c0000000000000000000000000000000000000" } };
  const DECIMALS: CliResult = { outcome: "ok", data: { decoded: ["6"] } };
  // A fake `bond post --dry-run` and `cast call` pair; bondStake uses both reads.
  function bondRead(dry: CliResult = DRY, decimals: CliResult = DECIMALS) {
    const calls: string[][] = [];
    const read = async (args: string[]) => { calls.push(args); return args[0] === "bond" ? dry : decimals; };
    return { read, calls };
  }

  it("reads a bond's stake from the quote its dry run fetches, scaled by the token's decimals", async () => {
    const f = bondRead();
    expect(await amountOf("bondStake", { task_id: T }, f.read)).toBe(2.5);
    expect(f.calls).toEqual([
      ["bond", "post", "--dry-run", "--", T],
      ["cast", "call", "--", "0x20c0000000000000000000000000000000000000", "decimals()(uint8)"],
    ]);
  });

  it("preflights a bond with the exact base-unit amount and token to dispatch, and other tools with no options", async () => {
    expect(await moneyPreflight("bondStake", { task_id: T }, bondRead().read)).toEqual({ amount: 2.5, options: ["--amount=2500000", "--token=0x20c0000000000000000000000000000000000000"] });
    const bids = async () => ({ outcome: "ok", data: { bids: [{ id: B, price: "7.5" }], meta: {} } }) as CliResult;
    expect(await moneyPreflight("bidPrice", { task_id: T, bid_id: B }, bids)).toEqual({ amount: 7.5, options: [] });
    expect(await moneyPreflight(undefined, {}, bids)).toMatch(/no amount source/);
  });

  it.each([
    ["the dry run fails", { outcome: "uncertain", error: "network: reset" } as CliResult, DECIMALS, /could not read the bond quote: network: reset/],
    ["the dry run did not quote a stake", { outcome: "ok", data: { amount: 2500000 } } as CliResult, DECIMALS, /did not quote a stake/],
    ["the quote has no usable amount", { outcome: "ok", data: { action: "would_post_bond", token: "0x20c0000000000000000000000000000000000000" } } as CliResult, DECIMALS, /no usable amount/],
    ["the quote amount is not a whole number", { outcome: "ok", data: { action: "would_post_bond", amount: 2500000.5, token: "0x20c0000000000000000000000000000000000000" } } as CliResult, DECIMALS, /no usable amount/],
    ["the quote has no usable token", { outcome: "ok", data: { action: "would_post_bond", amount: 2500000, token: "0x20c0" } } as CliResult, DECIMALS, /no usable token/],
    ["the decimals read fails", DRY, { outcome: "uncertain", error: "rpc: unavailable" } as CliResult, /could not read the bond token decimals: rpc: unavailable/],
    ["the decimals read is empty", DRY, { outcome: "ok", data: { decoded: [] } } as CliResult, /decimals are not usable/],
    ["the decimals are out of range", DRY, { outcome: "ok", data: { decoded: ["99"] } } as CliResult, /decimals are not usable/],
  ] as const)("gives a reason, not an amount, when %s", async (_n, dry, decimals, why) => {
    expect(await amountOf("bondStake", { task_id: T }, bondRead(dry, decimals).read)).toMatch(why);
  });
});



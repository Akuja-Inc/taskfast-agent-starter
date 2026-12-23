import { bidPageArgs } from "./bid-pages.js";
import type { CliResult } from "./cli.js";
import { limitExceeded } from "./limits.js";
import { UUID } from "./tools.js";
import type { Json, Limits } from "./types.js";

const MICRO = 1_000_000n;
const MAX_PAGES = 50;
const BUDGET = new Set(["pending_evaluation", "blocked_on_submission_fee_debt", "open", "bidding"]);
const RELEASED = new Set([
  "assigned", "awaiting_stake", "unassigned", "in_progress", "under_review", "disputed", "remedied", "abandoned",
  "complete", "disbursement_pending", "settled", "cancelled", "rejected", "expired",
]);
const BID_STATUSES = new Set(["pending", "accepted_pending_escrow", "accepted", "rejected", "withdrawn", "expired"]);
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const id = (value: unknown) => typeof value === "string" && value.length === 36 && UUID.test(value) ? value.toLowerCase() : undefined;

type Read = (args: string[]) => Promise<CliResult>;
type Row = { id: string; status: string; amount?: bigint };
type Obligation = { status: string; amount: bigint };
type Bid = { task: string; bid: string };
type Facts = {
  wallet: CliResult;
  balance: bigint | string;
  obligations: Map<string, Obligation> | string;
  price?: bigint | string;
};

// The API rounds to cents today. Compare what it shows without adding a margin;
// escrow sign still checks the exact on-chain balance before sending anything.
function amount(value: unknown): bigint | undefined {
  if (typeof value !== "string" || value.length > 80) return;
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match || match[0] !== value) return;
  const amount = BigInt(match[1]!) * MICRO + BigInt((match[2] ?? "").padEnd(6, "0"));
  return amount > 0n ? amount : undefined;
}

function usd(units: bigint): string {
  const fraction = (units % MICRO).toString().padStart(6, "0").replace(/0+$/, "");
  return `${units / MICRO}${fraction ? `.${fraction}` : ""}`;
}

// Preserve the ledger's number values as written. Use decimal arithmetic only
// for planning and never round fractional micro-USDC up into the available room.
function decimal(value: number) {
  const [mantissa, exponent = "0"] = value.toString().split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  return { coefficient: BigInt(whole! + fraction), scale: fraction.length - Number(exponent) };
}

function numberUsd(value: number): string {
  const { coefficient, scale } = decimal(value);
  if (scale <= 0) return coefficient.toString() + "0".repeat(-scale);
  const digits = coefficient.toString().padStart(scale + 1, "0");
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function allowance(cap: number, spent = 0): bigint {
  const a = decimal(cap), b = decimal(spent);
  const scale = Math.max(a.scale, b.scale, 6);
  const scaled = (n: ReturnType<typeof decimal>) => n.coefficient * 10n ** BigInt(scale - n.scale);
  return (scaled(a) - scaled(b)) / 10n ** BigInt(scale - 6);
}

function walletBalance(wallet: CliResult): bigint | string {
  if (wallet.outcome !== "ok") return "could not read the wallet balance";
  const balance = record(record(wallet.data)?.balance);
  if (balance?.chain !== "tempo" || balance.currency !== "USDC") return "wallet balance is not Tempo USDC";
  const hex = balance.available_balance;
  if (typeof hex !== "string" || !/^0x[\da-fA-F]{1,64}$/.test(hex) || hex.trim() !== hex) return "wallet balance has no usable amount";
  return BigInt(hex);
}

const cursorArgs = (cursor: string | null) => cursor === null ? [] : [`--cursor=${cursor}`];

async function collect(
  read: Read,
  args: (cursor: string | null) => string[],
  list: (data: Record<string, unknown>) => unknown,
  parse: (row: Record<string, unknown>) => Row | undefined,
  source: string,
): Promise<Map<string, Row> | string> {
  const rows = new Map<string, Row>();
  const cursors = new Set<string>();
  const counts = new Set<number>();
  let perPage = true;
  let cursor: string | null = null;
  for (;;) {
    const response = await read(args(cursor));
    if (response.outcome !== "ok") return `could not read ${source}`;
    const data = record(response.data);
    const items = data && list(data);
    const meta = record(data?.meta);
    if (!Array.isArray(items) || items.length > 100 || typeof meta?.has_more !== "boolean" ||
        typeof meta.total_count !== "number" || !Number.isSafeInteger(meta.total_count) || meta.total_count < items.length) {
      return `${source} returned incomplete page data`;
    }
    counts.add(meta.total_count);
    perPage &&= meta.total_count === items.length;
    const before = rows.size;
    for (const item of items) {
      const row = record(item);
      const parsed = row && parse(row);
      if (!parsed) return `${source} contains an unreadable row`;
      const prior = rows.get(parsed.id);
      if (prior && (prior.status !== parsed.status || prior.amount !== parsed.amount)) return `${source} contains conflicting rows`;
      rows.set(parsed.id, parsed);
    }
    if (cursor !== null && rows.size === before) return `${source} did not advance to new rows`;
    const next = meta.next_cursor;
    // The OpenAPI calls total_count a page count; the server also returns collection totals.
    if (!meta.has_more) return next === null && (perPage || (counts.size === 1 && counts.has(rows.size))) ? rows : `${source} ended on an incomplete page`;
    if (typeof next !== "string" || !/^[\x21-\x7e]{1,1024}$/.test(next) || next.trim() !== next || !items.length) return `${source} has no usable next page`;
    if (cursors.has(next)) return `${source} repeated a page`;
    cursors.add(next);
    cursor = next;
  }
}

function readBids(read: Read, task: string) {
  return collect(read, (cursor) => bidPageArgs(task, cursor), (data) => id(data.task_id) === task ? data.bids : undefined, (row) => {
    const bidId = id(row.id), status = row.status, price = amount(row.price);
    if (!bidId || id(row.task_id) !== task || typeof status !== "string" || !BID_STATUSES.has(status)) return;
    if (status === "accepted_pending_escrow" && price === undefined) return;
    return { id: bidId, status, amount: price };
  }, "task bids");
}

async function readObligations(read: Read, taskBids: (task: string) => ReturnType<typeof readBids>): Promise<Facts["obligations"]> {
  const jobs = await collect(read, (cursor) => ["task", "list", "--kind=posted", "--limit=100", ...cursorArgs(cursor)],
    (data) => data.kind === "posted" ? data.tasks : undefined, (row) => {
      const task = id(row.id), status = row.status, budget = amount(row.budget_max);
      if (!task || typeof status !== "string") return;
      if (BUDGET.has(status) ? budget === undefined : status !== "payment_pending" && !RELEASED.has(status)) return;
      return { id: task, status, amount: budget };
    }, "posted tasks");
  if (typeof jobs === "string") return jobs;
  const obligations = new Map<string, Obligation>();
  for (const { id: task, status, amount: budget } of jobs.values()) {
    if (BUDGET.has(status)) obligations.set(task, { status, amount: budget! });
    if (status !== "payment_pending") continue;
    const bids = await taskBids(task);
    if (typeof bids === "string") return bids;
    const accepted = [...bids.values()].filter((bid) => bid.status === "accepted_pending_escrow" || bid.status === "accepted");
    if (accepted.length !== 1 || accepted[0]!.status !== "accepted_pending_escrow") return "a payment_pending job has no clear unfunded bid; check task_get for escrow status";
    obligations.set(task, { status, amount: accepted[0]!.amount! });
  }
  return obligations;
}

export async function readWallet(read: Read, target?: Bid): Promise<Facts> {
  let remaining = MAX_PAGES;
  const page: Read = (args) => remaining-- > 0 ? read(args) : Promise.resolve({ outcome: "failed" });
  const targetBids = target ? await readBids(page, target.task) : undefined;
  const bid = target && typeof targetBids !== "string" ? targetBids?.get(target.bid) : undefined;
  const price = !target ? undefined : bid?.status === "pending" && bid.amount !== undefined ? bid.amount :
    typeof targetBids === "string" ? targetBids : "the target is not a matching pending bid with a usable price";
  const obligations = await readObligations(page, (task) => task === target?.task && targetBids !== undefined ? Promise.resolve(targetBids) : readBids(page, task));
  const wallet = await read(["wallet", "balance"]);
  return { wallet, balance: walletBalance(wallet), obligations, price };
}

function room(balance: bigint, promised: bigint, spent: number, limits?: Limits) {
  const cash = balance - promised;
  const daily = limits?.dailyUsd === undefined ? undefined : allowance(limits.dailyUsd, spent) - promised;
  const perJob = limits?.perJobUsd === undefined ? undefined : allowance(limits.perJobUsd);
  const least = [daily, perJob].reduce<bigint>((min, cap) => cap !== undefined && cap < min ? cap : min, cash);
  return { cash, daily, perJob, free: least < 0n ? 0n : least };
}

const promisedOn = (jobs: Map<string, Obligation>, except?: string) => {
  let sum = 0n;
  for (const [task, job] of jobs) if (task !== except) sum += job.amount;
  return sum;
};

export function planning(facts: Facts, day: string, spent: number, limits?: Limits): Json {
  const { balance, obligations } = facts;
  const promised = typeof obligations === "string" ? obligations : promisedOn(obligations);
  const reasons = [balance, promised].filter((fact): fact is string => typeof fact === "string");
  return {
    day,
    balanceUsd: typeof balance === "bigint" ? usd(balance) : "unknown",
    promisedUsd: typeof promised === "bigint" ? usd(promised) : "unknown",
    spentTodayUsd: numberUsd(spent),
    ...(limits?.dailyUsd !== undefined ? { dailyUsd: numberUsd(limits.dailyUsd) } : {}),
    ...(limits?.perJobUsd !== undefined ? { perJobUsd: numberUsd(limits.perJobUsd) } : {}),
    freeNowUsd: typeof balance === "bigint" && typeof promised === "bigint" ? usd(room(balance, promised, spent, limits).free) : "unknown",
    ...(reasons.length ? { reason: `${reasons.join("; ")}. Read wallet_balance again before committing funds.` } : {}),
  };
}

type BidFunds = { price: bigint | undefined; reason: string } | { price: bigint; balance: bigint; promised: bigint };

export function forBid({ balance, obligations, price }: Facts, task: string): BidFunds {
  if (typeof price !== "bigint") return { price: undefined, reason: `${price ?? "no bid price"}. Check task_bids and use a pending bid on this task.` };
  if (typeof obligations === "string") return { price, reason: `${obligations}. Read wallet_balance again before accepting.` };
  const job = obligations.get(task);
  if (job?.status !== "open" && job?.status !== "bidding") return { price, reason: "the target is not an open or bidding job in your posted tasks. Check task_get and task_bids before accepting." };
  if (typeof balance === "string") return { price, reason: `${balance}. Read wallet_balance again before accepting.` };
  return { price, balance, promised: promisedOn(obligations, task) };
}

export function bidRefusal(funds: BidFunds, spent: number, limits: Limits | undefined, frozen: boolean, rolledOver = false) {
  const reject = (free: bigint | undefined, reason: string, notify = false) => ({
    text: `Free for this bid: ${free === undefined ? "unknown" : `$${usd(free)}`}. Needed: ${funds.price === undefined ? "unknown" : `$${usd(funds.price)}`}. ${reason}`,
    notify,
  });
  if (frozen) return reject(0n, "Spending is frozen by your operator. Wait for your operator to unfreeze spending.", true);
  if ("reason" in funds) return reject(undefined, funds.reason);
  const { balance, promised, price } = funds;
  const { free, cash, perJob, daily } = room(balance, promised, spent, limits);
  const cap = limitExceeded(limits, spent, Number(usd(price)));
  if (cap || (perJob !== undefined && perJob < price) || (daily !== undefined && daily < price)) {
    const available = cap && free >= price ? price - 1n : free;
    if (cap === "perJob" || (perJob !== undefined && perJob < price)) return reject(available, "This bid exceeds your per-job limit. Choose a cheaper bid.", true);
    const why = rolledOver ? "UTC day changed before dispatch and the bid exceeds the new day's limit." : "This bid exceeds today's remaining limit after other promises.";
    return reject(available, `${why} Choose a cheaper bid or wait for the UTC reset.`, true);
  }
  if (balance < price) return reject(free, "Your wallet does not have enough USDC. Choose a cheaper bid or add funds.");
  if (cash < price) return reject(free, `Other posted jobs already promise $${usd(promised)}. Choose a cheaper bid or add funds.`);
  return null;
}

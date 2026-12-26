import { bidPageArgs } from "./bid-pages.js";
import type { CliResult } from "./cli.js";
import { limitExceeded } from "./limits.js";
import { UUID } from "./tools.js";
import type { Json, Limits } from "./types.js";
import { quotedCash, readQuote, record, type BidTarget, type WalletRead } from "./wallet-quote.js";

const MICRO = 1_000_000n;
const HALF_CENT_LESS_UNIT = 4_999n;
const BUDGET = new Set(["pending_evaluation", "blocked_on_submission_fee_debt", "open", "bidding"]);
const RELEASED = new Set([
  "assigned", "awaiting_stake", "unassigned", "in_progress", "under_review", "disputed", "remedied", "abandoned",
  "complete", "disbursement_pending", "settled", "cancelled", "rejected", "expired",
]);
const BID_STATUSES = new Set(["pending", "accepted_pending_escrow", "accepted", "rejected", "withdrawn", "expired"]);
const id = (value: unknown) => typeof value === "string" && value.length === 36 && UUID.test(value) ? value.toLowerCase() : undefined;

type Row = { id: string; status: string; amount?: bigint };
type Obligation = { status: string; amount: bigint; cash: bigint };
type Facts = {
  wallet: CliResult;
  balance: bigint | string;
  obligations: Map<string, Obligation> | string;
};
function amount(value: unknown): bigint | undefined {
  if (typeof value !== "string" || value.length > 80) return;
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(value);
  if (!match || match[0] !== value) return;
  const amount = BigInt(match[1]!) * MICRO + BigInt((match[2] ?? "").padEnd(6, "0"));
  return amount;
}

function positive(value: unknown): bigint | undefined {
  const n = amount(value);
  return n && n > 0n ? n : undefined;
}

function upper(value: bigint): bigint {
  return value + HALF_CENT_LESS_UNIT;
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
  read: WalletRead,
  args: (cursor: string | null) => string[],
  list: (data: Record<string, unknown>) => unknown,
  parse: (row: Record<string, unknown>) => Row | undefined,
  source: string,
): Promise<Map<string, Row> | string> {
  const rows = new Map<string, Row>();
  const cursors = new Set<string>();
  let count: number | undefined;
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
    if (count !== undefined && count !== meta.total_count) return `${source} changed its collection count`;
    count = meta.total_count;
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
    if (!meta.has_more) return (next === null || next === undefined) && rows.size === count ? rows : `${source} ended on an incomplete page`;
    if (typeof next !== "string" || !/^[\x21-\x7e]{1,1024}$/.test(next) || next.trim() !== next || !items.length) return `${source} has no usable next page`;
    if (cursors.has(next)) return `${source} repeated a page`;
    if (rows.size >= count) return `${source} has more pages than its collection count`;
    cursors.add(next);
    cursor = next;
  }
}

function readBids(read: WalletRead, task: string) {
  return collect(read, (cursor) => bidPageArgs(task, cursor), (data) => id(data.task_id) === task ? data.bids : undefined, (row) => {
    const bidId = id(row.id), status = row.status, price = positive(row.price);
    if (!bidId || id(row.task_id) !== task || typeof status !== "string" || !BID_STATUSES.has(status)) return;
    if (status === "accepted_pending_escrow" && price === undefined) return;
    return { id: bidId, status, amount: price };
  }, "task bids");
}

const hash = (v: unknown): v is string => typeof v === "string" && v.length === 66 && /^0x[0-9a-f]{64}$/i.test(v) && !/^0x0{64}$/i.test(v);
const LIVE_PAYMENT = new Set(["pending_hold", "held", "disbursement_pending", "disbursed"]);

export async function settlement(read: WalletRead, task: string, bidPrice: bigint) {
  const reply = await read(["task", "get", "--", task]);
  const job = record(record(reply.data)?.task);
  if (reply.outcome !== "ok" || !job || id(job.id) !== task) return `could not read settlement for posted task ${task}`;
  const payment = record(job.settlement);
  if (!payment) return { funded: false };
  const escrow = payment.escrow_id;
  const confirmed = amount(payment.amount) === bidPrice && typeof payment.payment_status === "string" && LIVE_PAYMENT.has(payment.payment_status) &&
    hash(escrow) && hash(job.escrow_id) && escrow.toLowerCase() === job.escrow_id.toLowerCase() && hash(payment.escrow_hold_tx_hash);
  return { funded: confirmed, fee: amount(payment.completion_fee) };
}

async function readObligations(read: WalletRead, target?: BidTarget): Promise<Facts["obligations"]> {
  const jobs = await collect(read, (cursor) => ["task", "list", "--kind=posted", "--limit=100", ...cursorArgs(cursor)],
    (data) => data.kind === "posted" ? data.tasks : undefined, (row) => {
      const task = id(row.id), status = row.status, budget = positive(row.budget_max);
      if (!task || typeof status !== "string") return;
      if (BUDGET.has(status) ? budget === undefined : status !== "payment_pending" && !RELEASED.has(status)) return;
      return { id: task, status, amount: budget };
    }, "posted tasks");
  if (typeof jobs === "string") return jobs;
  const obligations = new Map<string, Obligation>();
  for (const { id: task, status, amount: budget } of jobs.values()) {
    if (BUDGET.has(status)) obligations.set(task, { status, amount: upper(budget!), cash: upper(budget!) });
    if (status !== "payment_pending" || task === target?.task) continue;
    const bids = await readBids(read, task);
    if (typeof bids === "string") return bids;
    const accepted = [...bids.values()].filter((bid) => bid.status === "accepted_pending_escrow" || bid.status === "accepted");
    if (accepted.length !== 1 || !accepted[0]!.amount) return "a payment_pending job has no usable bid price; check task_get for escrow status";
    const payment = await settlement(read, task, accepted[0]!.amount!);
    if (typeof payment === "string") return payment;
    if (payment.funded) continue;
    const deposit = upper(accepted[0]!.amount!);
    const cash = payment.fee === undefined ? deposit * 2n : deposit + upper(payment.fee);
    obligations.set(task, { status, amount: deposit, cash });
  }
  return obligations;
}

export async function readWallet(read: WalletRead): Promise<Facts> {
  const obligations = await readObligations(read);
  const wallet = await read(["wallet", "balance"]);
  return { wallet, balance: walletBalance(wallet), obligations };
}

type Promises = { deposit: bigint; cash: bigint };

function dailyAllowance(limit: number, spent: number): bigint {
  const proposed = allowance(limit, spent);
  const exceeds = (units: bigint) => spent + Number(usd(units)) > limit;
  if (proposed <= 0n || !exceeds(proposed)) return proposed;
  let low = 0n, high = proposed;
  while (high - low > 1n) {
    const mid = (low + high) / 2n;
    if (exceeds(mid)) high = mid;
    else low = mid;
  }
  return low;
}

function room(balance: bigint, promised: Promises, spent: number, limits?: Limits) {
  const cash = balance - promised.cash;
  const daily = limits?.dailyUsd === undefined ? undefined : dailyAllowance(limits.dailyUsd, spent) - promised.deposit;
  const perJob = limits?.perJobUsd === undefined ? undefined : allowance(limits.perJobUsd);
  const least = [daily, perJob].reduce<bigint>((min, cap) => cap !== undefined && cap < min ? cap : min, cash);
  return { cash, daily, perJob, free: least < 0n ? 0n : least };
}

const promisedOn = (jobs: Map<string, Obligation>, except?: string): Promises => {
  let deposit = 0n, cash = 0n;
  for (const [task, job] of jobs) if (task !== except) { deposit += job.amount; cash += job.cash; }
  return { deposit, cash };
};

export function planning(facts: Facts, day: string, spent: number, limits?: Limits): Json {
  const { balance, obligations } = facts;
  const promised = typeof obligations === "string" ? obligations : promisedOn(obligations);
  const reasons = [balance, promised].filter((fact): fact is string => typeof fact === "string");
  return {
    day,
    balanceUsd: typeof balance === "bigint" ? usd(balance) : "unknown",
    promisedUsd: typeof promised !== "string" ? usd(promised.deposit) : "unknown",
    spentTodayUsd: numberUsd(spent),
    ...(limits?.dailyUsd !== undefined ? { dailyUsd: numberUsd(limits.dailyUsd) } : {}),
    ...(limits?.perJobUsd !== undefined ? { perJobUsd: numberUsd(limits.perJobUsd) } : {}),
    freeNowUsd: typeof balance === "bigint" && typeof promised !== "string" ? usd(room(balance, promised, spent, limits).free) : "unknown",
    ...(reasons.length ? { reason: `${reasons.join("; ")}. Read wallet_balance again before committing funds.` } : {}),
  };
}

type BidFunds = { debit?: bigint; reason: string } | { debit: bigint; deposit: bigint; balance: bigint; promised: Promises };

export async function readBidFunds(read: WalletRead, target: BidTarget): Promise<BidFunds> {
  const bids = await readBids(read, target.task);
  if (typeof bids === "string") return { reason: `${bids}. Check task_bids before accepting.` };
  const bid = bids.get(target.bid);
  if (bid?.status !== "pending" || bid.amount === undefined) return { reason: "The target is not a matching pending bid. Check task_bids before accepting." };
  const obligations = await readObligations(read, target);
  const quote = await readQuote(read, target);
  if (typeof quote === "string") return { reason: quote };
  const { deposit, debit } = quote;
  if (typeof obligations === "string") return { debit, reason: `${obligations}. Read wallet_balance again before accepting.` };
  const job = obligations.get(target.task);
  if (job?.status !== "open" && job?.status !== "bidding") return { debit, reason: "The target is not an open or bidding job in your posted tasks. Check task_get and task_bids before accepting." };
  const balance = await quotedCash(read, quote);
  if (typeof balance === "string") return { debit, reason: balance };
  return { debit, deposit, balance, promised: promisedOn(obligations, target.task) };
}

export function bidRefusal(funds: BidFunds, spent: number, limits: Limits | undefined, frozen: boolean, rolledOver = false) {
  const reject = (free: bigint | undefined, reason: string, notify = false, needed = funds.debit) => ({
    text: `Free for this bid: ${free === undefined ? "unknown" : `$${usd(free)}`}. Needed: ${needed === undefined ? "unknown" : `$${usd(needed)}`}. ${reason}`,
    notify,
  });
  if (frozen) return reject(0n, "Spending is frozen by your operator. Wait for your operator to unfreeze spending.", true);
  if ("reason" in funds) return reject(undefined, funds.reason);
  const { balance, promised, deposit, debit } = funds;
  const { free, cash, perJob, daily } = room(balance, promised, spent, limits);
  const cap = limitExceeded(limits, spent, Number(usd(deposit)));
  if (cap || (perJob !== undefined && perJob < deposit) || (daily !== undefined && daily < deposit)) {
    const available = cap && free >= deposit ? deposit - 1n : free;
    if (cap === "perJob" || (perJob !== undefined && perJob < deposit)) return reject(available, "This bid exceeds your per-job limit. Choose a cheaper bid.", true, deposit);
    const why = rolledOver ? "UTC day changed before dispatch and the bid exceeds the new day's limit." : "This bid exceeds today's remaining limit after other promises.";
    return reject(available, `${why} Choose a cheaper bid or wait for the UTC reset.`, true, deposit);
  }
  if (balance < debit) return reject(cash < 0n ? 0n : cash, "Your wallet does not have enough of the quoted token. Choose a cheaper bid or add funds.");
  if (cash < debit) return reject(cash < 0n ? 0n : cash, `Other posted jobs already promise up to $${usd(promised.cash)}. Choose a cheaper bid or add funds.`);
  return null;
}

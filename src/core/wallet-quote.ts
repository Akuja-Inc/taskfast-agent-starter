import type { CliResult } from "./cli.js";

export type BidTarget = { task: string; bid: string };
export type WalletRead = (args: string[]) => Promise<CliResult>;
type Quote = { chain: number; token: string; poster: string; deposit: bigint; debit: bigint };

export const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

const MAX_UNITS = (1n << 256n) - 1n;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const ZERO_ADDRESS = "0x" + "0".repeat(40);
const BALANCE_OF = "balanceOf(address)(uint256)";

function units(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !/^\d{1,78}$/.test(value) || value.trim() !== value) return;
  const amount = BigInt(value);
  return amount <= MAX_UNITS ? amount : undefined;
}

export async function readQuote(read: WalletRead, target: BidTarget): Promise<Quote | string> {
  const { data, outcome } = await read(["bid", "escrow-quote", "--", target.bid]);
  if (outcome !== "ok") return "Could not read exact escrow terms for this bid. Accepting bids requires TaskFast CLI 4.1.0 or later. If you already have it, check task_bids and the settlement venue.";
  const q = record(data);
  const deposit = units(q?.deposit_base), debit = units(q?.total_debit_base);
  const chain = q?.chain_id, token = q?.token_address, poster = q?.poster_address;
  if (q?.task_id !== target.task || q.bid_id !== target.bid || q.decimals !== 6 ||
      typeof chain !== "number" || !Number.isSafeInteger(chain) || chain <= 0 ||
      typeof token !== "string" || token.length !== 42 || !ADDRESS.test(token) || token === ZERO_ADDRESS ||
      typeof poster !== "string" || poster.length !== 42 || !ADDRESS.test(poster) || poster === ZERO_ADDRESS ||
      !deposit || debit === undefined || debit < deposit) return "The escrow quote did not identify matching, exact terms. Check task_bids before accepting.";
  return { chain, poster, token, deposit, debit };
}

export async function onChain(read: WalletRead, chain: number): Promise<boolean> {
  const reply = await read(["cast", "rpc", "--", "eth_chainId"]);
  const node = record(reply.data);
  return reply.outcome === "ok" && node?.method === "eth_chainId" && typeof node.result === "string" &&
    /^0x[0-9a-fA-F]{1,16}$/.test(node.result) && node.result.trim() === node.result && BigInt(node.result) === BigInt(chain);
}

export async function quotedCash(read: WalletRead, quote: Quote): Promise<bigint | string> {
  if (!(await onChain(read, quote.chain))) return "Could not verify the wallet balance on the bid's quoted chain. Check the settlement venue before accepting.";
  const reply = await read(["cast", "call", "--", quote.token, BALANCE_OF, quote.poster]);
  const balance = record(reply.data);
  const amount = Array.isArray(balance?.decoded) && balance.decoded.length === 1 ? units(balance.decoded[0]) : undefined;
  const raw = balance?.raw;
  if (reply.outcome !== "ok" || balance?.to !== quote.token || balance.sig !== BALANCE_OF || amount === undefined ||
      typeof raw !== "string" || raw.length !== 66 || !/^0x[0-9a-fA-F]{64}$/.test(raw) || BigInt(raw) !== amount) {
    return "Could not read the balance of the quoted token in the poster's wallet. Check funds for that token before accepting.";
  }
  return amount;
}

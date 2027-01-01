// escrow_sign after an unclear outcome, as pure functions: what `escrow sign --dry-run` proves, when the next call
// does anything, and what the agent and operator are told. A repeat needs proof that no deposit was sent or can still
// be sent; anything short of that keeps the action as it is.
import type { CliResult } from "./cli.js";
import type { Action } from "./money.js";
import type { BidTarget } from "./wallet-quote.js";

export const MAX_TRIES = 5;
const PACE_MS = 60_000;

export type FundingState = { funded: true } | { openBy: number } | { unreadable: true };

// `openBy` comes only from a v4 reply for this bid. A legacy venue answers with a salt: its escrow id is new on each
// call, so a second open would be a second deposit, and it proves nothing.
export function fundingState(reply: CliResult, target: BidTarget): FundingState {
  const data = reply.outcome === "ok" && reply.data && typeof reply.data === "object" && !Array.isArray(reply.data) ? reply.data : undefined;
  if (data?.action === "already_funded") return { funded: true };
  const { action, bid_id, task_id, task_ref, revision, open_deadline } = data ?? {};
  const same = (value: unknown, expected: string) => typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
  if (data && action === "would_sign_escrow" && !("salt" in data) && same(bid_id, target.bid) && same(task_id, target.task) &&
      typeof task_ref === "string" && /^0x[0-9a-f]{64}$/i.test(task_ref) && Number.isInteger(revision) &&
      typeof open_deadline === "number" && Number.isSafeInteger(open_deadline) && open_deadline > 0) return { openBy: open_deadline };
  return { unreadable: true };
}

// The time before which a call does nothing. The first repeat after a proven not-sent answer does not wait.
export function nextCall(action: Action): number {
  if (action.status === "failed" && action.funding?.tries === 1) return 0;
  return Math.max(Date.parse(action.at), Date.parse(action.funding?.checkedAt ?? action.at)) + PACE_MS;
}

export function fundingNote(action: Action, now: Date): string {
  const at = nextCall(action);
  const when = at <= now.getTime() ? "now" : `at ${new Date(at).toISOString()}`;
  if ((action.funding?.tries ?? 1) >= MAX_TRIES) return `The kit sends no more deposits for this bid. Your operator has been told. Call escrow_sign again ${when} to check if it is funded.`;
  const lead = action.status === "failed" ? "No deposit was sent." : "It is not known if the deposit was sent; the kit checks before it sends.";
  return `${lead} Call escrow_sign again ${when}. The kit never sends a second deposit.`;
}

export const FUNDING_UNCERTAIN = "the escrow funding may have reached the server. It stays counted. escrow_sign checks before it sends again, and never sends a second deposit.";

// The ledger key of an escrow holds its bid and not its task, so a note with no saved task names only the bid.
export const stuckText = ({ task, bid }: { task?: string; bid: string }): string =>
  `Escrow funding for ${task ? `task ${task}, ` : ""}bid ${bid} is not confirmed after ${MAX_TRIES} tries, so the kit sends no more. ${task ? "" : "Find the task of this bid, "}${task ? "Run" : "run"} \`taskfast task get -- ${task ?? "<task>"}\` in the agent folder and read data.task.settlement.`;

export const escrowText = (key: string, action: Action | undefined, task?: string): string =>
  (action?.funding?.tries ?? 1) >= MAX_TRIES ? stuckText({ task, bid: key.slice("escrow:".length) }) : FUNDING_UNCERTAIN;

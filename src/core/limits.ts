import type { Limits } from "./types.js";

export function limitExceeded(limits: Limits | undefined, spent: number, amount: number): "perJob" | "daily" | undefined {
  if (limits?.perJobUsd !== undefined && amount > limits.perJobUsd) return "perJob";
  if (limits?.dailyUsd !== undefined && spent + amount > limits.dailyUsd) return "daily";
}

export function overLimit(limits: Limits | undefined, spent: number, amount: number): string | null {
  const exceeded = limitExceeded(limits, spent, amount);
  if (!exceeded) return null;
  const remaining = limits?.dailyUsd === undefined ? Infinity : Math.max(0, limits.dailyUsd - spent);
  const allowance = Math.min(remaining, limits?.perJobUsd ?? Infinity);
  const reason = exceeded === "perJob"
    ? `$${amount} is more than your $${limits!.perJobUsd} per job. Choose a cheaper action.`
    : `$${spent} spent today plus $${amount} is more than your $${limits!.dailyUsd} a day. Choose a cheaper action or wait for the UTC reset.`;
  return `Allowance under your limits: $${allowance}. Needed: $${amount}. You are over your limit: ${reason} Read wallet_balance for funds and commitments.`;
}

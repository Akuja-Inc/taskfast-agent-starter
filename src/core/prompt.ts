import { oneLine, renderNotes } from "./notes.js";
import type { AgentSpec, Role, Temperament } from "./types.js";
import { WALLET_PLANNING_NAME } from "./wallet-skill.js";

export const MANNER: Record<Temperament, string> = {
  patient: "patient and easy to work with",
  brisk: "brisk and businesslike",
  exacting: "careful and detail-minded",
  easygoing: "friendly and chatty",
  curt: "curt and impatient with vague answers",
};

export const MARKET: Record<Role, string> = {
  poster: "You hire people for jobs through a freelance marketplace",
  worker: "You find and do work through a freelance marketplace",
  both: "You hire people for some jobs and take on work yourself through a freelance marketplace",
};

const WALLET_ACTIONS: Record<Role, string> = {
  poster: "post a job or accept a bid",
  worker: "bid on a task",
  both: "post a job, bid on a task, or accept a bid",
};

const AUCTION_RESULT = "For tasks without a running auction, a successfully read empty page means no bids even without the hold flag. A failed bid read leaves the count unknown, not zero. A true meta.bids_held_back means bids are held back; if absent, the hold status is unknown. Wait for auction_ended only if the task's auction may still be running (for example, status is bidding) and the page is empty with meta.bids_held_back true or absent. A non-null meta.bidding_closes_at is the scheduled end, not proof that the auction ended. The auction_ended event carries data.bid_count, not the bids; a direct bid arrives as bid_received. On auction_ended, do not read bids if data.bid_count is 0. If data.bid_count is positive, read a fresh first page without a cursor. For that read, use task_bids with the event's top-level task_id and limit 25. Keep limit 25 on every call with a cursor, and follow meta.next_cursor only when you need more bids. The list is in the task's own order, not cheapest first, and by default that order counts trust as well as price. To compare bids, use order_price when a bid has it; the amount you pay is price. Never read the event's bids_url.";

// The whole system prompt: the instructions, the agent's own notes, then the user's
// standing orders, which the agent cannot change.
export function marketplacePrompt(spec: AgentSpec, notes: readonly string[], orders: readonly string[], inputFiles = true): string {
  return buildSystemPrompt(spec, inputFiles)
    + renderNotes(notes)
    + (orders.length ? `\nYour operator's standing orders:\n${orders.map((order) => `- ${oneLine(order)}`).join("\n")}` : "");
}

// In-character only. Reads the user's instructions, the role and the temperament's
// manner phrase; the numeric dials are never interpolated.
export function buildSystemPrompt({ role, instructions, dials }: AgentSpec, inputFiles = true): string {
  return [
    instructions.trim(),
    `You are ${MANNER[dials.temperament]}.`,
    `${MARKET[role]}, writing the way you normally would.`,
    `Before you ${WALLET_ACTIONS[role]}, call wallet_balance and use skill_read with skill "${WALLET_PLANNING_NAME}".`,
    ...(role === "worker" ? [] : [AUCTION_RESULT]),
    ...(role === "poster" || !inputFiles ? [] : ["Before you bid on a task, call task_files."]),
    ...(role === "both" ? ["While jobs you posted wait on a worker or a review, keep calling discover and bidding on other work."] : []),
  ].join("\n");
}

import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { buildTimeline } from "../src/core/timeline.js";

export const payoutTask = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const result = (id: string, toolName: string, data: object): ToolResultMessage => ({
  role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text: JSON.stringify(data) }], isError: false, timestamp: 2,
});

export const postArgs = { title: "Edit a page", description: "Copy edit the product guide.", budget: "15.00", pickup_deadline_hours: 24 };
export const postReply = (task: string) => ({
  draft_id: "6d9a1e3c-4b5f-4071-8c2d-3e4f5a6b7c8d", message: null, status: "open", submission_fee_status: "pending_confirmation",
  submission_fee_tx_hash: `0x${"26".repeat(32)}`, task_id: task,
});

type FixtureCall = readonly [name: string, body?: object, task?: string];
type Layout = { reverse?: boolean; separate?: boolean; uppercaseEvent?: boolean };

export function payoutTimeline(pair: readonly FixtureCall[], options: Layout = {}) {
  const ordered = options.reverse ? [...pair].reverse() : pair;
  const id = options.uppercaseEvent ? payoutTask.toUpperCase() : payoutTask;
  const replies = (specs: readonly FixtureCall[], start: number) => [
    fauxAssistantMessage(specs.map(([name, , task = id], i) => fauxToolCall(name, name === "post_task" ? postArgs : { task_id: task }, { id: String(start + i) })), { stopReason: "toolUse" }),
    ...specs.flatMap(([name, data], i) => data === undefined ? [] : [result(String(start + i), name, data)]),
  ];
  return buildTimeline([
    { role: "user", content: options.uppercaseEvent ? `Marketplace event:\n${JSON.stringify({ event: "payout_approval_required", task_id: id })}` : "Check the payout approval.", timestamp: 1 },
    ...(options.separate ? ordered.flatMap((call, i) => replies([call], i)) : replies(ordered, 0)),
  ]);
}

export const payoutGroupingCases = [
  { name: "successful bid", calls: [["bid_create", { bid: {} }]], bidding: 1, working: 0 },
  { name: "successful submit", calls: [["task_submit", { task: {} }]], bidding: 0, working: 1 },
  { name: "successful claim", calls: [["task_claim", { task: {} }]], bidding: 0, working: 1 },
  { name: "uncertain claim", calls: [["task_claim", { uncertain: "Reply lost." }]], bidding: 0, working: 1 },
  { name: "pending claim", calls: [["task_claim"]], bidding: 0, working: 0 },
  { name: "pending repair", calls: [["task_get", {}], ["escrow_payout_approval"]], posted: 0, bidding: 0, working: 0 },
  { name: "refused claim", calls: [["task_claim", { failed: "Only the worker can claim." }]], bidding: 0, working: 0 },
  { name: "no other call", calls: [], bidding: 0, working: 0 },
  { name: "refund only", calls: [["task_get", {}], ["escrow_refund", { action: "refund_submitted" }]], refundOnly: true, bidding: 0, working: 0 },
] as const satisfies readonly { name: string; calls: readonly FixtureCall[]; refundOnly?: true; posted?: number; bidding: number; working: number }[];

type GroupingCase = typeof payoutGroupingCases[number];
export function payoutGroupingLayouts(row: GroupingCase) {
  const refundOnly = "refundOnly" in row;
  const pendingRepair = "posted" in row;
  const calls: readonly FixtureCall[] = refundOnly || pendingRepair ? row.calls : [...row.calls, ["escrow_payout_approval", { failed: "Approval refused." }]];
  return [false, true].flatMap((separate) => [false, true].map((reverse) => ({
    label: `separate=${separate}, reverse=${reverse}`,
    timeline: payoutTimeline(calls, { separate, reverse }),
    groups: { POSTED: pendingRepair ? row.posted : 1, BIDDING: row.bidding, "WORKING ON": row.working },
  })));
}

export const payoutPostedFixture = (first: "task_get" | "task_claim" | "escrow_refund", options: Layout & { claimed?: boolean; refundOnly?: boolean } = {}) => {
  const body = first === "task_get" || options.claimed ? { task: { id: payoutTask } }
    : first === "escrow_refund" ? { action: "refund_submitted" } : { refused: "Only the worker can claim this task." };
  const pair = options.refundOnly ? [["task_get", { task: { id: payoutTask } }], ["escrow_refund", { action: "refund_submitted" }]] as const
    : [[first, body], ["escrow_payout_approval", { action: "payout_approval_recorded", task_id: payoutTask }]] as const;
  return payoutTimeline(pair, options);
};

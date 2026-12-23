import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { buildTimeline } from "../src/core/timeline.js";

export const payoutTask = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const result = (id: string, toolName: string, data: object): ToolResultMessage => ({
  role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text: JSON.stringify(data) }], isError: false, timestamp: 2,
});

export const payoutPostedFixture = (first: "task_get" | "task_claim" | "escrow_refund", options: { reverse?: boolean; claimed?: boolean; uppercaseEvent?: boolean; refundOnly?: boolean; separate?: boolean } = {}) => {
  const body = first === "task_get" || options.claimed ? { task: { id: payoutTask } }
    : first === "escrow_refund" ? { action: "refund_submitted" } : { refused: "Only the worker can claim this task." };
  const pair = options.refundOnly ? [["task_get", { task: { id: payoutTask } }], ["escrow_refund", { action: "refund_submitted" }]] as const
    : [[first, body], ["escrow_payout_approval", { action: "payout_approval_recorded", task_id: payoutTask }]] as const;
  const ordered = options.reverse ? [...pair].reverse() : pair;
  const id = options.uppercaseEvent ? payoutTask.toUpperCase() : payoutTask;
  const calls = ordered.map(([name], i) => fauxToolCall(name, { task_id: id }, { id: String(i) }));
  const results = ordered.map(([name, data], i) => result(String(i), name, data));
  const reply = (parts: typeof calls) => fauxAssistantMessage(parts, { stopReason: "toolUse" });
  return buildTimeline([
    { role: "user", content: options.uppercaseEvent ? `Marketplace event:\n${JSON.stringify({ event: "payout_approval_required", task_id: id })}` : "Check the payout approval.", timestamp: 1 },
    ...(options.separate ? calls.flatMap((call, i) => [reply([call]), results[i]!]) : [reply(calls), ...results]),
  ]);
};

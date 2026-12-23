import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { buildTimeline } from "../src/core/timeline.js";

export const payoutTask = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const result = (id: string, toolName: string, data: object): ToolResultMessage => ({
  role: "toolResult", toolCallId: id, toolName, content: [{ type: "text", text: JSON.stringify(data) }], isError: false, timestamp: 2,
});

export const payoutPostedFixture = (first: "task_get" | "task_claim") => buildTimeline([
  { role: "user", content: "Check the payout approval.", timestamp: 1 },
  fauxAssistantMessage([
    fauxToolCall(first, { task_id: payoutTask }, { id: "first" }),
    fauxToolCall("escrow_payout_approval", { task_id: payoutTask }, { id: "repair" }),
  ], { stopReason: "toolUse" }),
  result("first", first, first === "task_get" ? { task: { id: payoutTask } } : { refused: "Only the worker can claim this task." }),
  result("repair", "escrow_payout_approval", { action: "payout_approval_recorded", task_id: payoutTask }),
]);

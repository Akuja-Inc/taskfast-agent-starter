import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { openAgentKit } from "../../test/agent-kit.js";
import { workTranscript } from "../../test/work-conversation.js";
import { cliOutcome } from "./cli.js";
import { buildTimeline } from "./timeline.js";

const HASH = `0x${"ab".repeat(32)}`;
const stdout = JSON.stringify({ ok: false, error: { code: "handed_in_clock_not_started", message: "work handed in, review clock not confirmed started", partial: { signed_tx_hash: HASH } } });

it("carries the review-clock hash of an unconfirmed hand-in into the stored tool result and the console timeline", async (test) => {
  const task = "11111111-1111-4111-8111-111111111111";
  const { agent, faux } = await openAgentKit(test, { base: "careful-worker", replies: [
    [["discover"], () => ({ outcome: "ok", data: { tasks: [] } })],
    [["task", "submit", "--summary=Done", "--", task], () => cliOutcome(stdout, "exit 8")],
  ] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Done" }, { id: "hand-in" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Handed in."),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  const transcript = await workTranscript(agent, 50);
  const stored = transcript.find((message) => message.role === "toolResult" && message.toolCallId === "hand-in");
  expect(JSON.stringify(stored)).toContain(HASH);
  const call = buildTimeline(transcript).flatMap((turn) => turn.replies).flatMap((reply) => reply.calls).find((c) => c.id === "hand-in");
  expect(call).toMatchObject({ outcome: "uncertain", error: expect.stringContaining(HASH) });
}, 30_000);

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { example } from "../../test/example.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "./agent.js";
import { cliOutcome, type CliResult } from "./cli.js";
import { parseAgentSpec } from "./spec.js";
import { buildTimeline } from "./timeline.js";
import { workTranscript } from "../../test/work-conversation.js";

const HASH = `0x${"ab".repeat(32)}`;
const stdout = JSON.stringify({ ok: false, error: { code: "handed_in_clock_not_started", message: "work handed in, review clock not confirmed started", partial: { signed_tx_hash: HASH } } });

it("carries the review-clock hash of an unconfirmed hand-in into the stored tool result and the console timeline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "clock-hash-"));
  const task = "11111111-1111-4111-8111-111111111111";
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  let agent: MarketplaceAgent | undefined;
  try {
    agent = await openMarketplaceAgent({
      storePath: join(dir, "state.sqlite"),
      runtime: { env: "staging", configPath: join(dir, "config.json") },
      spec: { ...parseAgentSpec(example("careful-worker")), model: "faux:test" },
      models,
      command: async (_runtime, args): Promise<CliResult> =>
        args[0] === "me" ? { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } } : cliOutcome(stdout, "exit 8"),
    });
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
  } finally {
    await agent?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

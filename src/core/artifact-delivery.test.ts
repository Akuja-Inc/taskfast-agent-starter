import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { openAgentKit, type Reply } from "../../test/agent-kit.js";
import type { MarketplaceAgent } from "./agent.js";
import { artifacts, mediaDigest, saveMedia } from "./artifacts.js";

vi.setConfig({ testTimeout: 30_000 });

const discover: Reply = [["discover"], () => ({ outcome: "ok", data: { tasks: [] } })];

it.for(["submit", "remedy"] as const)("dispatches the pre-reservation bytes for a %s even when the media file changes during cleanup", async (kind, test) => {
  const task = "11111111-1111-4111-8111-111111111111";
  const agentId = "33333333-3333-4333-8333-333333333333";
  const uploadId = "550e8400-e29b-41d4-a716-446655440001";
  const bytes = Buffer.from("%PDF-test delivery");
  const media = `media:${mediaDigest(bytes)}.pdf`;
  const input = { task_id: task, summary: "Done", artifacts: [{ name: "report.pdf", media }] };
  const plan = artifacts(input.artifacts, task);
  let agent: MarketplaceAgent | undefined;
  const steps: [request: string, actions: string[]][] = [];
  const record = async (request: string) => {
    steps.push([request, Object.values((await agent!.status()).actions).map((action) => action.status)]);
  };
  const kit = await openAgentKit(test, { base: "careful-worker", replies: [
    discover,
    [["artifact", "list", "--limit=100", "--", task], async () => {
      await record("list");
      writeFileSync(join(kit.dir, ".pi-state/media", `${mediaDigest(bytes)}.pdf`), "changed source");
      return { outcome: "ok", data: { artifacts: [{ id: uploadId, uploaded_by_id: agentId }] } };
    }],
    [["artifact", "delete", "--", task, uploadId], async () => {
      await record("delete");
      return { outcome: "ok" };
    }],
    [["task", kind, "--summary=Done", `--artifact=${plan[0]!.path}`, "--", task], async () => {
      await record(kind);
      return { outcome: "ok", data: { accepted: true } };
    }, [{ path: plan[0]!.path, bytes }]],
  ] });
  agent = kit.agent;
  saveMedia(kit.dir, "application/pdf", bytes.toString("base64"));
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall(`task_${kind}`, input)], { stopReason: "toolUse" }),
    fauxAssistantMessage("Delivered."),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  expect(steps).toEqual(kind === "submit" ? [["list", []], ["delete", []], ["submit", ["reserved"]]] : [["remedy", ["reserved"]]]);
  expect(Object.values((await agent.status()).actions).map((action) => action.status)).toEqual(["done"]);
});

it.for(["submit", "remedy"] as const)("refuses an input file handle on another task's %s and delivers it on its own", async (kind, test) => {
  const [home, other] = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const bytes = Buffer.from("%PDF-input file");
  const handle = `input:${home}/${mediaDigest(bytes)}.pdf`;
  const files = [{ path: artifacts([{ name: "report.pdf", media: handle }], home)[0]!.path, bytes }];
  const calls: string[][] = [];
  const results: unknown[] = [];
  const list = ["artifact", "list", "--limit=100", "--", home];
  const deliver = ["task", kind, "--summary=Done", `--artifact=${files[0]!.path}`, "--", home];
  const { agent, dir, faux } = await openAgentKit(test, { base: "careful-worker", replies: [
    discover,
    [list, () => { calls.push(list); return { outcome: "ok", data: { artifacts: [] } }; }],
    [deliver, () => { calls.push(deliver); results.push(files); return { outcome: "ok", data: { accepted: true } }; }, files],
  ] });
  saveMedia(dir, "application/pdf", bytes.toString("base64"), home);
  const send = (task: string) => fauxToolCall(`task_${kind}`, { task_id: task, summary: "Done", artifacts: [{ name: "report.pdf", media: handle }] });
  faux.setResponses([
    fauxAssistantMessage([send(other)], { stopReason: "toolUse" }),
    fauxAssistantMessage("Refused."),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  expect(calls).toEqual([]);
  expect(Object.keys((await agent.status()).actions)).toEqual([]);
  faux.setResponses([
    fauxAssistantMessage([send(home)], { stopReason: "toolUse" }),
    fauxAssistantMessage("Delivered."),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  expect(calls).toEqual(kind === "submit" ? [list, deliver] : [deliver]);
  expect(results).toEqual([[{ path: expect.stringContaining(`/${home}/`), bytes }]]);
});

import { existsSync } from "node:fs";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, onTestFailed, onTestFinished, vi } from "vitest";
import { openAgentKit, strictCli, type Reply } from "./agent-kit.js";

// Most cases open a real store, which is slow on a busy host.
vi.setConfig({ testTimeout: 30_000 });

const task = "11111111-1111-4111-8111-111111111111";
const taskGet = ["task", "get", "--", task];
const found: Reply = [taskGet, () => ({ outcome: "ok", data: { task: { id: task, status: "open" } } })];
const runtime = { env: "staging", configPath: "/kit/config.json" } as const;
// Filled by the cases that run an agent, and read by the cases after them, so this file runs in order.
const ended: Awaited<ReturnType<typeof openAgentKit>>[] = [];

async function readTask(replies?: Reply[]) {
  const kit = await openAgentKit({ replies });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_get", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Read.")]);
  await kit.agent.operator.message({ requestId: "read", text: "Read the task." });
  await kit.agent.waitForIdle();
  ended.push(kit);
  return { ...kit, transcript: JSON.stringify(await kit.agent.transcript(10)) };
}

describe("AGENTS.md: a fake matches the whole request and records each unexpected one", () => {
  it("answers the listed request", async () => {
    const cli = strictCli(runtime, [found]);
    expect(await cli.command({ ...runtime }, [...taskGet])).toEqual({ outcome: "ok", data: { task: { id: task, status: "open" } } });
    expect(cli.unexpected).toEqual([]);
  });

  it.each([
    ["another environment", { ...runtime, env: "local" as const }, taskGet, undefined],
    ["another config path", { ...runtime, configPath: "/other/config.json" }, taskGet, undefined],
    ["a wallet password file", { ...runtime, walletPasswordFile: "/kit/wallet" }, taskGet, undefined],
    ["an extra argument", runtime, [...taskGet, "--json"], undefined],
    ["a missing argument", runtime, taskGet.slice(0, 3), undefined],
    ["a file", runtime, taskGet, [{ path: "/kit/a.txt", bytes: Buffer.from("a") }]],
  ])("refuses and records a listed request with %s", async (_name, rt, args, files) => {
    const cli = strictCli(runtime, [found]);
    expect(await cli.command(rt, args, files)).toEqual({ outcome: "failed", error: "unexpected CLI request" });
    expect(cli.unexpected).toEqual([{ runtime: rt, args, files: files?.map((file) => file.path) }]);
  });

  // `it.fails` passes for any failure, so the next case pins the one error the teardown must raise.
  const failures: (string | undefined)[][] = [];
  it.fails("a test that forgets the check", async () => {
    onTestFailed(({ task: failed }) => { failures.push((failed.result?.errors ?? []).map((error) => error.message)); });
    const kit = await readTask();
    expect(kit.transcript).toContain("unexpected CLI request");
  });
  it("fails a test that forgets the check, and names the request", () => {
    expect(failures).toEqual([[`unexpected CLI requests: ${JSON.stringify([{ runtime: { env: "staging", configPath: `${ended[0]?.dir}/config.json` }, args: taskGet }])}`]]);
  });

  it("passes a run that sends only listed requests", async () => {
    const kit = await readTask([found]);
    expect(kit.transcript).toContain('\\"status\\":\\"open\\"');
  });
});

it("closes the agent and removes the folder when the test ends, also after a failure", async () => {
  expect(ended.map((kit) => existsSync(kit.dir))).toEqual([false, false]);
  expect(await Promise.all(ended.map((kit) => kit.agent.closed))).toEqual([{ kind: "closed" }, { kind: "closed" }]);
});

it("rejects a second open of a live store, and leaves the folder to the kit that made it", async () => {
  const first = await openAgentKit();
  // Runs after the second kit's teardown and before the first's.
  onTestFinished(() => { expect(existsSync(first.dir)).toBe(true); });
  await expect(openAgentKit({ dir: first.dir })).rejects.toThrow("already owned");
});

it("reopens the same store from the folder of an earlier kit", async () => {
  const first = await openAgentKit();
  await first.agent.operator.addOrder("Keep bids low.");
  await first.agent.close();
  const second = await openAgentKit({ dir: first.dir });
  expect((await second.agent.operator.state()).orders).toEqual(["Keep bids low."]);
});

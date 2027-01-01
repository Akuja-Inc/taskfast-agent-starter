import { existsSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi, type TestContext } from "vitest";
import { openAgentKit, strictCli, type Reply } from "./agent-kit.js";

// Most cases open a real store, which is slow on a busy host.
vi.setConfig({ testTimeout: 30_000 });

const task = "11111111-1111-4111-8111-111111111111";
const taskGet = ["task", "get", "--", task];
const found: Reply = [taskGet, () => ({ outcome: "ok", data: { task: { id: task, status: "open" } } })];
const runtime = { env: "staging", configPath: "/kit/config.json" } as const;
async function readTask(replies?: Reply[]) {
  const kit = await openAgentKit({ replies });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_get", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Read.")]);
  await kit.agent.operator.message({ requestId: "read", text: "Read the task." });
  await kit.agent.waitForIdle();
  return { ...kit, transcript: JSON.stringify(await kit.agent.transcript(10)) };
}

// Runs the kit's teardown inside the case, as Vitest would after it, so that the case can read what it does. Vitest
// keeps the hooks on the task but leaves them out of its types. If that moves, the cases that use this fail.
const endKit = async (context: TestContext) =>
  (context.task as { onFinished?: ((context: TestContext) => unknown)[] }).onFinished?.pop()?.(context);

describe("AGENTS.md: a fake matches the whole request and records each unexpected one", () => {
  it("answers the listed request", async () => {
    const cli = strictCli(runtime, [found]);
    expect(await cli.command({ ...runtime }, [...taskGet])).toEqual({ outcome: "ok", data: { task: { id: task, status: "open" } } });
    expect(cli.unexpected).toEqual([]);
  });

  it("answers `me` with the default profile", async () => {
    const cli = strictCli(runtime);
    expect(await cli.command(runtime, ["me"])).toEqual({ outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } });
    expect(cli.unexpected).toEqual([]);
  });

  it("answers a listed `me` instead of the default", async () => {
    const other = { outcome: "ok", data: { profile: { id: "44444444-4444-4444-8444-444444444444" } } } as const;
    const cli = strictCli(runtime, [[["me"], () => other]]);
    expect(await cli.command(runtime, ["me"])).toEqual(other);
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

  // A passing body that forgets the check still goes red. `it.fails` passes for any failure, so the next case pins which.
  it.fails("a test that forgets the check", async () => {
    const kit = await readTask();
    expect(kit.transcript).toContain("unexpected CLI request");
  });

  it("fails a test that forgets the check, and names the request", async (context) => {
    const kit = await readTask();
    await expect(endKit(context)).rejects.toHaveProperty("message", `unexpected CLI requests: ${JSON.stringify([{ runtime: { env: "staging", configPath: `${kit.dir}/config.json` }, args: taskGet }])}`);
  });

  it("passes a run that sends only listed requests", async () => {
    const kit = await readTask([found]);
    expect(kit.transcript).toContain('\\"status\\":\\"open\\"');
  });
});

// `it.fails` is the one way a case holds a thrown body and passes, and it hides what fails after the body. So the
// check is an `afterAll`, which also runs when this case is selected alone with `-t`.
let opening: ReturnType<typeof openAgentKit> | undefined;
afterAll(async () => {
  if (!opening) return;
  const { dir, agent } = await opening;
  expect(existsSync(dir)).toBe(false);
  await expect(agent.closed).resolves.toEqual({ kind: "closed" });
});
it.fails("closes the agent and removes the folder when the test ends, also after a failure", async () => {
  opening = openAgentKit();
  await opening;
  throw new Error("the body throws");
});

it("closes the agent and removes the folder after a body that passes", async () => {
  let kit: Awaited<ReturnType<typeof openAgentKit>>;
  // Registered before the kit's teardown, so Vitest runs it after.
  onTestFinished(async () => {
    expect(existsSync(kit.dir)).toBe(false);
    await expect(kit.agent.closed).resolves.toEqual({ kind: "closed" });
  });
  kit = await openAgentKit();
  expect(existsSync(kit.dir)).toBe(true);
});

it("closes an agent that finishes opening after its test body ended, so the store opens again", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "kit-late-"));
  // Registered before the kits, so it runs after their teardowns.
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); });
  let reached = () => {};
  const asked = new Promise<void>((resolve) => { reached = resolve; });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const opening = openAgentKit({ dir, replies: [[["me"], async () => {
    reached();
    await held;
    return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
  }]] });
  await asked;
  // Vitest runs this teardown when a body fails, here while the agent is still opening.
  const ending = endKit(context);
  release();
  const [{ agent }] = await Promise.all([opening, ending]);
  await expect(openAgentKit({ dir })).resolves.toHaveProperty("agent");
  await expect(agent.closed).resolves.toEqual({ kind: "closed" });
});

it("removes the folder and reports the error when close fails", async (context) => {
  const kit = await openAgentKit();
  const { close } = kit.agent;
  kit.agent.close = async () => { await close(); throw new Error("close failed"); };
  await expect(endKit(context)).rejects.toThrow("close failed");
  expect(existsSync(kit.dir)).toBe(false);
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

const refusal = "openAgentKit refuses a concurrent test";

describe("refuses a concurrent test, whose teardown Vitest can give to another test", () => {
  let arrived = 0;
  let go = () => {};
  const together = new Promise<void>((resolve) => { go = resolve; });
  for (const name of ["first", "second"]) {
    it.concurrent(`refuses the ${name} of two tests that run together`, async ({ task, expect }) => {
      // Count only the siblings that run, so that one selected alone with `-t` does not wait for the other.
      if (++arrived === task.suite?.tasks.filter((sibling) => sibling.mode === "run").length) go();
      await together;
      await expect(openAgentKit()).rejects.toThrow(refusal);
    });
  }
});

describe.concurrent("under a concurrent suite", () => {
  describe.sequential("in a sequential block", () => {
    it("refuses the test, which still runs beside others", async ({ expect }) => {
      await expect(openAgentKit()).rejects.toThrow(refusal);
    });
  });
});

describe("outside a test", () => {
  let message = "";
  let made: string[] = [];
  beforeAll(async () => {
    const temp = mkdtempSync(join(tmpdir(), "kit-refusal-"));
    vi.stubEnv("TMPDIR", temp);
    message = await openAgentKit().then(() => "opened", (error: Error) => error.message);
    vi.unstubAllEnvs();
    made = readdirSync(temp);
    if (!made.length) rmdirSync(temp);
  });
  it("refuses the call before it makes a folder or opens a store", () => {
    expect(message).toContain(refusal);
    expect(made).toEqual([]);
  });
});

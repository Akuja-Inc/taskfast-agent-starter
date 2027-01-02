import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Storage } from "@earendil-works/pi-durable";
import { afterAll, aroundEach, describe, expect, it, onTestFinished, vi, type TestContext } from "vitest";
import { openAgentStorage } from "../src/core/storage.js";
import { openAgentKit, removeUnowned, strictCli, type Reply } from "./agent-kit.js";

// Most cases open a real store, which is slow on a busy host.
vi.setConfig({ testTimeout: 30_000 });

const task = "11111111-1111-4111-8111-111111111111";
const taskGet = ["task", "get", "--", task];
const found: Reply = [taskGet, () => ({ outcome: "ok", data: { task: { id: task, status: "open" } } })];
const runtime = { env: "staging", configPath: "/kit/config.json" } as const;
const ended = "openAgentKit refuses a test that has ended.";
const outcome = (opening: Promise<unknown>) => opening.then(() => "opened", (error: Error) => error.message);
async function readTask(context: TestContext, replies?: Reply[]) {
  const kit = await openAgentKit(context, { replies });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_get", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Read.")]);
  await kit.agent.operator.message({ requestId: "read", text: "Read the task." });
  await kit.agent.waitForIdle();
  return { ...kit, transcript: JSON.stringify(await kit.agent.transcript(10)) };
}

// Runs the kit's teardown inside the case, as Vitest would after it, so that the case can read what it does. Vitest
// keeps the hooks on the task but leaves them out of its types. If that moves, the cases that use this fail.
// Before another `endKit`, read an error with `outcome`: `.rejects` adds a finish hook, which the next call would pop.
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

  it("refuses and records `me` for a fake that serves only a host", async () => {
    const cli = strictCli(runtime, [], { answersMe: false });
    expect(await cli.command(runtime, ["me"])).toEqual({ outcome: "failed", error: "unexpected CLI request" });
    expect(cli.unexpected).toEqual([{ runtime, args: ["me"], files: undefined }]);
  });

  it("answers a listed `me` instead of the default", async () => {
    const other = { outcome: "ok", data: { profile: { id: "44444444-4444-4444-8444-444444444444" } } } as const;
    const cli = strictCli(runtime, [[["me"], () => other]]);
    expect(await cli.command(runtime, ["me"])).toEqual(other);
    expect(cli.unexpected).toEqual([]);
  });

  it("refuses and records a bare `me` when the listed `me` has a file", async () => {
    const files = [{ path: "a.txt", bytes: Buffer.from("a") }];
    const cli = strictCli(runtime, [[["me"], () => ({ outcome: "ok" }), files]]);
    expect(await cli.command(runtime, ["me"], files)).toEqual({ outcome: "ok" });
    expect(cli.unexpected).toEqual([]);
    expect(await cli.command(runtime, ["me"])).toEqual({ outcome: "failed", error: "unexpected CLI request" });
    expect(cli.unexpected).toEqual([{ runtime, args: ["me"], files: undefined }]);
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

  const report = { path: "a.txt", bytes: Buffer.from("a") };
  const delivery: Reply = [["task", "submit"], () => ({ outcome: "ok" }), [report]];
  it("answers a listed request that sends the listed files", async () => {
    const cli = strictCli(runtime, [delivery]);
    expect(await cli.command(runtime, ["task", "submit"], [{ path: "a.txt", bytes: Buffer.from("a") }])).toEqual({ outcome: "ok" });
    expect(cli.unexpected).toEqual([]);
  });

  it.each([
    ["no files", undefined, undefined],
    ["an empty file list", [], []],
    ["other bytes", [{ ...report, bytes: Buffer.from("b") }], ["a.txt (bytes differ)"]],
    ["no bytes", [{ ...report, bytes: undefined as unknown as Buffer }], ["a.txt (bytes differ)"]],
    ["another path", [{ ...report, path: "b.txt" }], ["b.txt"]],
    ["an extra file", [report, { ...report, path: "b.txt" }], ["a.txt", "b.txt"]],
  ])("refuses and records a request that lists a file but sends %s", async (_name, files, recorded) => {
    const cli = strictCli(runtime, [delivery]);
    expect(await cli.command(runtime, ["task", "submit"], files)).toEqual({ outcome: "failed", error: "unexpected CLI request" });
    expect(cli.unexpected).toEqual([{ runtime, args: ["task", "submit"], files: recorded }]);
  });

  it("marks only the sent file whose bytes match no listed file at its path", async () => {
    const second = { path: "b.txt", bytes: Buffer.from("b") };
    const other: Reply = [["task", "submit"], () => ({ outcome: "ok" }), [{ ...report, bytes: Buffer.from("c") }, second]];
    const cli = strictCli(runtime, [delivery, other]);
    expect(await cli.command(runtime, ["task", "submit"], [report, { ...second, bytes: Buffer.from("secret") }])).toEqual({ outcome: "failed", error: "unexpected CLI request" });
    expect(cli.unexpected).toEqual([{ runtime, args: ["task", "submit"], files: ["a.txt", "b.txt (bytes differ)"] }]);
  });

  it.each([
    ["marks bytes that only another command lists at the path", delivery, "b", "a.txt (bytes differ)"],
    ["shows the plain path that only another command lists", [["task", "submit"], () => ({ outcome: "ok" })] as Reply, "a", "a.txt"],
  ])("compares only with replies for the same request: %s", async (_name, own, theirs, recorded) => {
    const other: Reply = [["task", "remedy"], () => ({ outcome: "ok" }), [{ ...report, bytes: Buffer.from(theirs) }]];
    const cli = strictCli(runtime, [own, other]);
    expect(await cli.command(runtime, ["task", "submit"], [{ ...report, bytes: Buffer.from("b") }])).toEqual({ outcome: "failed", error: "unexpected CLI request" });
    expect(cli.unexpected).toEqual([{ runtime, args: ["task", "submit"], files: [recorded] }]);
  });

  // A passing body that forgets the check still goes red. `it.fails` passes for any failure, so the next case pins which.
  it.fails("a test that forgets the check", async (context) => {
    const kit = await readTask(context);
    expect(kit.transcript).toContain("unexpected CLI request");
  });

  it("fails a test that forgets the check, and names the request", async (context) => {
    const kit = await readTask(context);
    await expect(endKit(context)).rejects.toHaveProperty("message", `unexpected CLI requests: ${JSON.stringify([{ runtime: { env: "staging", configPath: `${kit.dir}/config.json` }, args: taskGet }])}`);
  });

  it("names the request and the close error when the close also rejects", async (context) => {
    const kit = await readTask(context);
    const close = kit.agent.close.bind(kit.agent);
    vi.spyOn(kit.agent, "close").mockImplementation(async () => { await close(); throw new Error("close rejected"); });
    await expect(endKit(context)).rejects.toHaveProperty("message", `Error: close rejected; Error: unexpected CLI requests: ${JSON.stringify([{ runtime: { env: "staging", configPath: `${kit.dir}/config.json` }, args: taskGet }])}`);
    removeUnowned(kit.dir);
  });

  it("opens the agent with the `runtime` a case passes, and expects that whole runtime from the CLI", async (context) => {
    const runtime = { env: "local", walletPasswordFile: "/kit/wallet.pw" } as const;
    const kit = await openAgentKit(context, { runtime });
    kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_get", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Read.")]);
    await kit.agent.operator.message({ requestId: "read", text: "Read the task." });
    await kit.agent.waitForIdle();
    await expect(endKit(context)).rejects.toHaveProperty("message", `unexpected CLI requests: ${JSON.stringify([{ runtime: { env: "local", configPath: `${kit.dir}/config.json`, walletPasswordFile: "/kit/wallet.pw" }, args: taskGet }])}`);
  });

  it("treats a `runtime` field set to `undefined` as not given", async (context) => {
    const kit = await openAgentKit(context, { runtime: { env: undefined, configPath: undefined, walletPasswordFile: undefined } });
    kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_get", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Read.")]);
    await kit.agent.operator.message({ requestId: "read", text: "Read the task." });
    await kit.agent.waitForIdle();
    await expect(endKit(context)).rejects.toHaveProperty("message", `unexpected CLI requests: ${JSON.stringify([{ runtime: { env: "staging", configPath: `${kit.dir}/config.json` }, args: taskGet }])}`);
  });

  it("passes a run that sends only listed requests", async (context) => {
    const kit = await readTask(context, [found]);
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
it.fails("closes the agent and removes the folder when the test ends, also after a failure", async (context) => {
  opening = openAgentKit(context);
  await opening;
  throw new Error("the body throws");
});

it("closes the agent and removes the folder after a body that passes", async (context) => {
  let kit: Awaited<ReturnType<typeof openAgentKit>>;
  // Registered before the kit's teardown, so Vitest runs it after.
  onTestFinished(async () => {
    await expect(openAgentKit(context)).rejects.toThrow(ended);
    expect(existsSync(kit.dir)).toBe(false);
    await expect(kit.agent.closed).resolves.toEqual({ kind: "closed" });
  });
  kit = await openAgentKit(context);
  expect(existsSync(kit.dir)).toBe(true);
});

it("closes an agent that finishes opening after its test body ended, so the store opens again", async (context) => {
  const dir = mkdtempSync(join(tmpdir(), "kit-late-"));
  // Registered before the kits, so it runs after their teardowns.
  onTestFinished(() => { removeUnowned(dir); });
  let reached = () => {};
  const asked = new Promise<void>((resolve) => { reached = resolve; });
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const opening = openAgentKit(context, { dir, replies: [[["me"], async () => {
    reached();
    await held;
    return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
  }]] });
  await asked;
  // Vitest runs this teardown when a body fails, here while the agent is still opening.
  const ending = endKit(context);
  release();
  const [{ agent }] = await Promise.all([opening, ending]);
  await expect(openAgentKit(context, { dir })).resolves.toHaveProperty("agent");
  await expect(agent.closed).resolves.toEqual({ kind: "closed" });
});

describe("AGENTS.md: never delete or copy a live store or companion files", () => {
  it.for([".", "agent"])("keeps every file in a folder that the case made, with its agent in %s, when close fails", async (sub, context) => {
    const folder = mkdtempSync(join(tmpdir(), "kit-own-"));
    const dir = join(folder, sub);
    mkdirSync(dir, { recursive: true });
    context.onTestFinished(() => { removeUnowned(folder, dir); });
    const { agent } = await openAgentKit(context, { dir });
    const { close } = agent;
    agent.close = async () => { throw new Error("close failed"); };
    const list = () => readdirSync(folder, { recursive: true, encoding: "utf8" });
    const files = list();
    expect(files).toContain(join(sub, "state.sqlite"));
    expect(await outcome(endKit(context))).toBe("close failed");
    await endKit(context);
    expect(list()).toEqual(expect.arrayContaining(files));
    await close();
    expect(removeUnowned(folder, dir)).toBeUndefined();
    expect(existsSync(folder)).toBe(false);
  });

  it("keeps the folder and reports the error when close fails and leaves the store live", async (context) => {
    const kit = await openAgentKit(context);
    const { close } = kit.agent;
    kit.agent.close = async () => { throw new Error("close failed"); };
    await expect(endKit(context)).rejects.toThrow("close failed");
    expect(existsSync(kit.dir)).toBe(true);
    // The store is still live: release it, then remove the folder the kit left.
    await close();
    rmSync(kit.dir, { recursive: true, force: true });
  });

  it("rejects a second open of a live store, and leaves the folder to the kit that made it", async (context) => {
    const first = await openAgentKit(context);
    // Runs after the second kit's teardown and before the first's.
    onTestFinished(() => { expect(existsSync(first.dir)).toBe(true); });
    await expect(openAgentKit(context, { dir: first.dir })).rejects.toThrow("already owned");
  });

  it("reopens the same store from the folder of an earlier kit", async (context) => {
    const first = await openAgentKit(context);
    await first.agent.operator.addOrder("Keep bids low.");
    await first.agent.close();
    const second = await openAgentKit(context, { dir: first.dir });
    expect((await second.agent.operator.state()).orders).toEqual(["Keep bids low."]);
    await endKit(context);
    expect(existsSync(first.dir)).toBe(true);
    await endKit(context);
    expect(existsSync(first.dir)).toBe(false);
  });

  it("removes the folder of a closed store that refuses to reopen", async (context) => {
    const kit = await openAgentKit(context);
    await kit.agent.close();
    const store = join(kit.dir, "state.sqlite");
    const database = new DatabaseSync(store);
    database.exec("UPDATE durable_schema SET version = 99");
    database.close();
    expect(await outcome(openAgentStorage(store))).toContain("schema version 99 is newer");
    await endKit(context);
    expect(existsSync(kit.dir)).toBe(false);
  });

  it("keeps the folder and reports the error when a reopened store fails to close and stays live", async (context) => {
    const first = await openAgentKit(context);
    await first.agent.close();
    const { agent } = await openAgentKit(context, { dir: first.dir });
    const { close } = agent;
    agent.close = async () => { throw new Error("close failed"); };
    expect(await outcome(endKit(context))).toBe("close failed");
    expect(await outcome(endKit(context))).toContain("already owned");
    expect(existsSync(first.dir)).toBe(true);
    await close();
    rmSync(first.dir, { recursive: true, force: true });
  });

  it("keeps the folder and fails the test when the test caught a close error that left the store live", async (context) => {
    let store: Storage | undefined;
    const kit = await openAgentKit(context, { openStorage: async (file) => {
      store = await openAgentStorage(file);
      return Object.create(store, { close: { value: async () => { throw new Error("close failed"); } } }) as Storage;
    } });
    expect(await outcome(kit.agent.close())).toBe("close failed");
    expect(await outcome(endKit(context))).toContain("already owned");
    expect(existsSync(kit.dir)).toBe(true);
    await store?.close(BACKGROUND_CONTEXT);
    rmSync(kit.dir, { recursive: true, force: true });
  });

  it("keeps the folder while a symlinked store is live, whose lock is beside its target", async (context) => {
    const kit = await openAgentKit(context);
    await kit.agent.close();
    const store = join(kit.dir, "state.sqlite");
    renameSync(store, join(kit.dir, "moved.sqlite"));
    symlinkSync("moved.sqlite", store);
    const held = await openAgentStorage(store);
    expect(await outcome(endKit(context))).toContain("already owned");
    expect(existsSync(kit.dir)).toBe(true);
    await held.close(BACKGROUND_CONTEXT);
    rmSync(kit.dir, { recursive: true, force: true });
  });

  it("keeps the folder and fails the test when ownership cannot be checked", async (context) => {
    const kit = await openAgentKit(context);
    await kit.agent.close();
    const owner = join(kit.dir, "state.sqlite.owner");
    rmSync(owner);
    mkdirSync(owner);
    expect(await outcome(endKit(context))).toContain("unable to open database file");
    expect(existsSync(kit.dir)).toBe(true);
    rmSync(kit.dir, { recursive: true, force: true });
  });
});

it("opens the example that `base` names, without the spending limits of the default", async (context) => {
  const firstInput = async (base?: string) => {
    const { agent, faux } = await openAgentKit(context, { base });
    let input = "";
    faux.setResponses([(ctx: { messages: unknown }) => { input = JSON.stringify(ctx.messages); return fauxAssistantMessage("Done."); }]);
    await agent.conversations.create({ requestId: "first", text: "Hello." });
    await agent.waitForIdle();
    return input;
  };
  expect(await firstInput()).toMatch(/Committed today \([-\d]+\): 0; limits: perJobUsd 20, dailyUsd 50\\n/);
  expect(await firstInput("careful-worker")).toMatch(/Committed today \([-\d]+\): 0\\n/);
});

it("refuses a test that sets repeats, and names the setting", { repeats: 1 }, async (context) => {
  await expect(openAgentKit(context)).rejects.toThrow("openAgentKit refuses a test that sets `repeats`.");
});

it("refuses a test that sets retry, and names the setting", { retry: 1 }, async (context) => {
  await expect(openAgentKit(context)).rejects.toThrow("openAgentKit refuses a test that sets `retry`.");
});

// Each group has an `afterAll` for its check, so it also runs when one case is selected alone with `-t`.
describe("a timed-out case that resumes during the next case", () => {
  let atAbort: Promise<string> | undefined;
  let late: Promise<string> | undefined;
  let resumed = () => {};
  const done = new Promise<void>((resolve) => { resumed = resolve; });
  // At the abort the test is not yet finished, so only the signal shows that it has ended. `atAbort` is set when the
  // case ran, also when it is selected alone, and then the hook waits for the late call.
  afterAll(async () => {
    if (!atAbort) return;
    await done;
    expect([await atAbort, await late]).toEqual([ended, ended]);
  });
  it.fails("times out before it opens its kit", async (context) => {
    await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => { atAbort = outcome(openAgentKit(context)); resolve(); }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    late = outcome(openAgentKit(context));
    resumed();
  }, 50);
  it("leaves the next case alone", async ({ task }) => {
    if (task.suite?.tasks[0]?.mode === "run") await done;
    expect(task.result?.errors).toBeUndefined();
  });
});

describe("a branch that is still running after its case ended", () => {
  let late: Promise<string> | undefined;
  afterAll(async () => { expect(await late).toBe(ended); });
  it.fails("fails while the branch waits", async (context) => {
    late = new Promise<void>((resolve) => setTimeout(resolve, 50)).then(() => outcome(openAgentKit(context)));
    throw new Error("the body throws");
  });
});

describe("a branch that resumes after the finish hooks", () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let late: Promise<string> | undefined;
  aroundEach(async (runTest) => {
    await runTest();
    // A kit makes its folder, and the store in it, under TMPDIR.
    const temp = mkdtempSync(join(tmpdir(), "kit-late-refusal-"));
    vi.stubEnv("TMPDIR", temp);
    release();
    const result = await late;
    vi.unstubAllEnvs();
    expect([result, readdirSync(temp)]).toEqual([ended, []]);
    rmdirSync(temp);
  });
  it("is refused before it makes a folder or a store", (context) => {
    late = held.then(() => outcome(openAgentKit(context)));
    expect(context.task.result?.state).toBe("run");
  });
});

describe("two cases that run together", () => {
  let started = () => {};
  const siblingStarted = new Promise<void>((resolve) => { started = resolve; });
  let opened = () => {};
  const kitOpen = new Promise<void>((resolve) => { opened = resolve; });
  let finished = () => {};
  const siblingEnded = new Promise<void>((resolve) => { finished = resolve; });
  // False when one case is selected alone with `-t`, so that it does not wait for the other.
  const paired = (context: TestContext) => context.task.suite?.tasks.every((sibling) => sibling.mode === "run");

  it.concurrent("keeps its kit when a sibling ends first", async (context) => {
    if (paired(context)) await siblingStarted;
    const kit = await openAgentKit(context);
    opened();
    if (paired(context)) await siblingEnded;
    context.expect(existsSync(kit.dir)).toBe(true);
  });
  it.concurrent("ends while the sibling still holds its kit", async (context) => {
    // Registered before the sibling opens its kit, so it runs after any teardown that lands on this case.
    context.onTestFinished(() => { finished(); });
    started();
    if (paired(context)) await kitOpen;
    context.expect(context.task.result?.errors).toBeUndefined();
  });
});

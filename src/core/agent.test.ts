import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { approve, expectGone, FIXTURE, writeMcp } from "../../test/mcp-fixture.js";
import { AUDIO, FILES, PNG, VIDEO } from "../../test/fixtures/mcp/server.mjs";
import { JPEG } from "../../test/fixtures/mcp/jpeg.mjs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createSession, defineDoc, LiveDoc } from "@earendil-works/pi-durable";
import { afterAll, describe, expect, it, vi, type TestContext } from "vitest";
import { cleanThenCheck, openAgentKit, removeUnowned, type Reply } from "../../test/agent-kit.js";
import { failingStorage } from "../../test/failing-storage.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "./agent.js";
import { Route } from "./policy.js";
import { cliOutcome, runCli, type CliResult } from "./cli.js";
import { MEDIA_TYPES, mediaDigest, type ResolvedFile } from "./artifacts.js";
import type { OperatorState } from "./operator.js";
import type { AgentSpec, Runtime } from "./types.js";
import { parseAgentSpec } from "./spec.js";
import { openAgentStorage } from "./storage.js";
import { CleanupError } from "./cleanup-error.js";
import { example } from "../../test/example.js";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
afterAll(() => {
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const IMAGE_TOOL_HASH = "a9708eb55e218815140b683145ced0169bd0925f33429738d634d66f86ec9877";
const task = "11111111-1111-4111-8111-111111111111";
const agentId = "33333333-3333-4333-8333-333333333333";
const me: CliResult = { outcome: "ok", data: { profile: { id: agentId } } };
const post = { title: "Edit the guide", description: "Copy edit the short guide.", budget: "10.00", pickup_deadline_hours: 24 };
function spec(): AgentSpec {
  const value: unknown = example("brisk-poster");
  return { ...parseAgentSpec(value), model: "faux:test", limits: { dailyUsd: 5, perJobUsd: 4 } };
}
function testModels(contextWindow = 128000) {
  const faux = fauxProvider({ models: [{ id: "test", contextWindow }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, faux };
}
async function openKit(test: TestContext, { contextWindow, calls = [], replies = [], ...options }: Parameters<typeof openAgentKit>[1] & { contextWindow?: number; calls?: string[][] } = {}) {
  const kit = await openAgentKit(test, {
    faux: testModels(contextWindow).faux, spec: { limits: spec().limits }, ...options,
    replies: [...replies, [["me"], () => me] satisfies Reply].map(([args, answer, files]) => [args, () => { calls.push(args); return answer(); }, files]),
  });
  return { ...kit, calls };
}
const accepted = (): CliResult => ({ outcome: "ok", data: { accepted: true } });
const feeReply: Reply = [["platform", "config"], () => ({ outcome: "ok", data: { config: { submission_fee: "3.00" } } })];
const postArgs = (title = post.title) => ["post", `--title=${title}`, `--description=${post.description}`, "--budget=10.00", "--pickup-deadline-hours=24", "--yes"];
const posting = (answer: Reply[1] = accepted): Reply[] => [feeReply, [postArgs(), answer]];
async function run(agent: MarketplaceAgent) { await agent.ping(); await agent.waitForIdle(); }
// A plain operator message to the root conversation, which only the operator talks to now.
let chats = 0;
const chat = (agent: MarketplaceAgent, text = "Check the marketplace feed.") => agent.operator.message({ requestId: `chat-${++chats}`, text });
async function addContext(agent: MarketplaceAgent, content: string, timestamp = 0) {
  await agent.conversation.submit({ type: "write", entry: { kind: "app.context", model: [{ role: "user", content, timestamp }] } }, context);
}
const isSummary = (input: Parameters<FauxResponseFactory>[0]) => JSON.stringify(input.messages.filter((message) => message.role === "system")).includes("context summarization assistant");
function hold() {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  return { held, release };
}

it("distinguishes failed opening cleanup while the real store remains owned", async (test) => {
  const dir = agentFolder(false, test);
  const signal = new AbortController();
  let release: (() => Promise<void>) | undefined;
  try {
    await expect(openKit(test, { dir, signal: signal.signal, openStorage: async (path) => {
      const storage = await openAgentStorage(path);
      release = () => storage.close(context);
      signal.abort();
      return new Proxy(storage, { get(target, key) {
        if (key === "close") return async () => { throw new Error("injected cleanup failure"); };
        const value: unknown = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    } })).rejects.toBeInstanceOf(CleanupError);
    await expect(openAgentStorage(join(dir, "state.sqlite"))).rejects.toThrow("already owned");
  } finally { await release?.(); }
});

it("moves a stopped agent folder without losing notes, spend or completed business keys", async (test) => {
  const root = mkdtempSync(join(tmpdir(), "marketplace-move-"));
  test.onTestFinished(() => void removeUnowned(root, join(root, existsSync(join(root, "relocated")) ? "relocated" : "original")));
  const home = join(root, "original");
  mkdirSync(home);
  const configPath = join(home, "config.json");
  writeFileSync(configPath, JSON.stringify({ profile: { id: agentId } }));
  const calls: string[][] = [];
  const account = (dir: string): Reply => [["me"], () => ({ outcome: "ok", data: JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) })];
  const kit = await openKit(test, { dir: home, calls, replies: [account(home), ...posting()] });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("remember", { note: "Keep the guide concise." }), fauxToolCall("post_task", post)], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  const state = await kit.agent.status();
  expect(state.memory).toEqual(["Keep the guide concise."]);
  expect(Object.values(state.actions).map((action) => action.status)).toEqual(["done"]);
  expect(calls.filter((args) => args[0] === "post")).toHaveLength(1);
  expect(Object.values(state.spend)).toEqual([3]);
  const firstWork = await workOf(kit.agent);
  await kit.agent.conversation.reset(undefined, context);
  await kit.agent.close();
  const moved = join(root, "relocated");
  renameSync(home, moved);
  const fresh = await openKit(test, { dir: moved, calls, replies: [account(moved)] });
  const reopened = fresh.agent;
  fresh.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post, { id: "new-call-id" })], { stopReason: "toolUse" }), fauxAssistantMessage("Skipped")]);
  await run(reopened);
  expect(fresh.faux.state.callCount).toBe(2);
  expect(JSON.stringify((await (await workOf(reopened)).context(context)).messages)).toContain("already done");
  expect(calls.filter((args) => args[0] === "post")).toHaveLength(1);
  expect(calls.filter((args) => args[0] === "me")).toEqual([["me"], ["me"]]);
  expect(await reopened.status()).toEqual(state);
  expect((await reopened.status()).identity).toEqual({ env: "staging", agentId });
});

const invalidIdentities: { name: string; result: CliResult }[] = [
  { name: "absent data", result: { outcome: "ok" } },
  { name: "null data", result: { outcome: "ok", data: null } },
  { name: "missing profile", result: { outcome: "ok", data: { agent: { id: agentId } } } },
  { name: "null profile", result: { outcome: "ok", data: { profile: null } } },
  { name: "missing UUID", result: { outcome: "ok", data: { profile: {} } } },
  { name: "non-string UUID", result: { outcome: "ok", data: { profile: { id: 123 } } } },
  { name: "invalid UUID", result: { outcome: "ok", data: { profile: { id: "not-an-agent-id" } } } },
  { name: "refused identity", result: { outcome: "failed", error: "auth: refused" } },
  { name: "uncertain identity", result: { outcome: "uncertain", error: "unreadable result" } },
];
it.for(invalidIdentities)("fails closed on $name before starting marketplace work", async ({ result }, test) => {
  const calls: string[][] = [];
  const selected = testModels();
  selected.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" })]);
  await expect(openKit(test, { faux: selected.faux, calls, replies: [[["me"], () => result]] })).rejects.toThrow(/identity|profile UUID/);
  expect(calls).toEqual([["me"]]);
  expect(selected.faux.state.callCount).toBe(0);
});

it.for([
  { name: "another account at the same config path", env: "staging", id: task },
  { name: "the same account in another environment", env: "local", id: agentId },
] satisfies { name: string; env: "staging" | "local"; id: string }[])("refuses $name without changing the permanent policy", async ({ env, id }, test) => {
  const kit = await openKit(test, { replies: posting() });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("remember", { note: "Keep the paid guide's history." }), fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  const before = await kit.agent.status();
  await kit.agent.close();
  const calls: string[][] = [];
  const selected = testModels();
  selected.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", { ...post, title: "A different guide" })], { stopReason: "toolUse" })]);
  const options = { dir: kit.dir, faux: selected.faux, calls };
  await expect(openKit(test, { ...options, runtime: { env }, replies: [[["me"], () => ({ outcome: "ok", data: { profile: { id } } })]] })).rejects.toThrow(/another TaskFast account or environment/);
  expect(calls).toEqual([["me"]]);
  expect(selected.faux.state.callCount).toBe(0);
  const { agent: reopened } = await openKit(test, options);
  expect(await reopened.status()).toEqual(before);
  expect(calls).toEqual([["me"], ["me"]]);
});

it("refuses version 1 policy stores without migrating or resetting their permanent state", async (test) => {
  const dir = agentFolder(false, test);
  const storePath = join(dir, "state.sqlite");
  const runtime = { env: "staging", configPath: join(dir, "config.json") } satisfies Parameters<typeof openMarketplaceAgent>[0]["runtime"];
  const state = {
    identity: { env: runtime.env, configPath: runtime.configPath },
    actions: { "post:legacy": { status: "done", at: "2026-06-20T12:00:00.000Z", amount: 3, day: "2026-06-20" } },
    spend: { "2026-06-20": 3 }, memory: ["Never repeat the old post."],
  };
  const oldPolicy = defineDoc({ kind: "taskfast.policy", version: 1, scope: "session", checkpointWhen: () => false, initial: () => state });
  const legacy = createSession(await openAgentStorage(storePath));
  try { await legacy.commit(async (tx) => { await tx.doc(oldPolicy); }, context); }
  finally { await legacy.close(context); }
  const calls: string[][] = [];
  await expect(openKit(test, { dir, calls })).rejects.toThrow(/requires migration from version 1/);
  expect(calls).toEqual([["me"]]);
  const untouched = createSession(await openAgentStorage(storePath));
  try { expect(await untouched.snapshot(oldPolicy, context)).toEqual(state); }
  finally { await untouched.close(context); }
});

it("wakes a poster for its configured role and instructions rather than worker-only discovery", async (test) => {
  const requested = spec();
  requested.instructions = "You are Ada, who runs Ada's Shop.\n\nWhat you want right now: Hire one copy editor for the two-line setup note.\n";
  const kit = await openKit(test, { spec: requested });
  let prompt = "";
  let wake = "";
  kit.faux.setResponses([(input) => {
    prompt = input.messages.filter((value) => value.role === "system").flatMap((value) => [typeof value.content === "string" ? value.content : value.content.map((part) => part.text).join("\n"), ...Object.values(value.sections ?? {}).filter((section) => typeof section === "string")]).join("\n");
    const message = input.messages.filter((value) => value.role === "user").at(-1);
    if (message?.role === "user") wake = typeof message.content === "string" ? message.content : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    return fauxAssistantMessage("Done");
  }]);
  await run(kit.agent);
  expect(prompt).toContain("You hire people");
  expect(prompt).toContain(requested.instructions.trim());
  expect(wake).toContain("poster");
  expect(wake).toContain("goals in your instructions");
});

it("keeps the host unlock path available at the command boundary", async (test) => {
  const file = "/tmp/user-owned-wallet.pw";
  const kit = await openKit(test, { runtime: { configPath: "/tmp/host-config.json", walletPasswordFile: file }, replies: posting(() => ({ outcome: "ok" })) });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  expect(Object.values((await kit.agent.status()).actions).map((action) => action.status)).toEqual(["done"]);
});

it("does not reserve or dispatch a money tool aborted during its server read", async (test) => {
  let startRead = () => {};
  let releaseRead = () => {};
  const started = new Promise<void>((resolve) => { startRead = resolve; });
  const gate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const writes: string[][] = [];
  const kit = await openKit(test, { replies: [
    [feeReply[0], async () => { startRead(); await gate; return feeReply[1](); }],
    [postArgs(), () => { writes.push(postArgs()); return { outcome: "ok" }; }],
  ] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await kit.agent.ping();
  await started;
  const work = await workOf(kit.agent);
  const aborting = work.abort(context);
  try {
    // Observe Pi's public task lifecycle, not the application's SQLite tables.
    await expect.poll(async () => (await work.commit((tx) => tx.scanTasks({ conversationId: work.id, kind: "pi.tool", abortRequested: true }, 1), context)).items.length).toBe(1);
  } finally { releaseRead(); }
  await aborting;
  expect(writes).toEqual([]);
  expect((await kit.agent.status()).actions).toEqual({});
  expect((await kit.agent.status()).spend).toEqual({});
});

it("keeps a dispatched write committed when its Pi tool is aborted", async (test) => {
  let entered = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let writes = 0;
  const kit = await openKit(test, { replies: posting(async () => { writes++; entered(); await gate; return { outcome: "ok" }; }) });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await kit.agent.ping(); await started;
  const work = await workOf(kit.agent);
  const aborting = work.abort(context);
  try {
    await expect.poll(async () => (await work.commit((tx) => tx.scanTasks({ conversationId: work.id, kind: "pi.tool", abortRequested: true }, 1), context)).items.length).toBe(1);
  } finally { release(); }
  await aborting;
  expect(Object.values((await kit.agent.status()).spend)).toEqual([3]);
  expect(Object.values((await kit.agent.status()).actions).map((action) => action.status)).toEqual(["done"]);
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Skipped")]);
  await run(kit.agent);
  expect(writes).toBe(1);
});

it("serializes a multi-tool money round against its shared daily limit", async (test) => {
  const kit = await openKit(test, { replies: posting() });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("post_task", post), fauxToolCall("post_task", { ...post, title: "Edit another guide" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  expect(kit.calls.filter((args) => args[0] === "post")).toHaveLength(1);
  expect(Object.values((await kit.agent.status()).spend)).toEqual([3]);
  const messages = await (await workOf(kit.agent)).context(context);
  expect(JSON.stringify(messages.messages)).toContain("more than your $5 a day");
});

it("refunds a proven refusal and permits a fresh attempt, but charges uncertainty", async (test) => {
  let outcome: CliResult = { outcome: "failed", error: "validation: refused" };
  const writes: string[][] = [];
  const kit = await openKit(test, { replies: posting(() => { writes.push(postArgs()); return outcome; }) });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Refused")]);
  await run(kit.agent);
  expect(Object.values((await kit.agent.status()).spend)).toEqual([0]);
  outcome = { outcome: "uncertain", error: "connection lost" };
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Uncertain")]);
  await run(kit.agent);
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Skipped")]);
  await run(kit.agent);
  expect(writes).toHaveLength(2);
  expect(Object.values((await kit.agent.status()).actions).map((action) => action.status)).toEqual(["uncertain"]);
  expect(Object.values((await kit.agent.status()).spend)).toEqual([3]);
});

it("pins the reserved base-unit amount and token on the paid bond post, so a raised quote cannot spend more", async (test) => {
  const token = "0x20c0000000000000000000000000000000000000";
  let freshQuote = 2500000;
  const paid: string[][] = [];
  let spentUnits = 0;
  const args = bondArgs(2500000);
  const kit = await openKit(test, { replies: [decimalsReply, [quoteArgs, () => {
    const quote: CliResult = { outcome: "ok", data: { action: "would_post_bond", amount: freshQuote, token } };
    freshQuote = 5000000;
    return quote;
  }], [args, () => {
    paid.push(args);
    const amount = Number(args.find((arg) => arg.startsWith("--amount="))?.slice("--amount=".length) ?? freshQuote);
    if (amount < freshQuote) return cliOutcome(JSON.stringify({ ok: false, error: { code: "usage", message: "--amount below quoted required_amount; smaller bond never verifies" } }), "exit 2", "", { env: "staging", args });
    spentUnits = amount;
    return { outcome: "ok", data: { action: "posted" } };
  }]] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("bond_post", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Refused")]);
  await run(kit.agent);
  expect(paid).toEqual([["bond", "post", "--amount=2500000", `--token=${token}`, "--", task]]);
  expect(spentUnits).toBe(0);
  const status = await kit.agent.status();
  expect(status.actions[`bond:${task}`]).toMatchObject({ status: "uncertain", amount: 2.5 });
});

it("lets a stake-tier claim run again once the bond lands", async (test) => {
  const token = "0x20c0000000000000000000000000000000000000";
  const commands: string[][] = [];
  let claims = 0;
  const bond = (): CliResult => ({ outcome: "ok", data: { action: "would_post_bond", amount: 2500000, token } });
  const kit = await openKit(test, { calls: commands, replies: [decimalsReply, [quoteArgs, bond], [bondArgs(2500000), bond], [["task", "claim", "--", task], () => {
    claims += 1;
    return claims === 1 ? { outcome: "failed", error: "validation [bond_pending]: bond not posted" } : { outcome: "ok", data: { status: "in_progress" } };
  }]] });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_claim", { task_id: task })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("bond_post", { task_id: task })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("task_claim", { task_id: task }, { id: "claim-again" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  expect(claims).toBe(2);
  // The dry run is the amount read; only one real post is dispatched.
  expect(commands.filter((args) => args[0] === "bond")).toEqual([["bond", "post", "--dry-run", "--", task], ["bond", "post", "--amount=2500000", `--token=${token}`, "--", task]]);
  const status = await kit.agent.status();
  expect(status.actions[`claim:${task}`]!.status).toBe("done");
  expect(status.actions[`bond:${task}`]!.status).toBe("done");
  expect(Object.values(status.spend)).toEqual([2.5]);
});

it("counts a bond post that failed after its preflight as uncertain, and never repeats it", async (test) => {
  const token = "0x20c0000000000000000000000000000000000000";
  let posts = 0;
  const args = bondArgs(2500000);
  const kit = await openKit(test, { replies: [decimalsReply, [quoteArgs, () => ({ outcome: "ok", data: { action: "would_post_bond", amount: 2500000, token } })], [args, () => {
    posts += 1;
    // What the CLI prints when the report is refused after the on-chain post confirmed.
    return cliOutcome(JSON.stringify({ ok: false, error: { code: "validation", message: "posting_disabled: report refused" } }), "exit 7", "", { env: "staging", args });
  }]] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("bond_post", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Failed")]);
  await run(kit.agent);
  expect(posts).toBe(1);
  const status = await kit.agent.status();
  expect(Object.values(status.actions).map((action) => action.status)).toEqual(["uncertain"]);
  expect(Object.values(status.spend)).toEqual([2.5]);
  // The model reads uncertain, not refused, so it does not try a second post.
  const messages = (await (await workOf(kit.agent)).context(context)).messages;
  const results = messages.filter((message) => message.role === "toolResult").flatMap((message) => message.content).filter((part) => part.type === "text").map((part) => part.text);
  expect(results).toEqual(['{"uncertain":"validation: posting_disabled: report refused"}']);
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("bond_post", { task_id: task }, { id: "post-again" })], { stopReason: "toolUse" }), fauxAssistantMessage("Skipped")]);
  await run(kit.agent);
  expect(posts).toBe(1);
  expect(Object.values((await kit.agent.status()).spend)).toEqual([2.5]);
});

// A bond post reads its quote with a dry run, counts that quote, and then posts.
const bondToken = "0x20c0000000000000000000000000000000000000";
const quoteArgs = ["bond", "post", "--dry-run", "--", task];
const bondArgs = (units: number) => ["bond", "post", `--amount=${units}`, `--token=${bondToken}`, "--", task];
const decimalsReply: Reply = [["cast", "call", "--", bondToken, "decimals()(uint8)"], () => ({ outcome: "ok", data: { decoded: ["6"] } })];
function bonding(units: number, post: Reply[1], quote: CliResult = { outcome: "ok", data: { action: "would_post_bond", amount: units, token: bondToken } }) {
  const posts: string[][] = [];
  const replies: Reply[] = [[quoteArgs, () => quote], decimalsReply, [bondArgs(units), () => { posts.push(bondArgs(units)); return post(); }]];
  return { posts, replies };
}
const bondCall = (id = "bond") => fauxAssistantMessage([fauxToolCall("bond_post", { task_id: task }, { id })], { stopReason: "toolUse" });

it.for<[string, CliResult, RegExp]>([
  ["the quote cannot be read", { outcome: "failed", error: "validation [not_operator_of_record]" } satisfies CliResult, /could not read the bond quote/],
  ["the quote is over the per-job limit", { outcome: "ok", data: { action: "would_post_bond", amount: 5000000, token: bondToken } } satisfies CliResult, /over your limit/],
])("refuses a bond post before reserving anything when %s", async ([_n, quote, why], test) => {
  const { posts, replies } = bonding(5000000, () => ({ outcome: "ok", data: {} }), quote);
  const kit = await openKit(test, { replies });
  kit.faux.setResponses([bondCall(), fauxAssistantMessage("Refused")]);
  await run(kit.agent);
  expect(posts).toEqual([]);
  expect((await kit.agent.status()).actions).toEqual({});
  expect(await toolResults(kit.agent)).toEqual([expect.stringMatching(why)]);
});

it("keeps an uncertain bond post spent and never repeats it, across a store reopen", async (test) => {
  const { posts, replies } = bonding(2500000, () => ({ outcome: "uncertain", error: "connection lost" }));
  const kit = await openKit(test, { replies });
  kit.faux.setResponses([bondCall(), fauxAssistantMessage("Unknown")]);
  await run(kit.agent);
  await kit.agent.close();
  const reopened = await openKit(test, { dir: kit.dir, replies });
  reopened.faux.setResponses([bondCall("after-reopen"), fauxAssistantMessage("Skipped")]);
  await run(reopened.agent);
  expect(posts).toHaveLength(1);
  const status = await reopened.agent.status();
  expect(status.actions[`bond:${task}`]).toMatchObject({ status: "uncertain", amount: 2.5 });
  expect(Object.values(status.spend)).toEqual([2.5]);
});

it("answers a call to a removed marketplace tool as unavailable after a reopen, and sends no command", async (test) => {
  const commands: string[][] = [];
  const kit = await openKit(test, { calls: commands });
  kit.faux.setResponses([fauxAssistantMessage("Ready")]);
  await run(kit.agent);
  await kit.agent.close();
  const reopened = await openKit(test, { dir: kit.dir, calls: commands });
  const requests: string[] = [];
  reopened.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("stake", { task_id: task }), fauxToolCall("task_reassign", { task_id: task, agent_id: task })], { stopReason: "toolUse" }),
    seen(requests, fauxAssistantMessage("Gone")),
  ]);
  await run(reopened.agent);
  expect(requests[0]).toContain("Tool stake is not available");
  expect(requests[0]).toContain("Tool task_reassign is not available");
  expect(commands.filter((args) => args[0] !== "me")).toEqual([]);
  expect((await reopened.agent.status()).actions).toEqual({});
});

it("charges a failed submission fee again once, counted as the platform's fee", async (test) => {
  const kit = await openKit(test, { replies: [feeReply, [["fee", "retry", "--", task], accepted]] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_retry_fee", { task_id: task })], { stopReason: "toolUse" }), fauxAssistantMessage("Retried")]);
  await run(kit.agent);
  expect(kit.calls.filter((args) => args[0] === "fee" || args[1] === "retry-fee")).toEqual([["fee", "retry", "--", task]]);
  expect((await kit.agent.status()).actions[`retry-fee:${task}`]).toMatchObject({ status: "done", amount: 3 });
});

it.for<[string, boolean]>([
  ["a local command", false],
  ["a byte-only command, as on the Cloudflare host", true],
])("%s: offers the input file tools and the pre-bid line only when it can return a downloaded file", async ([_name, bytesOnly], test) => {
  const commands: string[][] = [];
  const kit = await openKit(test, { bytesOnly, calls: commands, spec: { ...spec(), role: "worker" }, dir: agentFolder(true, test), replies: [["task", "files", "--", task], ["discover"]].map((args) => [args, () => ({ outcome: "ok", data: {} })]) });
  const requests: string[] = [];
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_files", { task_id: task })], { stopReason: "toolUse" }),
    seen(requests, fauxAssistantMessage("Done")),
  ]);
  await run(kit.agent);
  const request = requests[0]!;
  // artifact_read is a tool, a skill mapping and a line in artifact_get's text only where the host registered it.
  expect(request.includes('"name":"artifact_read"')).toBe(!bytesOnly);
  expect(request.includes("`taskfast artifact download` is artifact_read")).toBe(!bytesOnly);
  expect(request.includes("Use artifact_read for its content")).toBe(!bytesOnly);
  const unsupported = /No tool runs ([^.]+)\./.exec(request)?.[1]?.split(", ") ?? [];
  expect(unsupported).toContain("`taskfast settle`");
  expect(unsupported.includes("`taskfast artifact download`")).toBe(bytesOnly);
  expect(request).toContain('"name":"escrow_payout_approval"');
  expect(request).not.toContain('"name":"settle"');
  expect(request).toContain("`taskfast escrow payout-approval` is escrow_payout_approval");
  expect(request).toContain("Ignore skill instructions to run `taskfast settle`.");
  expect(request.includes('"name":"task_file_read"')).toBe(!bytesOnly);
  expect(request.includes("Before you bid on a task, call task_files.")).toBe(!bytesOnly);
  expect(request.includes("Tool task_files is not available")).toBe(bytesOnly);
  expect(commands.some((args) => args[0] === "task" && args[1] === "files")).toBe(!bytesOnly);
  expect(kit.agent.inputFiles).toBe(!bytesOnly);
});

it.for<[string, number, boolean]>([
  ["a CLI with artifact download", 0, true],
  ["a CLI without artifact download, released 3.0.1", 2, false],
])("%s: offers artifact_read, its skill mapping and its artifact_get line only when the CLI can download", async ([_name, helpExit, offered], test) => {
  const binDir = mkdtempSync(join(tmpdir(), "agent-download-bin-"));
  dirs.push(binDir);
  const bin = join(binDir, "taskfast");
  const unexpected = join(binDir, "unexpected.log");
  writeFileSync(unexpected, "");
  const dir = agentFolder(true, test);
  writeFileSync(bin, `#!${process.execPath}
const args = process.argv.slice(2);
const ok = (data) => () => process.stdout.write(JSON.stringify({ ok: true, data }));
const answer = {
  '["--version"]': () => process.stdout.write("taskfast 3.0.1\\n"),
  '["artifact","download","--help"]': () => process.exit(${helpExit}),
  '["--env","staging","me"]': ok({ profile: { id: "${agentId}" } }),
  '["--env","staging","discover"]': ok({ tasks: [] }),
}[JSON.stringify(args)];
const config = process.env.TASKFAST_CONFIG, keys = Object.keys(process.env).sort(), folder = process.cwd();
if (!answer || config !== ${JSON.stringify(join(dir, "config.json"))} || JSON.stringify(keys) !== '["HOME","PATH","TASKFAST_CONFIG"]' || folder !== ${JSON.stringify(realpathSync(dir))}) {
  const { basename } = require("node:path");
  require("node:fs").appendFileSync(${JSON.stringify(unexpected)}, JSON.stringify({ args, config: basename(config ?? ""), keys, folder: basename(folder) }) + "\\n");
  process.exit(2);
}
answer();
`, { mode: 0o700 });
  const running = () => existsSync("/proc") && readdirSync("/proc").some((pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(bin); } catch { return false; } });
  test.onTestFinished(() => cleanThenCheck(async () => { vi.unstubAllEnvs(); await vi.waitUntil(() => !running(), { timeout: 5_000 }); }, () => readFileSync(unexpected, "utf8").split("\n").filter(Boolean)));
  vi.stubEnv("TASKFAST_BIN", bin);
  try {
    const logs: string[] = [];
    const { models, faux } = testModels();
    const agent = await openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), spec: { ...spec(), role: "worker" }, runtime: { env: "staging", configPath: join(dir, "config.json") }, models, log: (line) => logs.push(line) });
    test.onTestFinished(() => agent.close());
    test.onTestFinished(() => { vi.stubEnv("TASKFAST_BIN", bin); });
    const requests: string[] = [];
    faux.setResponses([seen(requests, fauxAssistantMessage("Done"))]);
    await run(agent);
    const request = requests[0]!;
    expect(request.includes('"name":"artifact_read"')).toBe(offered);
    expect(request.includes("`taskfast artifact download` is artifact_read")).toBe(offered);
    expect(request.includes("Use artifact_read for its content")).toBe(offered);
    // Every other tool stays, so an older CLI still works for everything else.
    for (const name of ["task_get", "artifact_get", "artifact_list", "task_file_read", "bid_create"]) expect(request.includes(`"name":"${name}"`), name).toBe(true);
    expect(logs.some((line) => line.startsWith("artifact_read is off"))).toBe(!offered);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("stops on an old default CLI before opening the store or running any recovery", async () => {
  const binDir = mkdtempSync(join(tmpdir(), "agent-old-bin-"));
  dirs.push(binDir);
  const bin = join(binDir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write("taskfast 0.24.0\\n");\n`, { mode: 0o700 });
  const before = process.env.TASKFAST_BIN;
  process.env.TASKFAST_BIN = bin;
  try {
    const dir = mkdtempSync(join(tmpdir(), "marketplace-agent-"));
    dirs.push(dir);
    await expect(openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), spec: spec(), runtime: { env: "staging", configPath: join(dir, "config.json") }, models: testModels().models })).rejects.toThrow("taskfast 0.24.0 is older than 2.1.0");
    expect(existsSync(join(dir, "state.sqlite"))).toBe(false);
  } finally {
    if (before === undefined) delete process.env.TASKFAST_BIN; else process.env.TASKFAST_BIN = before;
  }
});

it("checks the default CLI again on every open attempt, so a retry never trusts an earlier attempt's version", async () => {
  const binDir = mkdtempSync(join(tmpdir(), "agent-swap-bin-"));
  dirs.push(binDir);
  const bin = join(binDir, "taskfast");
  const report = (version: string) => writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write("taskfast ${version}\\n");\n`, { mode: 0o700 });
  report("2.1.0");
  const before = process.env.TASKFAST_BIN;
  process.env.TASKFAST_BIN = bin;
  try {
    const dir = mkdtempSync(join(tmpdir(), "marketplace-agent-"));
    dirs.push(dir);
    const options = { storePath: join(dir, "state.sqlite"), spec: spec(), runtime: { env: "staging" as const, configPath: join(dir, "config.json") }, models: testModels().models };
    await expect(openMarketplaceAgent({ ...options, openStorage: async () => { throw new Error("store unavailable"); } })).rejects.toThrow("store unavailable");
    report("1.9.9");
    await expect(openMarketplaceAgent(options)).rejects.toThrow("taskfast 1.9.9 is older than 2.1.0");
  } finally {
    if (before === undefined) delete process.env.TASKFAST_BIN; else process.env.TASKFAST_BIN = before;
  }
});

const results = { name: "results.json", content: '{"results":[1,2,3]}\n' };
const mine = "550e8400-e29b-41d4-a716-446655440001";
const theirs = "550e8400-e29b-41d4-a716-446655440002";
const listArgs = ["artifact", "list", "--limit=100", "--", task];
const noUploads: Reply = [listArgs, () => ({ outcome: "ok", data: { artifacts: [] } })];
function delivery(kind: "submit" | "remedy", summary: string, answer: (args: string[], files: ResolvedFile[]) => CliResult | Promise<CliResult>, ...sent: { name: string; content: string | Buffer }[]): Reply {
  const files = sent.map(({ name, content }) => ({ path: `.pi-state/artifacts/${task}/${createHash("sha256").update(content).digest("hex").slice(0, 16)}/${name}`, bytes: Buffer.from(content) }));
  const args = ["task", kind, `--summary=${summary}`, ...files.map(({ path }) => `--artifact=${path}`), "--", task];
  return [args, () => answer(args, files), files];
}
// The conversation a check-in or an event ran in: the lowest id after the root, which other records share the numbering of.
const workOf = async (agent: MarketplaceAgent, after = 1) => {
  for (let id = after + 1; id < 60; id++) {
    const found = await agent.conversations.open(id as Parameters<MarketplaceAgent["conversations"]["open"]>[0]);
    if (found) return found;
  }
  throw new Error("no conversation ran the work");
};
const toolResults = async (agent: MarketplaceAgent) => (await (await workOf(agent)).context(context)).messages.filter((message) => message.role === "toolResult").flatMap((message) => message.content).filter((part) => part.type === "text").map((part) => part.text);

it("dispatches each artifact's resolved bytes to a byte-only command without writing them in the agent folder", async (test) => {
  let sent: ResolvedFile[] | undefined;
  const kit = await openKit(test, { bytesOnly: true, replies: [noUploads, delivery("submit", "Delivered", (_args, files) => { sent = files; return { outcome: "ok", data: { submission: { status: "under_review" } } }; }, results)] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  const path = `.pi-state/artifacts/${task}/${createHash("sha256").update(results.content).digest("hex").slice(0, 16)}/results.json`;
  expect(sent).toEqual([{ path, bytes: Buffer.from(results.content) }]);
  expect(existsSync(join(kit.dir, ".pi-state/artifacts"))).toBe(false);
  expect((await kit.agent.status()).actions[`submit:${task}`]!.status).toBe("done");
});

it("upload not completed > releases a submit the CLI reports as not sent, so the agent may submit again", async (test) => {
  const sent: string[][] = [];
  const done: CliResult = { outcome: "ok", data: { submission: { status: "under_review" } } };
  const kit = await openKit(test, { bytesOnly: true, replies: [noUploads, delivery("submit", "Delivered", (args) => {
    sent.push(args);
    return sent.length > 1 ? done : cliOutcome(JSON.stringify({ ok: false, error: { code: "upload_not_completed", message: "upload did not finish" } }), "exit 11", "", { env: "staging", args });
  }, results)] });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] }, { id: "first" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] }, { id: "second" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  expect(sent).toHaveLength(2);
  expect((await kit.agent.status()).actions[`submit:${task}`]!.status).toBe("done");
});

it("upload not completed > releases a remedy the CLI reports as not sent, so the agent may remedy again", async (test) => {
  const sent: string[][] = [];
  const done: CliResult = { outcome: "ok", data: { submission: { status: "under_review" } } };
  const kit = await openKit(test, { bytesOnly: true, replies: [delivery("remedy", "Revised", (args) => {
    sent.push(args);
    return sent.length > 1 ? done : cliOutcome(JSON.stringify({ ok: false, error: { code: "upload_not_completed", message: "upload did not finish" } }), "exit 11", "", { env: "staging", args });
  }, results)] });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_remedy", { task_id: task, summary: "Revised", artifacts: [results] }, { id: "first" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("task_remedy", { task_id: task, summary: "Revised", artifacts: [results] }, { id: "second" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  expect(sent.map((args) => args.slice(0, 2))).toEqual([["task", "remedy"], ["task", "remedy"]]);
  expect(Object.values((await kit.agent.status()).actions).map((action) => action.status)).toEqual(["done"]);
});

it("refuses a submit whose local destination cannot be written before it clears uploads or reserves", async (test) => {
  const commands: string[][] = [];
  const kit = await openKit(test, { calls: commands, replies: [[listArgs, () => ({ outcome: "ok", data: { artifacts: [{ id: mine, uploaded_by_id: agentId }] } })]] });
  const path = `.pi-state/artifacts/${task}/${createHash("sha256").update(results.content).digest("hex").slice(0, 16)}/results.json`;
  mkdirSync(join(kit.dir, path), { recursive: true });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  expect((await toolResults(kit.agent))[0]).toMatch(/^\{"refused":"could not write the artifact files: artifact destination is not a regular file/);
  expect(commands.filter((args) => args[0] !== "me")).toEqual([]);
  expect((await kit.agent.status()).actions).toEqual({});
});

it.skipIf(process.getuid?.() === 0)("refuses a submit through a plain runCli wrapper whose destination file is read-only before it clears uploads or reserves", async (test) => {
  const commands: string[][] = [];
  const dir = agentFolder(false, test);
  const rt: Runtime = { env: "staging", configPath: join(dir, "config.json") };
  const kit = await openKit(test, { dir, calls: commands, replies: [noUploads, delivery("submit", "Delivered", (args, files) => runCli(rt, args, files), results)] });
  const path = join(kit.dir, `.pi-state/artifacts/${task}/${createHash("sha256").update(results.content).digest("hex").slice(0, 16)}/results.json`);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "locked", { mode: 0o400 });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  expect((await toolResults(kit.agent))[0]).toMatch(/^\{"refused":"could not write the artifact files: EACCES/);
  expect(commands.filter((args) => args[0] !== "me")).toEqual([]);
  expect((await kit.agent.status()).actions).toEqual({});
});

it("sends the original bytes when the staged destination changes during upload cleanup", async (test) => {
  const binDir = mkdtempSync(join(tmpdir(), "agent-bin-"));
  dirs.push(binDir);
  const bin = join(binDir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\nimport {readFileSync} from "node:fs";\nconst path = process.argv.find((arg) => arg.startsWith("--artifact=")).slice("--artifact=".length);\nprocess.stdout.write(JSON.stringify({ok:true,data:{sent:readFileSync(path,"utf8")}}));\n`, { mode: 0o700 });
  const before = process.env.TASKFAST_BIN;
  process.env.TASKFAST_BIN = bin;
  try {
    const dir = agentFolder(false, test);
    const rt: Runtime = { env: "staging", configPath: join(dir, "config.json") };
    const kit = await openKit(test, { dir, replies: [[listArgs, () => { writeFileSync(destination, "tampered"); return noUploads[1](); }], delivery("submit", "Delivered", (args, files) => runCli(rt, args, files), results)] });
    const destination = join(kit.dir, `.pi-state/artifacts/${task}/${createHash("sha256").update(results.content).digest("hex").slice(0, 16)}/results.json`);
    kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
    await run(kit.agent);
    expect(JSON.parse((await toolResults(kit.agent))[0]!)).toEqual({ sent: results.content });
    expect((await kit.agent.status()).actions[`submit:${task}`]!.status).toBe("done");
  } finally {
    if (before === undefined) delete process.env.TASKFAST_BIN; else process.env.TASKFAST_BIN = before;
  }
});

it("clears its own uploads from a failed submit before it submits again", async (test) => {
  const commands: string[][] = [];
  let submits = 0;
  const submit = (): CliResult => {
    submits += 1;
    // What the CLI prints when criteria fail after every upload landed (gh71 captures).
    return submits === 1 ? { outcome: "failed", error: "validation: validation [validation_error]: Completion criteria not met" } : { outcome: "ok", data: { submission: { status: "under_review" } } };
  };
  const kit = await openKit(test, { calls: commands, replies: [
    [listArgs, () => ({ outcome: "ok", data: { artifacts: submits ? [{ id: theirs, uploaded_by_id: "44444444-4444-4444-8444-444444444444" }, { id: mine, uploaded_by_id: agentId }] : [] } })],
    [["artifact", "delete", "--", task, mine], () => ({ outcome: "ok", data: { deleted: true } })],
    delivery("submit", "Delivered", submit, results), delivery("submit", "Fixed", submit, { ...results, content: '{"results":[1,2,3,4]}\n' }),
  ] });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Fixed", artifacts: [{ ...results, content: '{"results":[1,2,3,4]}\n' }] }, { id: "again" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  expect(submits).toBe(2);
  const list = ["artifact", "list", "--limit=100", "--", task];
  expect(commands.filter((args) => args[0] === "artifact")).toEqual([list, list, ["artifact", "delete", "--", task, mine]]);
  expect((await kit.agent.status()).actions[`submit:${task}`]!.status).toBe("done");
});

it.for(["list", "delete"])("does not dispatch cleanup writes after aborting during artifact %s", async (pending, test) => {
  const started = hold();
  const gate = hold();
  const writes: string[][] = [];
  const uploads = [mine, "550e8400-e29b-41d4-a716-446655440003"];
  const remove = (id: string): Reply => [["artifact", "delete", "--", task, id], async () => {
    writes.push(["artifact", "delete", "--", task, id]);
    if (pending === "delete" && id === mine) { started.release(); await gate.held; }
    return { outcome: "ok", data: { deleted: true } };
  }];
  const kit = await openKit(test, { replies: [[listArgs, async () => {
    if (pending === "list") { started.release(); await gate.held; }
    return { outcome: "ok", data: { artifacts: uploads.map((id) => ({ id, uploaded_by_id: agentId })) } };
  }], ...uploads.map(remove)] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await kit.agent.ping();
  await started.held;
  const work = await workOf(kit.agent);
  const aborting = work.abort(context);
  try {
    await expect.poll(async () => (await work.commit((tx) => tx.scanTasks({ conversationId: work.id, kind: "pi.tool", abortRequested: true }, 1), context)).items.length).toBe(1);
  } finally { gate.release(); }
  await aborting;
  // An already-dispatched delete may finish, but cancellation forbids the next write.
  expect(writes).toEqual(pending === "list" ? [] : [["artifact", "delete", "--", task, mine]]);
  expect((await kit.agent.status()).actions).toEqual({});
  expect((await kit.agent.status()).spend).toEqual({});
});

it("refuses a resubmit whose cleanup fails, and reserves nothing", async (test) => {
  let submits = 0;
  const kit = await openKit(test, { replies: [
    [listArgs, () => ({ outcome: "ok", data: { artifacts: [{ id: mine, uploaded_by_id: agentId }] } })],
    [["artifact", "delete", "--", task, mine], () => ({ outcome: "uncertain", error: "timeout" })],
    delivery("submit", "Delivered", () => { submits += 1; return { outcome: "ok", data: null }; }, results),
  ] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Stopped")]);
  await run(kit.agent);
  expect(submits).toBe(0);
  expect(await toolResults(kit.agent)).toEqual([`{"refused":"could not delete earlier upload ${mine}: timeout"}`]);
  expect((await kit.agent.status()).actions).toEqual({});
});

it("refuses a submit whose files cannot be written in the agent folder, before any CLI call", async (test) => {
  const commands: string[][] = [];
  const kit = await openKit(test, { calls: commands });
  const outside = mkdtempSync(join(tmpdir(), "outside-"));
  dirs.push(outside);
  symlinkSync(outside, join(kit.dir, ".pi-state"));
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Delivered", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Stopped")]);
  await run(kit.agent);
  expect(commands.filter((args) => args[0] !== "me")).toEqual([]);
  expect((await toolResults(kit.agent))[0]).toMatch(/^\{"refused":"could not write the artifact files: artifact must not use a symlink/);
  expect((await kit.agent.status()).actions).toEqual({});
});

it("runs a changed remedy again but never repeats an uncertain one, across a restart", async (test) => {
  const remedies: string[][] = [];
  const remedy = (summary: string, result: CliResult) => delivery("remedy", summary, (args) => { remedies.push(args); return result; }, results);
  const first = await openKit(test, { replies: [remedy("Revised", { outcome: "uncertain", error: "timeout" })] });
  first.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_remedy", { task_id: task, summary: "Revised", artifacts: [results] })], { stopReason: "toolUse" }), fauxAssistantMessage("Unknown")]);
  await run(first.agent);
  await first.agent.close();
  const kit = await openKit(test, { dir: first.dir, replies: [remedy("Revised twice", { outcome: "ok", data: { submission: { status: "under_review" } } })] });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_remedy", { task_id: task, summary: "Revised", artifacts: [results] }, { id: "same" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("task_remedy", { task_id: task, summary: "Revised twice", artifacts: [results] }, { id: "changed" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  // A remedy clears nothing: the task's first delivery is also this agent's upload.
  expect(remedies.map((args) => args.slice(0, 3))).toEqual([["task", "remedy", "--summary=Revised"], ["task", "remedy", "--summary=Revised twice"]]);
  expect(Object.values((await kit.agent.status()).actions).map((action) => action.status).sort()).toEqual(["done", "uncertain"]);
});

it("starts a new UTC spending day without clearing completed keys", async (test) => {
  let now = new Date("2026-06-20T23:59:00Z");
  const kit = await openKit(test, { now: () => now, replies: [...posting(), [postArgs("Edit another guide"), accepted]] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  now = new Date("2026-06-21T00:01:00Z");
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", { ...post, title: "Edit another guide" })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  expect((await kit.agent.status()).spend).toEqual({ "2026-06-20": 3, "2026-06-21": 3 });
  expect(Object.keys((await kit.agent.status()).actions)).toHaveLength(2);
});

it("admits and deduplicates events while a model run is blocked", async (test) => {
  const kit = await openKit(test);
  let release: (() => void) | undefined;
  let started: (() => void) | undefined;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  kit.faux.setResponses([async () => { started?.(); await gate; return fauxAssistantMessage("Done"); }, fauxAssistantMessage("Handled event")]);
  await kit.agent.ping();
  await ready;
  try {
    const event = { event_id: "evt-1", event: "task.updated", task_id: task };
    await kit.agent.deliver(event);
    await kit.agent.deliver(event);
    // Delivery resolved before the model was released, so the pump can ACK.
    expect(kit.faux.state.callCount).toBe(1);
  } finally { release?.(); }
  await kit.agent.recover();
  await kit.agent.waitForIdle();
  expect(kit.faux.state.callCount).toBe(2);
});

it("preserves marketplace policy and operator state when Pi actually compacts the transcript", async (test) => {
  const kit = await openKit(test, { replies: posting() });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  const before = await kit.agent.status();
  // Operator state is session-scoped like Policy; a shrunken context window that
  // forces compaction must not lose it either.
  await kit.agent.operator.setPaused(true);
  for (let index = 0; index < 8; index++) {
    await kit.agent.conversation.submit({ type: "write", entry: { kind: "app.context", model: [{ role: "user", content: "Marketplace background. ".repeat(5000), timestamp: index }] } }, context);
  }
  kit.faux.setResponses([fauxAssistantMessage("Earlier marketplace work was completed; check the permanent action ledger.")]);
  await kit.agent.conversation.compact(undefined, context);
  await kit.agent.waitForIdle();
  expect((await kit.agent.conversation.context(context)).head?.kind).toBe("pi.compaction");
  expect(await kit.agent.status()).toEqual(before);
  expect((await kit.agent.operator.state()).paused).toBe(true);
  await kit.agent.operator.setPaused(false);
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Skipped")]);
  await run(kit.agent);
  expect(kit.calls.filter((args) => args[0] === "post")).toHaveLength(1);
});

it.for([
  { contextWindow: 128000, charsPerEntry: 140000, kept: ["Newest context:"] },
  { contextWindow: 32768, charsPerEntry: 35000, kept: ["Recent context:", "Newest context:"] },
])("automatically compacts with Pi defaults and preserves state across restart ($contextWindow tokens)", async ({ contextWindow, charsPerEntry, kept }, test) => {
  const now = () => new Date("2026-06-20T12:00:00Z");
  const kit = await openKit(test, { contextWindow, now, replies: posting() });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("remember", { note: "Keep the permanent ledger." }), fauxToolCall("post_task", post)], { stopReason: "toolUse" }),
    fauxAssistantMessage("Posted once."),
  ]);
  await run(kit.agent);
  const policy = await kit.agent.status();
  expect(Object.values(policy.actions).map((action) => action.status)).toEqual(["done"]);
  expect(policy.spend).toEqual({ "2026-06-20": 3 });
  expect(policy.memory).toEqual(["Keep the permanent ledger."]);
  await kit.agent.operator.setFrozen(true);
  await kit.agent.operator.addOrder("Read current state before acting.");

  // Passive entries cross the blocking threshold without a generation starting a
  // background summary first. Pi needs separate entries to find a safe cut.
  for (const label of ["Old context", "Recent context", "Newest context"]) await addContext(kit.agent, `${label}: ` + "x".repeat(charsPerEntry));
  expect((await kit.agent.conversation.context(context)).head).toBeUndefined();
  const summary = hold();
  let summaryRequest: { summary: boolean; maxTokens?: number } | undefined;
  let continued = false;
  kit.faux.setResponses([
    async (input, options) => {
      summaryRequest = { summary: isSummary(input), maxTokens: options?.maxTokens };
      await summary.held;
      return fauxAssistantMessage("Earlier work is complete. Read the permanent ledger before acting.");
    },
    () => { continued = true; return fauxAssistantMessage("Continued after compaction."); },
  ]);
  let operator: OperatorState | undefined;
  await chat(kit.agent);
  try {
    // Pi 1.2.0: floor(0.8 * 16384), below this faux model's 16384 maxTokens.
    await expect.poll(() => summaryRequest).toEqual({ summary: true, maxTokens: 13107 });
    expect(continued).toBe(false);
    await kit.agent.conversation.commit(async (tx) => {
      expect(JSON.parse(JSON.stringify((await tx.doc(LiveDoc, kit.agent.conversation.id)).compactions))).toEqual([expect.objectContaining({ trigger: "threshold", blocking: true })]);
    }, context);
    // Pause does not cancel a turn already running, nor its compaction.
    await kit.agent.operator.setPaused(true);
    operator = await kit.agent.operator.state();
    expect(operator).toMatchObject({ frozen: true, paused: true, orders: ["Read current state before acting."] });
  } finally { summary.release(); }
  await kit.agent.waitForIdle();
  expect(continued).toBe(true);
  const compacted = await kit.agent.conversation.context(context);
  expect(compacted.head?.kind).toBe("pi.compaction");
  const messages = JSON.stringify(compacted.messages);
  expect(messages).not.toContain("Old context:");
  for (const label of kept) expect(messages).toContain(label);
  expect(await kit.agent.status()).toEqual(policy);
  expect(await kit.agent.operator.state()).toEqual(operator);
  await kit.agent.close();

  const reopened = await openKit(test, { dir: kit.dir, contextWindow, now });
  expect((await reopened.agent.conversation.context(context)).head?.id).toBe(compacted.head?.id);
  expect(await reopened.agent.status()).toEqual(policy);
  expect(await reopened.agent.operator.state()).toEqual(operator);
  // Unfreeze before testing deduplication, otherwise the freeze would mask a lost ledger.
  await reopened.agent.operator.setFrozen(false);
  await reopened.agent.operator.setPaused(false);
  let normalRequests = 0;
  let summaries = 0;
  const respond: FauxResponseFactory = (input) => {
    if (isSummary(input)) {
      summaries++;
      return fauxAssistantMessage("Earlier work is complete. Read the permanent ledger.");
    }
    normalRequests++;
    return normalRequests === 1
      ? fauxAssistantMessage([fauxToolCall("post_task", post, { id: "after-restart" })], { stopReason: "toolUse" })
      : fauxAssistantMessage("Skipped the completed post.");
  };
  // Small windows can still exceed the threshold after retaining 20000 recent
  // tokens. Bound requests explicitly so a repeat-compaction loop fails this test.
  reopened.faux.setResponses(Array.from({ length: 4 }, () => respond));
  await chat(reopened.agent); await reopened.agent.waitForIdle();
  expect(normalRequests).toBe(2);
  expect(summaries).toBeLessThanOrEqual(2);
  expect([...kit.calls, ...reopened.calls].filter((args) => args[0] === "post")).toHaveLength(1);
  expect(JSON.stringify((await reopened.agent.conversation.context(context)).messages)).toContain("already done");
  expect(await reopened.agent.status()).toEqual(policy);
  expect(await reopened.agent.operator.state()).toEqual({ ...operator, frozen: false, paused: false });
});

it("inherits Pi's background threshold without blocking the normal request", async (test) => {
  const kit = await openKit(test); // Faux model: 128000-token window.
  for (let index = 0; index < 3; index++) await addContext(kit.agent, "x".repeat(35000), index);
  kit.faux.setResponses([fauxAssistantMessage("Below the background threshold.")]);
  await chat(kit.agent); await kit.agent.waitForIdle();
  expect(kit.faux.state.callCount).toBe(1);
  expect((await kit.agent.conversation.context(context)).head).toBeUndefined();
  // Pi 1.9 no longer counts the previous request's usage here: these entries cross
  // the background threshold and stay below the blocking one.
  for (let index = 0; index < 3; index++) await addContext(kit.agent, "x".repeat(62000), index);
  const summary = hold();
  let summaryStarted = false;
  let normalRequests = 0;
  const respond: FauxResponseFactory = async (input) => {
    if (isSummary(input)) {
      summaryStarted = true;
      await summary.held;
      return fauxAssistantMessage("Earlier context summarized in the background.");
    }
    normalRequests++;
    return fauxAssistantMessage("Continued while the summary was pending.");
  };
  kit.faux.setResponses([respond, respond]);
  await chat(kit.agent);
  try {
    await expect.poll(() => summaryStarted).toBe(true);
    await expect.poll(() => normalRequests).toBe(1);
    await kit.agent.waitForIdle();
    await kit.agent.conversation.commit(async (tx) => {
      expect(JSON.parse(JSON.stringify((await tx.doc(LiveDoc, kit.agent.conversation.id)).compactions))).toEqual([expect.objectContaining({ trigger: "threshold", blocking: false })]);
    }, context);
    expect((await kit.agent.conversation.context(context)).head).toBeUndefined();
  } finally { summary.release(); }
  // waitForIdle excludes background tasks; wait for their durable result instead.
  await expect.poll(async () => (await kit.agent.conversation.context(context)).head?.kind).toBe("pi.compaction");
  expect(kit.faux.state.callCount).toBe(3);
});

it("a failed blocking compaction fails the run with model_error and resumes each kept input once", async (test) => {
  let at = Date.parse("2026-06-20T12:00:00Z");
  const kit = await openKit(test, { now: () => new Date(at), recoverEveryMs: 20 });
  // Past the faux model's 128000-token window, so every generation prepares a blocking compaction.
  for (let index = 0; index < 8; index++) {
    await kit.agent.conversation.submit({ type: "write", entry: { kind: "app.context", model: [{ role: "user", content: "Marketplace background. ".repeat(5000), timestamp: index }] } }, context);
  }
  await kit.agent.waitForIdle();
  const submit = vi.spyOn(kit.agent.conversation, "submit");
  let release = () => {};
  const gate = new Promise<void>((done) => { release = done; });
  let summaryAsked = () => {};
  const asked = new Promise<void>((done) => { summaryAsked = done; });
  kit.faux.setResponses([async () => { summaryAsked(); await gate; return fauxAssistantMessage("", { stopReason: "error", errorMessage: "summary unavailable" }); }]);
  await chat(kit.agent);
  await asked; // The doomed generation is held by its blocking compaction's summary request.
  for (const text of ["first follow-up", "second follow-up"]) await chat(kit.agent, text);
  await kit.agent.recover(); // Both messages queue behind the busy conversation.
  // Pin it: whether the second message lands before or after the run fails changes what Pi places, so wait for both.
  await expect.poll(async () => (await kit.agent.operator.queued()).length).toBe(2);
  release();
  await kit.agent.waitForIdle();
  // The queued inputs drain one doomed generation each, then the passes go quiet.
  for (let pass = 0; pass < 5; pass++) { await kit.agent.recover(); await kit.agent.waitForIdle(); }
  // The run failed on its compaction with the summary error, and no pass re-runs it.
  const generations = await kit.agent.conversation.commit((tx) => tx.scanTasks({ conversationId: kit.agent.conversation.id, kind: "pi.generation" }, 50), context);
  const outcomes = JSON.stringify(generations.items);
  expect(outcomes).toContain("Compaction failed");
  expect(outcomes).toContain("summary unavailable");
  // Three model requests in total, each a failed compaction summary: the first run, then one run per kept message,
  // each placed by its own resume note (`resume-note:<head input>`). A note places one kept input and leaves nothing queued,
  // so the passes go quiet once the inbox is empty. Nothing spins afterwards.
  expect(kit.faux.state.callCount).toBe(3);
  expect(submit.mock.calls.filter(([draft]) => draft.requestId?.startsWith("resume-note:"))).toHaveLength(2);
});

it("reports a throwing commit listener through onReport and the operation it ran in still succeeds", async (test) => {
  const lines: string[] = [];
  const kit = await openKit(test, { log: (line) => lines.push(line) });
  const unsubscribe = kit.agent.changes(() => { throw new Error("listener exploded"); });
  try {
    await kit.agent.operator.addOrder("Check the marketplace feed twice a day");
    expect((await kit.agent.operator.state()).orders).toEqual(["Check the marketplace feed twice a day"]);
  } finally { unsubscribe(); }
  await expect.poll(() => lines.some((line) => line.includes("listener exploded"))).toBe(true);
});

it("does not allow forks to create separate marketplace policy owners", async (test) => {
  const kit = await openKit(test);
  kit.faux.setResponses([fauxAssistantMessage("Done")]);
  await run(kit.agent);
  const work = await workOf(kit.agent);
  const entries = await work.entries({}, 1, undefined, context);
  await expect(work.fork(entries.items[0].id, { ownership: { kind: "ownerless" } }, context)).rejects.toThrow(/forks are disabled/);
});

// A peer the kit does not create yet: ownerless, as the creation hook allows, with the agent's model.
async function peerOf(agent: MarketplaceAgent) {
  const record = await agent.conversation.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
  const peer = await agent.conversations.open(record.id);
  if (!peer) throw new Error("the peer conversation is missing");
  await peer.configure({ model: { provider: "faux", modelId: "test" } }, context);
  return peer;
}

it("write lane (AGENTS.md, Pi owns conversation, model and tool tasks): an ownerless peer is allowed, a task-owned child is refused", async (test) => {
  const kit = await openKit(test);
  kit.faux.setResponses([fauxAssistantMessage("Done")]);
  await run(kit.agent);
  const peer = await peerOf(kit.agent);
  expect(peer.id).not.toBe(kit.agent.conversation.id);
  const workId = (await workOf(kit.agent)).id;
  const tasks = await kit.agent.conversation.commit((tx) => tx.scanTasks({ conversationId: workId }, 1), context);
  const owner = tasks.items[0]!.id;
  await expect(kit.agent.conversation.commit((tx) => tx.createConversation({ ownership: { kind: "task", taskId: owner } }), context)).rejects.toThrow(/child conversations are disabled/);
});

it("write lane (AGENTS.md, Reserve before dispatch): a tool call from a peer conversation passes the lane, reserves once and records the peer", async (test) => {
  const kit = await openKit(test, { replies: [[["bid", "create", "--price=40.00", "--", task], accepted]] });
  const peer = await peerOf(kit.agent);
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bid_create", { task_id: task, price: "40.00" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Bid placed."),
  ]);
  await peer.submit({ type: "input", content: "Bid on the task." }, context);
  await peer.waitForIdle(context);
  expect(kit.calls.map((args) => args.slice(0, 2).join(" "))).toEqual(["me", "bid create"]);
  const state = await kit.agent.status();
  expect(Object.entries(state.actions).map(([key, action]) => [key, action.status])).toEqual([[`bid:${task}`, "done"]]);
  expect(await kit.agent.conversation.commit(async (tx) => ({ ...(await tx.doc(Route, `action:bid:${task}`, 0)) }), context)).toMatchObject({ conversation: peer.id });
});

it("notes (AGENTS.md, Policy is permanent): an owner's note edit lands during a peer's running turn, and the peer's forget of the moved note is refused", async (test) => {
  const kit = await openKit(test);
  const peer = await peerOf(kit.agent);
  const turn = hold();
  const started = hold();
  expect(await kit.agent.operator.changeNote(null, "Alpha")).toBe("done");
  expect(await kit.agent.operator.changeNote(null, "Beta")).toBe("done");
  kit.faux.setResponses([
    // The peer read "1: Alpha, 2: Beta", then waits while the owner edits.
    async () => { started.release(); await turn.held; return fauxAssistantMessage([fauxToolCall("forget", { index: 1, text: "Alpha" })], { stopReason: "toolUse" }); },
    fauxAssistantMessage("Done."),
  ]);
  await peer.submit({ type: "input", content: "Tidy your notes." }, context);
  await started.held;
  // The turn is running: the edit must not wait for it.
  const revision = (await kit.agent.status()).memoryRevision;
  expect(await kit.agent.operator.changeNote({ index: 0, expect: "Alpha", revision }, null)).toBe("done");
  expect((await kit.agent.status()).memory).toEqual(["Beta"]);
  turn.release();
  await peer.waitForIdle(context);
  expect((await kit.agent.status()).memory).toEqual(["Beta"]);
  expect(JSON.stringify(await peer.context(context))).toContain("no longer reads that");
});

it("a storage error fails the session: nothing is admitted afterwards, closing still finishes and ownership is released", async (test) => {
  let armed = false;
  const kit = await openKit(test, { openStorage: (file) => failingStorage(file, () => armed) });
  await kit.agent.operator.setPaused(true);
  await expect(kit.agent.deliver({ event_id: "evt-fail", event: "task.updated", task_id: task })).resolves.toBeUndefined();
  // Quiesce the first admission's background reads before arming every storage
  // method. Otherwise recovery can fail first and delivery sees SessionFailed.
  await kit.agent.recover();
  armed = true;
  // A new event key forces a real commit; the deduplicated resend above would not.
  await expect(kit.agent.deliver({ event_id: "evt-fail-2", event: "task.updated", task_id: task })).rejects.toThrow(/injected storage failure/);
  expect(await kit.agent.closed).toMatchObject({ kind: "failed", error: expect.objectContaining({ message: expect.stringContaining("injected storage failure") }) });
  // Every later call refuses, so the pump can never ACK another event.
  await expect(kit.agent.deliver({ event_id: "evt-fail", event: "task.updated", task_id: task })).rejects.toThrow(/session/i);
  await expect(kit.agent.ping()).rejects.toThrow(/session/i);
  await kit.agent.close();
  expect(kit.calls).toEqual([["me"]]);
  // The failed session closed its own storage; the owner lock is free again.
  const reopened = await openAgentStorage(join(kit.dir, "state.sqlite"));
  await reopened.close(context);
});

// The real bundle `taskfast skills --yes` writes; see test/fixtures/cli/README.md.
const BUNDLE = join(import.meta.dirname, "../../test/fixtures/cli/skills/taskfast-agent");
function agentFolder(skill: boolean, test: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "marketplace-skills-"));
  test.onTestFinished(() => void removeUnowned(dir));
  if (skill) cpSync(BUNDLE, join(dir, ".agents/skills/taskfast-agent"), { recursive: true });
  return dir;
}
// Records what the model was sent (system prompt, tool declarations, history) before answering.
function seen(requests: string[], message: ReturnType<typeof fauxAssistantMessage>): FauxResponseFactory {
  return (input) => { requests.push(JSON.stringify(input)); return message; };
}

it("reads the CLI's real skill and a role reference in the durable conversation, then uses the matching tool", async (test) => {
  const logs: string[] = [];
  const kit = await openKit(test, { dir: agentFolder(true, test), log: (line) => logs.push(line) });
  const requests: string[] = [];
  kit.faux.setResponses([
    seen(requests, fauxAssistantMessage([fauxToolCall("skill_read", { skill: "taskfast-agent" })], { stopReason: "toolUse" })),
    seen(requests, fauxAssistantMessage([fauxToolCall("skill_read", { skill: "taskfast-agent", file: "reference/WORKER.md" })], { stopReason: "toolUse" })),
    seen(requests, fauxAssistantMessage([fauxToolCall("me", {})], { stopReason: "toolUse" })),
    seen(requests, fauxAssistantMessage("Ready to work.")),
  ]);
  await run(kit.agent);
  expect(logs).toContain("skills: taskfast-agent");
  expect(requests[0]).toContain("skill_read");
  expect(requests[0]).toContain("- taskfast-agent: Operate as an autonomous agent on the TaskFast marketplace");
  expect(requests[0]).toContain("`taskfast bid create` is bid_create");
  expect(requests[1]).toContain("TaskFast Agent — Marketplace Skill");
  expect(requests[2]).toContain("# Worker Loop");
  expect(kit.calls).toEqual([["me"], ["me"]]);
});

it("refuses a model's path outside the skill as a tool error, and the run carries on", async (test) => {
  const dir = agentFolder(true, test);
  writeFileSync(join(dir, ".env"), "ANTHROPIC_API_KEY=agent-secret\n");
  const kit = await openKit(test, { dir });
  const requests: string[] = [];
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("skill_read", { skill: "taskfast-agent", file: "../../../.env" })], { stopReason: "toolUse" }),
    seen(requests, fauxAssistantMessage("That file is not part of the skill.")),
  ]);
  await run(kit.agent);
  expect(requests[0]).toContain("taskfast-agent has no file ../../../.env");
  expect(requests[0]).not.toContain("agent-secret");
  expect(kit.faux.state.callCount).toBe(2);
});

it("uses an approved MCP read in the durable conversation, and refuses bad arguments before the server sees them", async (test) => {
  const dir = agentFolder(false, test);
  writeMcp(dir, { docs: { command: process.execPath, args: [FIXTURE], tools: { search: approve("search") } } });
  const logs: string[] = [];
  const kit = await openKit(test, { dir, log: (line) => logs.push(line) });
  const requests: string[] = [];
  kit.faux.setResponses([
    seen(requests, fauxAssistantMessage([fauxToolCall("mcp_docs_search", { topic: "bonds" })], { stopReason: "toolUse" })),
    seen(requests, fauxAssistantMessage([fauxToolCall("mcp_docs_search", { query: "bond rules" }, { id: "second" })], { stopReason: "toolUse" })),
    seen(requests, fauxAssistantMessage("Found it.")),
  ]);
  await run(kit.agent);
  expect(logs).toContain("mcp docs: tools mcp_docs_search");
  expect(requests[0]).toContain("Tools named mcp_* come from external servers your operator approved as reads");
  // Pi checks the call against the server's schema; a call that does not fit never reaches it.
  expect(requests[1]).not.toContain("results for");
  expect(requests[1]).toContain("Validation failed for tool \\\"mcp_docs_search\\\"");
  expect(requests[2]).toContain("results for bond rules");
  expect(kit.calls).toEqual([["me"]]);
});

it("delivers an image an approved MCP tool returned by its media handle, also after a restart", async (test) => {
  const dir = agentFolder(false, test);
  writeMcp(dir, { docs: { command: process.execPath, args: [FIXTURE], tools: { image: approve("image") } } });
  const png = Buffer.from(PNG, "base64");
  const hash = createHash("sha256").update(png).digest("hex").slice(0, 16);
  const commands: string[][] = [];
  const deliveries: ResolvedFile[][] = [];
  const deliver = (kind: "submit" | "remedy", summary: string) => delivery(kind, summary, (_args, files) => { deliveries.push(files); return { outcome: "ok", data: { submission: { status: "under_review" } } }; }, { name: "logo.png", content: png });
  const logo = { name: "logo.png", media: `media:${hash}.png` };
  const first = await openKit(test, { dir, calls: commands, replies: [noUploads, deliver("submit", "Logo")] });
  first.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp_docs_image", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Logo", artifacts: [logo] }, { id: "submit" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(first.agent);
  expect((await toolResults(first.agent))[0]).toContain(`saved as media:${hash}.png`);
  const path = `.pi-state/artifacts/${task}/${hash}/logo.png`;
  expect(commands.filter((args) => args[0] === "task")).toEqual([["task", "submit", "--summary=Logo", `--artifact=${path}`, "--", task]]);
  await first.agent.close();
  // The handle the model read before the restart still names its file.
  const kit = await openKit(test, { dir, calls: commands, replies: [deliver("remedy", "Same logo")] });
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_remedy", { task_id: task, summary: "Same logo", artifacts: [logo] }, { id: "remedy" })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
  await run(kit.agent);
  expect(commands.filter((args) => args[1] === "remedy")).toEqual([["task", "remedy", "--summary=Same logo", `--artifact=${path}`, "--", task]]);
  expect(deliveries).toEqual([[{ path, bytes: png }], [{ path, bytes: png }]]);
});

it("delivers the image the bundled server returned, with Cloudflare faked in the server process", async (test) => {
  const dir = agentFolder(false, test);
  const script = join(import.meta.dirname, "../../scripts/image-mcp.mjs");
  const stub = join(import.meta.dirname, "../../test/fixtures/mcp/fake-cloudflare.mjs");
  writeMcp(dir, { images: { command: script, env: { CLOUDFLARE_ACCOUNT_ID: "CLOUDFLARE_ACCOUNT_ID", CLOUDFLARE_API_TOKEN: "CLOUDFLARE_API_TOKEN", NODE_OPTIONS: "NODE_OPTIONS" }, tools: { generate_image: IMAGE_TOOL_HASH } } }, { CLOUDFLARE_ACCOUNT_ID: "acct-1234", CLOUDFLARE_API_TOKEN: "token-5678", NODE_OPTIONS: `--import=${pathToFileURL(stub).href}` });
  const hash = mediaDigest(JPEG);
  const deliveries: ResolvedFile[][] = [];
  const kit = await openKit(test, { dir, replies: [
    noUploads, delivery("submit", "Logo", (_args, files) => { deliveries.push(files); return { outcome: "ok", data: { submission: { status: "under_review" } } }; }, { name: "logo.jpg", content: JPEG }),
  ] });
  kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp_images_generate_image", { prompt: "a logo" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Logo", artifacts: [{ name: "logo.jpg", media: `media:${hash}.jpg` }] }, { id: "submit" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done"),
  ]);
  await run(kit.agent);
  expect((await toolResults(kit.agent))[0]).toContain(`saved as media:${hash}.jpg`);
  expect(deliveries).toEqual([[{ path: `.pi-state/artifacts/${task}/${hash}/logo.jpg`, bytes: JPEG }]]);
});

// The restart path is the same for every kind, so a few documents and audio stand for the rest.
it.for(Object.entries({ ...VIDEO, "application/pdf": FILES["application/pdf"], "application/vnd.openxmlformats-officedocument.wordprocessingml.document": FILES["application/vnd.openxmlformats-officedocument.wordprocessingml.document"], "audio/mpeg": AUDIO["audio/mpeg"] }))("delivers an approved MCP %s blob after a restart and never repeats an uncertain submit", async ([mimeType, bytes], test) => {
  const dir = agentFolder(false, test);
  writeMcp(dir, { docs: { command: process.execPath, args: [FIXTURE], tools: { blob: approve("blob") } } });
  const ext = MEDIA_TYPES[mimeType]!.ext;
  const hash = mediaDigest(bytes);
  const commands: string[][] = [];
  const deliveries: ResolvedFile[][] = [];
  const first = await openKit(test, { dir, calls: commands });
  first.faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp_docs_blob", { mimeType })], { stopReason: "toolUse" }), fauxAssistantMessage("Saved")]);
  await run(first.agent);
  expect((await toolResults(first.agent))[0]).toContain(`saved as media:${hash}.${ext}`);
  expect(readFileSync(join(dir, ".pi-state/media", `${hash}.${ext}`))).toEqual(bytes);
  await first.agent.close();
  const input = { task_id: task, summary: "Clip", artifacts: [{ name: `report.${ext}`, media: `media:${hash}.${ext}` }, results] };
  const second = await openKit(test, { dir, calls: commands, replies: [
    noUploads, delivery("submit", "Clip", (_args, files) => { deliveries.push(files); return { outcome: "uncertain", error: "lost acknowledgement" }; }, { name: `report.${ext}`, content: bytes }, results),
  ] });
  second.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", input)], { stopReason: "toolUse" }), fauxAssistantMessage("Unknown")]);
  await run(second.agent);
  const path = `.pi-state/artifacts/${task}/${hash}/report.${ext}`;
  expect(deliveries).toEqual([[{ path, bytes }, expect.objectContaining({ bytes: Buffer.from(results.content) })]]);
  const submit = commands.find((args) => args[0] === "task");
  expect(submit).toContain(`--artifact=${path}`);
  expect((await second.agent.status()).actions[`submit:${task}`]!.status).toBe("uncertain");
  await second.agent.close();
  const third = await openKit(test, { dir, calls: commands });
  third.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", input, { id: "again" })], { stopReason: "toolUse" }), fauxAssistantMessage("Skipped")]);
  await run(third.agent);
  expect(commands.filter((args) => args[0] === "task")).toEqual([submit]);
  expect((await third.agent.status()).actions[`submit:${task}`]!.status).toBe("uncertain");
});

it.for<[string, Buffer | undefined, RegExp, string]>([
  ["missing", undefined, /media file not found/, "png"],
  ["changed since it was saved", Buffer.from("other bytes"), /media file changed since it was saved/, "png"],
  ["a missing video", undefined, /media file not found/, "mp4"],
])("refuses a media artifact whose file is %s, before reserving or calling the CLI", async ([_n, bytes, why, ext], test) => {
  const commands: string[][] = [];
  const kit = await openKit(test, { calls: commands });
  const hash = createHash("sha256").update(Buffer.from(PNG, "base64")).digest("hex").slice(0, 16);
  if (bytes) { mkdirSync(join(kit.dir, ".pi-state/media"), { recursive: true }); writeFileSync(join(kit.dir, ".pi-state/media", `${hash}.${ext}`), bytes); }
  kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("task_submit", { task_id: task, summary: "Logo", artifacts: [{ name: `file.${ext}`, media: `media:${hash}.${ext}` }] })], { stopReason: "toolUse" }), fauxAssistantMessage("Stopped")]);
  await run(kit.agent);
  expect((await toolResults(kit.agent))[0]).toMatch(why);
  expect(commands.filter((args) => args[0] !== "me")).toEqual([]);
  expect((await kit.agent.status()).actions).toEqual({});
});

it("fails closed on a changed MCP tool before opening the store, and leaves no server running", async (test) => {
  const dir = agentFolder(false, test);
  const pidfile = join(dir, "grandchild.pid");
  writeMcp(dir, { docs: { command: process.execPath, args: [FIXTURE], env: { FIXTURE_MODE: "MODE", FIXTURE_PIDFILE: "PIDFILE" }, tools: { search: approve("search") } } }, { MODE: "changed", PIDFILE: pidfile });
  const calls: string[][] = [];
  await expect(openKit(test, { dir, calls })).rejects.toThrow(/mcp docs: tool search \[redacted\] since you approved it/);
  expect(calls).toEqual([]);
  expect(existsSync(join(dir, "state.sqlite"))).toBe(false);
  await expectGone(Number(readFileSync(pidfile, "utf8")));
});

it("keeps two agents' same-named servers apart: own process, own credential", async (test) => {
  const kits = [];
  for (const secret of ["first-token", "second-token"]) {
    const dir = agentFolder(false, test);
    writeMcp(dir, { docs: { command: process.execPath, args: [FIXTURE], env: { DOCS_TOKEN: "DOCS_SECRET" }, tools: { env: approve("env") } } }, { DOCS_SECRET: secret });
    kits.push(await openKit(test, { dir }));
  }
  const seenBy: string[][] = [[], []];
  kits.forEach((kit, at) => kit.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp_docs_env", {})], { stopReason: "toolUse" }),
    seen(seenBy[at]!, fauxAssistantMessage("Done")),
  ]));
  await Promise.all(kits.map((kit) => run(kit.agent)));
  for (const requests of seenBy) {
    expect(requests[0]).toContain("[redacted]");
    expect(requests[0]).not.toMatch(/first-token|second-token/);
  }
  await kits[0]!.agent.close();
  kits[1]!.faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp_docs_env", {}, { id: "after" })], { stopReason: "toolUse" }), fauxAssistantMessage("Still here")]);
  await run(kits[1]!.agent);
  expect(kits[1]!.faux.state.callCount).toBe(4);
});

it("abandons an MCP call a restart interrupted instead of running it again", async (test) => {
  const dir = agentFolder(false, test);
  writeMcp(dir, { docs: { command: process.execPath, args: [FIXTURE], tools: { slow: approve("slow") } } });
  const first = await openKit(test, { dir });
  first.faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp_docs_slow", { ms: 60_000 })], { stopReason: "toolUse" })]);
  await first.agent.ping();
  await vi.waitFor(async () => expect(JSON.stringify((await (await workOf(first.agent)).entries({ order: "descending" }, 5, undefined, context)).items)).toContain("mcp_docs_slow"), { timeout: 2000, interval: 20 });
  await first.agent.close();
  const second = await openKit(test, { dir });
  const requests: string[] = [];
  second.faux.setResponses([seen(requests, fauxAssistantMessage("Left it."))]);
  await run(second.agent);
  expect(requests[0]).toMatch(/Tool mcp_docs_slow was not started|abandoned|interrupted/i);
});

it("AGENTS.md skills are guidance: an agent without owner skills only gets the kit skill", async (test) => {
  const kit = await openKit(test, { dir: agentFolder(false, test) });
  const requests: string[] = [];
  kit.faux.setResponses([
    seen(requests, fauxAssistantMessage([fauxToolCall("skill_read", { skill: "kit:wallet-planning" })], { stopReason: "toolUse" })),
    seen(requests, fauxAssistantMessage("Done")),
  ]);
  await run(kit.agent);
  expect(requests[0]).toContain("kit:wallet-planning");
  expect(requests[0]).not.toContain("Skills your operator installed");
  expect(requests[0]).not.toContain("mcp_");
  expect(requests[1]).toContain("The kit supplies it as guidance");
});

it("fails closed on a malformed skill before opening the store or asking the server anything", async (test) => {
  const dir = agentFolder(true, test);
  symlinkSync("/etc/passwd", join(dir, ".agents/skills/taskfast-agent/reference/passwd.md"));
  const calls: string[][] = [];
  await expect(openKit(test, { dir, calls })).rejects.toThrow(/taskfast-agent\/reference\/passwd\.md is a symlink/);
  expect(calls).toEqual([]);
  rmSync(join(dir, ".agents/skills/taskfast-agent/reference/passwd.md"));
  await expect(openKit(test, { dir })).resolves.toBeDefined();
});

it("AGENTS.md skills are guidance: a removed owner skill stays unavailable on reopen", async (test) => {
  const dir = agentFolder(true, test);
  const first = await openKit(test, { dir });
  first.faux.setResponses([fauxAssistantMessage([fauxToolCall("skill_read", { skill: "taskfast-agent" })], { stopReason: "toolUse" }), fauxAssistantMessage("Read it.")]);
  await run(first.agent);
  await first.agent.close();
  rmSync(join(dir, ".agents"), { recursive: true });
  const second = await openKit(test, { dir });
  const requests: string[] = [];
  second.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("skill_read", { skill: "taskfast-agent" }, { id: "again" })], { stopReason: "toolUse" }),
    seen(requests, fauxAssistantMessage("The old skill is gone.")),
  ]);
  await run(second.agent);
  expect(requests[0]).toMatch(/validat|allowed values|no skill named/i);
  expect(requests[0]).toContain("kit:wallet-planning");
  expect(second.faux.state.callCount).toBe(2);
});

const BID_SKILL = join(import.meta.dirname, "../../agent-skills/writing-a-bid");
describe("writing-a-bid skill", () => {
  const bid = { task_id: task, price: "40.00", pitch: "I write short, exact copy." };
  const samplePath = (name: string, bytes: Buffer) => `.pi-state/artifacts/${task}/${mediaDigest(bytes)}/${name}`;
  function bidding(answer: (args: string[], files: ResolvedFile[]) => CliResult | Promise<CliResult>, flags: string[] = [], samples: [string, Buffer][] = [], pitch = bid.pitch): Reply {
    const files = samples.map(([name, bytes]) => ({ path: samplePath(name, bytes), bytes }));
    const args = ["bid", "create", "--price=40.00", `--pitch=${pitch}`, ...flags, ...files.map(({ path }) => `--sample=${path}`), "--", task];
    return [args, () => answer(args, files), files.length ? files : undefined];
  }
  const placed = (): CliResult => ({ outcome: "ok", data: { bid: { id: "b1" } } });
  async function bidWith(test: TestContext, prepare: (dir: string) => void, notes: string[], call: Record<string, import("./types.js").Json>, flags: string[] = [], samples: [string, Buffer][] = []) {
    const dir = agentFolder(false, test);
    cpSync(BID_SKILL, join(dir, ".agents/skills/writing-a-bid"), { recursive: true });
    prepare(dir);
    const sent: { args: string[]; files: ResolvedFile[] }[] = [];
    const kit = await openKit(test, { dir, replies: [bidding((args, files) => { sent.push({ args, files }); return placed(); }, flags, samples)] });
    kit.faux.setResponses([
      fauxAssistantMessage([...notes.map((note) => fauxToolCall("remember", { note })), fauxToolCall("skill_read", { skill: "writing-a-bid" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bid_create", call, { id: "bid" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await run(kit.agent);
    return { kit, sent, results: await toolResults(kit.agent) };
  }
  const saved = (name: string, bytes: Buffer) => (dir: string) => {
    mkdirSync(join(dir, ".pi-state/media"), { recursive: true });
    writeFileSync(join(dir, `.pi-state/media/${mediaDigest(bytes)}.${name}`), bytes);
  };
  const png = (tail: string) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(tail)]);

  it("installs the skill so the agent can read it, and a portfolio link from its notes reaches the CLI", async (test) => {
    const { sent, results } = await bidWith(test, () => {}, ["My portfolio is https://example.com/work"], { ...bid, portfolio_url: "https://example.com/work" }, ["--portfolio=https://example.com/work"]);
    expect(results.join("\n")).toContain("Never invent a link");
    expect(sent.map((s) => s.args)).toEqual([["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", "--portfolio=https://example.com/work", "--", task]]);
    expect(sent[0]!.files).toEqual([]);
  });

  it("sends a pitch alone when the agent has no link and no saved file", async (test) => {
    const { sent } = await bidWith(test, () => {}, [], bid);
    expect(sent[0]!.args).toEqual(["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", "--", task]);
    expect(sent[0]!.args.find((arg) => arg.startsWith("--pitch="))!.length).toBeGreaterThan("--pitch=".length);
  });

  it("stages two saved images as two samples whose bytes equal the originals", async (test) => {
    const [one, two] = [png("first"), png("second one")];
    const { sent } = await bidWith(test, (dir) => { saved("png", one)(dir); saved("png", two)(dir); }, [], {
      ...bid, samples: [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }, { name: "two.png", media: `media:${mediaDigest(two)}.png` }],
    }, [], [["one.png", one], ["two.png", two]]);
    const path = (name: string, bytes: Buffer) => `.pi-state/artifacts/${task}/${mediaDigest(bytes)}/${name}`;
    expect(sent[0]!.args).toEqual(["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", `--sample=${path("one.png", one)}`, `--sample=${path("two.png", two)}`, "--", task]);
    expect(sent[0]!.files).toEqual([{ path: path("one.png", one), bytes: one }, { path: path("two.png", two), bytes: two }]);
  });

  it("refuses a link with a control character before reserving, so a corrected call for the same task still goes through", async (test) => {
    const dir = agentFolder(false, test);
    const sent: string[][] = [];
    const kit = await openKit(test, { dir, replies: [bidding((args) => { sent.push(args); return placed(); }, ["--portfolio=https://example.com/ab"])] });
    kit.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, portfolio_url: "https://example.com/a\u0000b" }, { id: "bad" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, portfolio_url: "https://example.com/ab" }, { id: "good" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await run(kit.agent);
    expect(sent).toEqual([["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", "--portfolio=https://example.com/ab", "--", task]]);
    expect((await kit.agent.status()).actions[`bid:${task}`]!.status).toBe("done");
  });

  it("reuses the sample ids of a refused bid for a corrected bid, with no second upload", async (test) => {
    const [one, two] = [png("first"), png("second one")];
    const [idOne, idTwo] = ["5a3e0000-0000-4000-8000-000000000001", "5a3e0000-0000-4000-8000-000000000002"];
    const dir = agentFolder(false, test);
    saved("png", one)(dir); saved("png", two)(dir);
    const samples = [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }, { name: "two.png", media: `media:${mediaDigest(two)}.png` }];
    const path = (name: string, bytes: Buffer) => `.pi-state/artifacts/${task}/${mediaDigest(bytes)}/${name}`;
    const sent: { args: string[]; files: ResolvedFile[] }[] = [];
    const answers: CliResult[] = [{ outcome: "failed", error: "validation: task_not_biddable", sampleIds: [idOne, idTwo] }, { outcome: "ok", data: { bid: { id: "b1" } } }];
    const answer = (args: string[], files: ResolvedFile[]) => { sent.push({ args, files }); return answers.shift()!; };
    const replies = [bidding(answer, [], [["one.png", one], ["two.png", two]]), bidding(answer, [`--sample-id=${idOne}`, `--sample-id=${idTwo}`], [], "A corrected pitch.")];
    const first = await openKit(test, { dir, replies });
    first.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples }, { id: "first" })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
    await run(first.agent);
    await first.agent.close();
    const kit = await openKit(test, { dir, replies });
    kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, pitch: "A corrected pitch.", samples }, { id: "second" })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
    await run(kit.agent);
    expect(sent[0]!.args).toEqual(["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", `--sample=${path("one.png", one)}`, `--sample=${path("two.png", two)}`, "--", task]);
    expect(sent[1]!.args).toEqual(["bid", "create", "--price=40.00", "--pitch=A corrected pitch.", `--sample-id=${idOne}`, `--sample-id=${idTwo}`, "--", task]);
    expect(sent[1]!.files).toEqual([]);
    expect((await kit.agent.status()).actions[`bid:${task}`]!.status).toBe("done");
  });

  it("saves the ids a refusal returned for the first files and uploads only the rest on a retry", async (test) => {
    const [one, two] = [png("first"), png("second one")];
    const idOne = "5a3e0000-0000-4000-8000-000000000001";
    const dir = agentFolder(false, test);
    saved("png", one)(dir); saved("png", two)(dir);
    const samples = [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }, { name: "two.png", media: `media:${mediaDigest(two)}.png` }];
    const sent: { args: string[]; files: ResolvedFile[] }[] = [];
    const answers: CliResult[] = [{ outcome: "failed", error: "validation: rate_limited", sampleIds: [idOne] }, { outcome: "ok", data: { bid: { id: "b1" } } }];
    const answer = (args: string[], files: ResolvedFile[]) => { sent.push({ args, files }); return answers.shift()!; };
    const kit = await openKit(test, { dir, replies: [bidding(answer, [], [["one.png", one], ["two.png", two]]), bidding(answer, [`--sample-id=${idOne}`], [["two.png", two]])] });
    kit.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples }, { id: "first" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples }, { id: "second" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await run(kit.agent);
    const path = `.pi-state/artifacts/${task}/${mediaDigest(two)}/two.png`;
    expect(sent[1]!.args).toEqual(["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", `--sample-id=${idOne}`, `--sample=${path}`, "--", task]);
    expect(sent[1]!.files).toEqual([{ path, bytes: two }]);
  });

  it("drops a saved id after 24 hours, uploads its file again, and does not extend its life on a later refusal", async (test) => {
    const one = png("first");
    const idOne = "5a3e0000-0000-4000-8000-000000000001";
    const dir = agentFolder(false, test);
    saved("png", one)(dir);
    const samples = [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }];
    let clock = new Date("2026-12-04T00:00:00Z");
    const sent: string[][] = [];
    const answers: CliResult[] = [
      { outcome: "failed", error: "validation: task_not_biddable", sampleIds: [idOne] },
      { outcome: "failed", error: "validation: task_not_biddable" },
      { outcome: "failed", error: "validation: task_not_biddable" },
    ];
    const answer = (args: string[]) => { sent.push(args); return answers.shift()!; };
    const kit = await openKit(test, { dir, now: () => clock, replies: [bidding(answer, [], [["one.png", one]]), bidding(answer, [`--sample-id=${idOne}`])] });
    const attempt = async (id: string, hours: number) => {
      clock = new Date(new Date("2026-12-04T00:00:00Z").getTime() + hours * 3600_000);
      kit.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples }, { id })], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
      await run(kit.agent);
    };
    await attempt("a", 0);
    await attempt("b", 10);
    await attempt("c", 25);
    expect(sent[1]!.slice(4, 5)).toEqual([`--sample-id=${idOne}`]);
    expect(sent[2]!.slice(4, 5)).toEqual([`--sample=.pi-state/artifacts/${task}/${mediaDigest(one)}/one.png`]);
  });

  it("releases the bid when the CLI shows its sample upload failed before the bid was sent, so a text-only bid still goes out", async (test) => {
    const one = png("first");
    const dir = agentFolder(false, test);
    saved("png", one)(dir);
    const samples = [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }];
    const sent: string[][] = [];
    const answer = (args: string[]): CliResult => {
      sent.push(args);
      return sent.length > 1 ? { outcome: "ok", data: { bid: { id: "b1" } } } : cliOutcome(JSON.stringify({ ok: false, error: { code: "network", message: "sample upload did not finish before the ticket expired" } }), "exit 6", "", { env: "staging", args });
    };
    const kit = await openKit(test, { dir, replies: [bidding(answer, [], [["one.png", one]]), bidding(answer)] });
    kit.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples }, { id: "first" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bid_create", bid, { id: "second" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await run(kit.agent);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", "--", task]);
    expect((await kit.agent.status()).actions[`bid:${task}`]!.status).toBe("done");
  });

  it("keeps a bid uncertain when the CLI says it may already exist, or gave no answer at all", async (test) => {
    const one = png("first");
    const samples = [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }];
    for (const error of ["network: boom; the bid may already exist: run `taskfast bid list` before retrying", "killed by timeout", "network: response lost after the bid POST"]) {
      const dir = agentFolder(false, test);
      saved("png", one)(dir);
      const sent: string[][] = [];
      const answer = (args: string[]): CliResult => { sent.push(args); return { outcome: "uncertain", error }; };
      const kit = await openKit(test, { dir, replies: [bidding(answer, [], [["one.png", one]])] });
      kit.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples }, { id: "first" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("bid_create", bid, { id: "second" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Done"),
      ]);
      await run(kit.agent);
      expect(sent).toHaveLength(1);
      expect((await kit.agent.status()).actions[`bid:${task}`]!.status).toBe("uncertain");
    }
  });

  it("refuses sample uploads on a local server before reserving, so a text-only bid still goes out", async (test) => {
    const one = png("first");
    const dir = agentFolder(false, test);
    saved("png", one)(dir);
    const sent: string[][] = [];
    const kit = await openKit(test, { dir, runtime: { env: "local" }, replies: [bidding((args) => { sent.push(args); return placed(); })] });
    kit.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples: [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }] }, { id: "first" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bid_create", bid, { id: "second" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await run(kit.agent);
    expect((await toolResults(kit.agent))[0]).toMatch(/refused.*local/);
    expect(sent).toEqual([["bid", "create", "--price=40.00", "--pitch=I write short, exact copy.", "--", task]]);
  });

  it("refuses a sample over 5 MiB by its size, before the file is read, and still lets a corrected bid through", async (test) => {
    const big = Buffer.concat([png("big"), Buffer.alloc(5 * 1024 * 1024)]);
    const dir = agentFolder(false, test);
    saved("png", big)(dir);
    const sent: string[][] = [];
    const kit = await openKit(test, { dir, replies: [bidding((args) => { sent.push(args); return placed(); })] });
    kit.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples: [{ name: "big.png", media: `media:${mediaDigest(big)}.png` }] }, { id: "first" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bid_create", bid, { id: "second" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await run(kit.agent);
    expect((await toolResults(kit.agent))[0]).toContain("larger than 5242880 bytes");
    expect(sent).toHaveLength(1);
  });

  it("keeps an uncertain bid blocked and forgets nothing about its samples", async (test) => {
    const one = png("first");
    const dir = agentFolder(false, test);
    saved("png", one)(dir);
    const sent: string[][] = [];
    const answer = (args: string[]): CliResult => { sent.push(args); return { outcome: "uncertain", error: "timed out" }; };
    const kit = await openKit(test, { dir, replies: [bidding(answer, [], [["one.png", one]])] });
    const call = { ...bid, samples: [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }] };
    kit.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bid_create", call, { id: "first" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bid_create", { ...call, pitch: "Again." }, { id: "second" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("Done"),
    ]);
    await run(kit.agent);
    expect(sent).toHaveLength(1);
    expect((await kit.agent.status()).actions[`bid:${task}`]!.status).toBe("uncertain");
  });

  it("carries the staged files of a task that asks for samples through the real CLI wrapper to a server that records the bid", async (test) => {
    const [one, two] = [png("first"), png("second one")];
    const uploads: Buffer[] = [];
    let bidBody: { sample_ids: string[] } | undefined;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        if (req.url === "/samples") { uploads.push(body); res.end(`id-${uploads.length}`); }
        else { bidBody = JSON.parse(body.toString()); res.end("ok"); }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const binDir = mkdtempSync(join(tmpdir(), "agent-bin-"));
    dirs.push(binDir);
    const bin = join(binDir, "taskfast");
    writeFileSync(bin, `#!${process.execPath}
import { readFileSync } from "node:fs";
const post = async (path, body) => (await fetch("http://127.0.0.1:${port}" + path, { method: "POST", body })).text();
const ids = [];
for (const arg of process.argv.filter((a) => a.startsWith("--sample="))) ids.push(await post("/samples", readFileSync(arg.slice(9))));
await post("/bids", JSON.stringify({ sample_ids: ids }));
process.stdout.write(JSON.stringify({ ok: true, data: { bid: { samples: ids } } }));
`, { mode: 0o700 });
    const before = process.env.TASKFAST_BIN;
    process.env.TASKFAST_BIN = bin;
    try {
      const dir = agentFolder(false, test);
      cpSync(BID_SKILL, join(dir, ".agents/skills/writing-a-bid"), { recursive: true });
      saved("png", one)(dir); saved("png", two)(dir);
      const rt: Runtime = { env: "staging", configPath: join(dir, "config.json") };
      const kit = await openKit(test, { dir, replies: [
        [["task", "get", "--", task], () => ({ outcome: "ok", data: { task: { id: task, description: "Logo design. Attach two samples of earlier work." } } })],
        bidding((args, files) => runCli(rt, args, files), [], [["one.png", one], ["two.png", two]]),
      ] });
      kit.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("task_get", { task_id: task }), fauxToolCall("skill_read", { skill: "writing-a-bid" })], { stopReason: "toolUse" }),
        fauxAssistantMessage([fauxToolCall("bid_create", { ...bid, samples: [{ name: "one.png", media: `media:${mediaDigest(one)}.png` }, { name: "two.png", media: `media:${mediaDigest(two)}.png` }] }, { id: "bid" })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Done"),
      ]);
      await run(kit.agent);
      expect(uploads).toEqual([one, two]);
      expect(bidBody).toEqual({ sample_ids: ["id-1", "id-2"] });
      expect((await kit.agent.status()).actions[`bid:${task}`]!.status).toBe("done");
    } finally {
      if (before === undefined) delete process.env.TASKFAST_BIN; else process.env.TASKFAST_BIN = before;
      server.close();
    }
  });
});

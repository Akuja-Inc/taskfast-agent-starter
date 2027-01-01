import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { consoleProjection } from "../src/console-projection.js";
import { view, type ConsoleView } from "../src/console.js";
import { openMarketplaceAgent, parameters, type MarketplaceAgent } from "../src/core/agent.js";
import { cliOutcome, type CliResult } from "../src/core/cli.js";
import { Conversations } from "../src/core/conversation-list.js";
import { Policy, Route } from "../src/core/policy.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { openAgentStorage } from "../src/core/storage.js";
import { TOOLS } from "../src/core/tools.js";
import type { Json } from "../src/core/types.js";
import { example } from "./example.js";

const T = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const NOW = "2027-01-15T00:00:00.000Z";
const NAME = "escrow_payout_approval";
const argv = ["escrow", "payout-approval", "--", T];
const recorded = { action: "payout_approval_recorded", task_id: T, escrow_id: `0x${"ab".repeat(32)}`, from: `0x${"12".repeat(20)}`, deadline: 1800129600 };
const check = `Call task_get with task_id ${T} and check task.settlement.payment_status. Only disbursed confirms payment. If pending, wait. Report settled without disbursed or a persistently missing or conflicting payment status to the operator.`;
const saved = { ...recorded, note: `Payout approval saved. No funds moved in this call. Wait for TaskFast to process the payout. ${check}` };
const uncertain = `Could not confirm whether the payout approval was saved. Do not repeat this call. Wait for a fresh approval request before trying again. ${check} If task_get fails, ask the operator to check connectivity.`;
const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const directory = () => {
  const dir = mkdtempSync(join(tmpdir(), "payout-recovery-"));
  dirs.push(dir);
  return dir;
};
const modelsForTest = () => {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, faux };
};
const tool = (name: string, input: Record<string, Json>, id: string) => fauxAssistantMessage([fauxToolCall(name, input, { id })], { stopReason: "toolUse" });
const call = (v: ConsoleView, id: string) => v.timeline.flatMap((turn) => turn.replies.flatMap((reply) => reply.calls)).find((call) => call.id === id);
const err = (code: string, message: string, exit: number, name = "escrow payout-approval") =>
  cliOutcome(JSON.stringify({ ok: false, environment: "local", dry_run: false, error: { code, message } }), `exit ${exit}`, "",
    name === "escrow payout-approval" ? { env: "local", args: argv, exitCode: exit } : undefined);

async function open(steps: Array<[string[], CliResult]>, dir = directory()) {
  const { models, faux } = modelsForTest();
  const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" };
  const runtime = { env: "local" as const, configPath: join(dir, "config.json") };
  const requests: string[][] = [];
  const unexpected: unknown[] = [];
  const expected: Array<[string[], CliResult]> = [[["me"], { outcome: "ok", data: { profile: { id: ACCOUNT } } }], ...steps];
  faux.setResponses([fauxAssistantMessage("History recovered.")]);
  const agent = await openMarketplaceAgent({
    storePath: join(dir, "state.sqlite"), runtime, spec, models, now: () => new Date(NOW),
    command: async (rt, args, files) => {
      const next = expected[requests.length];
      requests.push(args);
      if (!next || JSON.stringify(args) !== JSON.stringify(next[0]) || JSON.stringify(rt) !== JSON.stringify(runtime) || files !== undefined) {
        unexpected.push({ rt, args, files });
        return { outcome: "failed", error: "unexpected CLI request" };
      }
      return next[1];
    },
  });
  closers.push(() => agent.close());
  const console = async (at = agent.conversation.id) => {
    const row = (await agent.conversations.overview({ find: at })).found;
    return view("local", { id: "shop", spec, agent }, row);
  };
  const exactRequests = () => {
    expect(unexpected).toEqual([]);
    expect(requests).toEqual(expected.map(([args]) => args));
  };
  return { agent, faux, console, exactRequests };
}

async function send(agent: MarketplaceAgent, id: string, text = "Check payout approval.", conversation?: ConversationId) {
  await agent.operator.message({ requestId: id, text, conversation });
  await agent.waitForIdle();
}

it("AGENTS.md payout approval required reaches the poster and web operator", async () => {
  const kit = await open([
    [["task", "approve", "--", T], err("approved_payout_not_signed", "Task approved, but the payout approval was not recorded. Do not approve again.", 9, "task approve")],
    [argv, { outcome: "ok", data: recorded }],
  ]);
  kit.faux.setResponses([tool("task_approve", { task_id: T }, "approve"), fauxAssistantMessage("Work approved. Approval for payout was not recorded.")]);
  await send(kit.agent, "first-review", "Approve the submitted work.");
  expect(call(await kit.console(), "approve")).toMatchObject({ outcome: "uncertain", error: expect.stringMatching(/^approved_payout_not_signed:/) });
  const input: string[] = [];
  kit.faux.setResponses([
    (req) => { input.push(JSON.stringify(req)); return tool(NAME, { task_id: T }, "repair"); },
    (req) => { input.push(JSON.stringify(req)); return fauxAssistantMessage("Approval saved. Check payment status."); },
  ]);
  await kit.agent.deliver({ event_id: "payout-approval-request", event: "payout_approval_required", task_id: T });
  await kit.agent.recover();
  await kit.agent.waitForIdle();
  const job = (await kit.agent.conversations.list()).find((row) => row.taskId === T);
  expect(job).toMatchObject({ taskId: T, kind: "job" });
  const v = await kit.console(job!.id as ConversationId);
  expect(input[0]).toContain("payout_approval_required");
  expect(input[0]).toContain("approved_payout_not_signed");
  expect(input[1]).toContain(check);
  const repaired = call(v, "repair");
  expect(repaired).toMatchObject({ name: NAME, outcome: "ok", arguments: { task_id: T } });
  expect(JSON.parse(repaired!.result!)).toEqual(saved);
  expect(consoleProjection().taskGroups(v)).toEqual({ POSTED: [{ id: T, via: NAME }], BIDDING: [], "WORKING ON": [] });
  expect(Object.entries(v.actions)).toContainEqual([expect.stringMatching(new RegExp(`^payout-approval:${T}:\\d+$`)), expect.objectContaining({ status: "done", amount: 0 })]);
  kit.exactRequests();
}, 30_000);

it("AGENTS.md old settle history reopens without dispatch", async () => {
  const dir = directory();
  const { models, faux } = modelsForTest();
  let reserved!: () => void;
  const reachedReservation = new Promise<void>((resolve) => { reserved = resolve; });
  const registry = createRegistry();
  const legacyResult = { action: "settled", task_id: T };
  const legacyRuns: string[] = [];
  registry.install(defineExtension({ name: "legacy-kit", tools: [defineTool({
    name: "settle", description: "Old settle tool", parameters: parameters(TOOLS.escrow_payout_approval!.schema), replay: "unsafe",
    execute: async (input, api, ctx) => {
      const id = (input as { task_id: string }).task_id;
      legacyRuns.push(id);
      await api.commit(async (tx) => {
        const policy = await tx.doc(Policy);
        policy.actions[`settle:${id}`] = { status: id === T ? "done" : "reserved", at: NOW, day: NOW.slice(0, 10), amount: 0 };
        (await tx.doc(Route, `action:settle:${id}`, api.conversationId)).at = NOW;
      }, ctx);
      if (id === OTHER) {
        reserved();
        const signal = ctx.abortSignal;
        if (!signal) throw new Error("Missing tool abort signal");
        signal.throwIfAborted();
        await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return { output: [{ type: "text", text: JSON.stringify(legacyResult) }] };
    },
  })] }));
  const legacy = await Harness.open(await openAgentStorage(join(dir, "state.sqlite")), { models, registry }, context);
  closers.push(() => legacy.close(context));
  const root = await legacy.root(context, { agent: { model: { provider: "faux", modelId: "test" } } });
  await root.commit(async (tx) => {
    (await tx.doc(Policy)).identity = { env: "local", agentId: ACCOUNT };
    const index = await tx.doc(Conversations);
    index.initialized = true;
    index.open[String(root.id)] = { kind: "operator", title: "Earlier conversation", createdAt: NOW, activityAt: NOW };
  }, context);
  const submit = (text: string) => root.submit({ type: "input", requestId: text, content: text }, context);
  faux.setResponses([tool("settle", { task_id: T }, "old-result"), fauxAssistantMessage("Old result stored.")]);
  await submit("Completed call");
  await legacy.waitForIdle(context);
  expect(legacyRuns).toEqual([T]);
  faux.setResponses([tool("settle", { task_id: OTHER }, "old-interrupted")]);
  await submit("Interrupted call");
  await reachedReservation;
  await expect(openAgentStorage(join(dir, "state.sqlite"))).rejects.toThrow(/already owned/);
  await legacy.close(context);

  const kit = await open([[argv, { outcome: "ok", data: recorded }]], dir);
  await kit.agent.waitForIdle();
  expect(kit.agent.conversation.id).toBe(root.id);
  const reopened = await kit.console();
  expect(call(reopened, "old-result")).toMatchObject({ name: "settle", outcome: "ok", result: JSON.stringify(legacyResult) });
  expect(call(reopened, "old-interrupted")).toMatchObject({ name: "settle", arguments: { task_id: OTHER } });
  expect(reopened.actions).toEqual({
    [`settle:${T}`]: { status: "done", at: NOW, day: NOW.slice(0, 10), amount: 0 },
    [`settle:${OTHER}`]: { status: "uncertain", at: NOW, day: NOW.slice(0, 10), amount: 0 },
  });
  kit.faux.setResponses([
    tool("settle", { task_id: T }, "retired"), tool(NAME, { task_id: T }, "renew"), fauxAssistantMessage("Approval saved."),
  ]);
  await send(kit.agent, "renew-after-upgrade");
  const after = await kit.console();
  expect(call(after, "retired")).toMatchObject({ name: "settle", outcome: "failed", error: expect.stringContaining("Tool settle is not available") });
  expect(JSON.parse(call(after, "renew")!.result!)).toEqual(saved);
  expect(legacyRuns).toEqual([T, OTHER]);
  kit.exactRequests();
}, 30_000);

it("AGENTS.md payout failure keeps its correction in the timeline", async () => {
  const lost = err("network", "raw transport message", 6);
  const question = "Which payout should I check next?";
  const post = { title: "Next job", description: "Edit the product guide again.", budget: "9.00", pickup_deadline_hours: 24 };
  const postArgs = ["post", "--title=Next job", "--description=Edit the product guide again.", "--budget=9.00", "--pickup-deadline-hours=24", "--yes"];
  const kit = await open([
    [argv, err("validation", "validation [approval_lifetime_out_of_range]: check clock", 7)],
    [argv, lost],
    [argv, lost],
    [["task", "approve", "--", T], err("approved_payout_not_signed", "Approval recorded, payout approval missing.", 9, "task approve")],
    [["platform", "config"], { outcome: "ok", data: { config: { submission_fee: "3.00" } } }],
    [postArgs, err("network", "post reply lost", 6, "post")],
  ]);
  kit.faux.setResponses([tool(NAME, { task_id: T }, "clock"), fauxAssistantMessage("The host clock needs attention.")]);
  await send(kit.agent, "clock-refusal");
  const first = await kit.console();
  expect(call(first, "clock")).toMatchObject({ outcome: "failed", error: "The CLI refused to record the payout approval.", note: "Ask the operator to correct the host clock before requesting a new payout approval." });
  expect(first.conversations.needs).toEqual([]);
  kit.faux.setResponses([tool(NAME, { task_id: T }, "lost"), fauxAssistantMessage("I could not confirm the save.")]);
  const { id } = await kit.agent.conversations.create({ requestId: "lost-save", text: "Repair the approved task." });
  await kit.agent.waitForIdle();
  const second = await kit.console(id);
  expect(call(second, "lost")).toMatchObject({ outcome: "uncertain", error: "The CLI did not give a verifiable payout approval result.", note: uncertain });
  expect(second.conversations.needs).toEqual([expect.objectContaining({ id, needs: expect.objectContaining({ kind: "uncertain", text: `${NAME}: ${uncertain}` }) })]);
  kit.faux.setResponses([tool("ask_operator", { question }, "question"), fauxAssistantMessage("I asked the operator.")]);
  const other = (await kit.agent.conversations.create({ requestId: "question-before-failure", text: "Ask which payout to check." })).id;
  await kit.agent.waitForIdle();
  const before = (await kit.console(other)).conversations.needs.find((row) => row.id === other)?.needs;
  expect(before).toMatchObject({ kind: "question", text: question });
  kit.faux.setResponses([tool(NAME, { task_id: T }, "lost-with-question"), fauxAssistantMessage("The payout is unconfirmed.")]);
  await send(kit.agent, "repair-with-question", "Check the repair while the question is open.", other);
  kit.faux.setResponses([tool("task_approve", { task_id: T }, "approve-with-question"), fauxAssistantMessage("Payout approval missing.")]);
  await send(kit.agent, "approve-with-question", "Approve the delivered work.", other);
  const third = await kit.console(other);
  expect(call(third, "lost-with-question")).toMatchObject({ outcome: "uncertain", note: uncertain });
  expect(third.conversations.needs.find((row) => row.id === other)?.needs).toEqual(before);
  expect(third.attention).toContainEqual(expect.objectContaining({ kind: "uncertain", id: expect.stringMatching(/^payout-approval:/), conversation: other, amount: 0 }));
  kit.faux.setResponses([fauxAssistantMessage("I will check payment status.")]);
  expect(await kit.agent.conversations.answer(other, { requestId: "answer-payout", text: "Check the product guide.", revision: third.conversations.revision })).toBe("done");
  await kit.agent.waitForIdle();
  const restored = await kit.console(other);
  expect(restored.attention.filter((item) => item.kind === "uncertain" && item.conversation === other)).toEqual([
    expect.objectContaining({ id: expect.stringMatching(/^payout-approval:/), amount: 0 }),
    expect.objectContaining({ id: `approve:${T}`, amount: 0 }),
  ]);
  const approveLine = "task_approve: the command may have reached the server. Counted, never retried.";
  expect(restored.selected?.needs).toMatchObject({ kind: "uncertain", text: `${NAME}: ${uncertain}\n${approveLine}` });
  expect(Object.values(restored.spend)).toEqual([0]);

  kit.faux.setResponses([tool("ask_operator", { question }, "mixed-question"), fauxAssistantMessage("I asked the operator.")]);
  await send(kit.agent, "question-before-post", "Ask before acting again.", other);
  kit.faux.setResponses([tool("post_task", post, "post-with-question"), fauxAssistantMessage("The post is unconfirmed.")]);
  await send(kit.agent, "post-with-question", "Post the next task while the question is open.", other);
  const mixed = await kit.console(other);
  expect(mixed.selected?.needs).toMatchObject({ kind: "question", text: question });
  kit.faux.setResponses([fauxAssistantMessage("I will check both requests.")]);
  expect(await kit.agent.conversations.answer(other, { requestId: "answer-both", text: "Check both requests.", revision: mixed.conversations.revision })).toBe("done");
  await kit.agent.waitForIdle();
  const both = await kit.console(other);
  expect(both.selected?.needs).toMatchObject({ kind: "uncertain", text: `${NAME}: ${uncertain}\n${approveLine}\npost_task: the command may have reached the server. Counted, never retried.` });
  expect(Object.values(both.spend)).toEqual([3]);
  kit.exactRequests();
}, 30_000);

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it } from "vitest";
import { example } from "../../test/example.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "./agent.js";
import type { CliResult } from "./cli.js";
import { Conversations, type ConversationRow } from "./conversations.js";
import { Events } from "./events.js";
import { FROZEN, Operator } from "./operator.js";
import { Policy, Route } from "./policy.js";
import { parseAgentSpec } from "./spec.js";
import type { Limits } from "./types.js";

// The conversation list, creation, needs and answers, against real SQLite and Pi stores.
const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
const agents: MarketplaceAgent[] = [];
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.close().catch(() => {})));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const agentId = "33333333-3333-4333-8333-333333333333";
const post = { title: "Edit the guide", description: "Copy edit the short guide.", budget: "10.00", pickup_deadline_hours: 24 };
async function kit(options: { dir?: string; limits?: Limits; command?: (args: string[]) => Promise<CliResult> } = {}) {
  let dir = options.dir;
  if (!dir) { dir = mkdtempSync(join(tmpdir(), "conversations-")); dirs.push(dir); }
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const calls: string[][] = [];
  const agent = await openMarketplaceAgent({
    storePath: join(dir, "state.sqlite"),
    spec: { ...parseAgentSpec(example("brisk-poster")), model: "faux:test", ...(options.limits ? { limits: options.limits } : {}) },
    runtime: { env: "staging", configPath: join(dir, "config.json") }, models,
    command: async (_runtime, args): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "me") return { outcome: "ok", data: { profile: { id: agentId } } };
      if (args[0] === "platform") return { outcome: "ok", data: { config: { submission_fee: "3.00" } } };
      return options.command ? options.command(args) : { outcome: "ok" };
    },
  });
  agents.push(agent);
  return { agent, faux, dir, calls };
}
const idle = async (agent: MarketplaceAgent, id: number) => (await agent.conversations.open(id as never))!.waitForIdle(context);
const rowOf = async (agent: MarketplaceAgent, id: number) => (await agent.conversations.list()).find((row) => row.id === id);
const userText = (messages: Awaited<ReturnType<MarketplaceAgent["transcript"]>>) => JSON.stringify(messages.filter((message) => message.role === "user"));

it("conversations (plan 7.10): a chat created while paused gets its opening input once, after a reopen, and never again", async () => {
  const first = await kit();
  await first.agent.operator.setPaused(true);
  const { id } = await first.agent.conversations.create({ requestId: "req-1", text: "Look at today's bids." });
  // The creation commit stored the conversation and its pending input; nothing was submitted.
  expect(first.faux.state.callCount).toBe(0);
  expect((await rowOf(first.agent, id))?.first).toEqual({ requestId: `first:${id}`, text: "Look at today's bids." });
  await first.agent.close();
  const second = await kit({ dir: first.dir });
  expect(second.faux.state.callCount).toBe(0);
  second.faux.setResponses([fauxAssistantMessage("Looked.")]);
  await second.agent.operator.setPaused(false);
  await idle(second.agent, id);
  expect(second.faux.state.callCount).toBe(1);
  expect((await rowOf(second.agent, id))?.first).toBeUndefined();
  expect(userText(await second.agent.transcript(20, id as never))).toContain("Look at today's bids.");
  await second.agent.close();
  const third = await kit({ dir: first.dir });
  third.faux.setResponses([fauxAssistantMessage("Again?")]);
  await third.agent.recover();
  await idle(third.agent, id);
  expect(third.faux.state.callCount).toBe(0);
});

it("conversations (plan 7.2): two creates with one request ID make one conversation, and another ID makes another", async () => {
  const { agent } = await kit();
  await agent.operator.setPaused(true);
  const [one, two] = await Promise.all([agent.conversations.create({ requestId: "req-2", text: "First words." }), agent.conversations.create({ requestId: "req-2", text: "Retried words." })]);
  expect(one.id).toBe(two.id);
  expect((await agent.conversations.create({ requestId: "req-2", text: "Retried again." })).id).toBe(one.id);
  const other = await agent.conversations.create({ requestId: "req-3", text: "Another chat." });
  expect(other.id).not.toBe(one.id);
  const listed = await agent.conversations.list();
  expect(listed.map((row) => row.title).sort()).toEqual(["Another chat.", "Earlier conversation", "First words."]);
  expect(listed.find((row) => row.id === one.id)?.first?.text).toBe("First words.");
  for (const input of [{ requestId: "", text: "x" }, { requestId: "r", text: "  " }, { requestId: "r", text: "x".repeat(20_001) }]) await expect(agent.conversations.create(input)).rejects.toThrow();
});

it("conversations (plan 7.10): a reopen refuses a list that names a conversation the store does not have", async () => {
  const first = await kit();
  const missing: ConversationRow = { kind: "operator", title: "Ghost", createdAt: "2026-06-20T00:00:00.000Z", activityAt: "2026-06-20T00:00:00.000Z" };
  await first.agent.conversation.commit(async (tx) => { (await tx.doc(Conversations)).open["9999"] = missing; }, context);
  await first.agent.close();
  await expect(kit({ dir: first.dir })).rejects.toThrow(/conversation 9999 is listed but the store does not have it/);
});

it("conversations (AGENTS.md, Policy is permanent): the new documents leave the Policy, Operator and Events shapes as they were", async () => {
  const { agent, faux } = await kit();
  faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
  await agent.ping();
  await agent.waitForIdle();
  expect([Policy.definition.kind, Policy.definition.version, Operator.definition.kind, Operator.definition.version]).toEqual(["taskfast.policy", 2, "taskfast.operator", 1]);
  expect([Events.definition.kind, Events.definition.version]).toEqual(["taskfast.events", 1]);
  expect(Object.keys(await agent.status()).sort()).toEqual(["actions", "identity", "memory", "memoryRevision", "spend"]);
  expect(Object.keys(await agent.operator.state()).sort()).toEqual(["checked", "frozen", "messages", "orderRevision", "orders", "paused"]);
  expect(Object.values(await agent.operator.events())).toEqual([]);
  expect((await agent.conversations.list()).map((row) => [row.title, row.kind, row.state])).toEqual([["Earlier conversation", "operator", "idle"]]);
});

it("conversations (plan 7.10): archiving the earlier conversation keeps it out of the list across reopens; a job is not archivable", async () => {
  const first = await kit();
  const { id } = await first.agent.conversations.create({ requestId: "req-4", text: "Chat." });
  await first.agent.operator.setPaused(true);
  const rootId = (await first.agent.conversations.list()).find((row) => row.title === "Earlier conversation")!.id;
  // The earlier conversation runs every event until slice 5, so it cannot be archived.
  expect(await first.agent.conversations.archive(rootId)).toBe("not_archivable");
  expect(await first.agent.conversations.archive(id)).toBe("done");
  expect(await first.agent.conversations.archive(id)).toBe("not_found");
  await first.agent.conversation.commit(async (tx) => { (await tx.doc(Conversations)).open["7"] = { kind: "job", title: "A job", createdAt: "2026-06-20T00:00:00.000Z", activityAt: "2026-06-20T00:00:00.000Z" }; }, context);
  expect(await first.agent.conversations.archive(7 as never)).toBe("not_archivable");
  await first.agent.conversation.commit(async (tx) => { delete (await tx.doc(Conversations)).open["7"]; }, context);
  await first.agent.close();
  const second = await kit({ dir: first.dir });
  expect((await second.agent.conversations.list()).map((row) => row.id)).toEqual([rootId]);
});

it("conversations (plan 7.12): a refused money write puts a refusal on the calling conversation, and a frozen one says why", async () => {
  const { agent, faux } = await kit({ limits: { perJobUsd: 2, dailyUsd: 50 } });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Refused.")]);
  await agent.ping();
  await agent.waitForIdle();
  const refused = (await agent.conversations.list()).find((row) => row.title === "Check-in")!;
  expect(refused.state).toBe("needs-you");
  expect(refused.needs).toMatchObject({ kind: "refused", text: expect.stringMatching(/\$3 is more than your \$2 per job/) });
  expect(await agent.conversations.answer(refused.id, { requestId: "ack-1", text: "Raise nothing; skip it." })).toBe("done");
  expect((await rowOf(agent, refused.id))?.needs).toBeUndefined();
  await agent.waitForIdle();
  await agent.operator.setFrozen(true);
  faux.setResponses([fauxAssistantMessage([fauxToolCall("post_task", { ...post, title: "Another guide" })], { stopReason: "toolUse" }), fauxAssistantMessage("Frozen.")]);
  await agent.ping();
  await agent.waitForIdle();
  // The answered check-in finished and left the list, so the frozen refusal sits on the check-in that ping opened.
  expect((await agent.conversations.list()).find((row) => row.title === "Check-in")?.needs).toMatchObject({ kind: "refused", text: FROZEN });
});

it("conversations (plan 7.12): ask_operator puts a question with its options on the conversation, and the answer clears it and reaches the model once", async () => {
  const { agent, faux } = await kit();
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Translate the names only?", options: "Names only | Ask the poster" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Waiting for you."),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  const asked = (await agent.conversations.list()).find((row) => row.title === "Check-in")!;
  expect(asked).toMatchObject({ state: "needs-you", needs: { kind: "question", text: "Translate the names only?", options: ["Names only", "Ask the poster"] } });
  expect(JSON.stringify(await agent.transcript(20, asked.id as never))).toContain("Your operator has been asked");
  // While paused the answer is buffered with the question cleared in one commit, and nothing reaches the model.
  await agent.operator.setPaused(true);
  const asks = faux.state.callCount;
  faux.setResponses([fauxAssistantMessage("Names only, then.")]);
  expect(await agent.conversations.answer(asked.id, { requestId: "ans-1", text: "Names only." })).toBe("done");
  expect((await rowOf(agent, asked.id))?.needs).toBeUndefined();
  expect(faux.state.callCount).toBe(asks);
  expect(await agent.operator.queued()).toMatchObject([{ requestId: "answer:ans-1", text: "Names only." }]);
  // The retry comes while the answer is still buffered: once it runs, the finished check-in leaves the list and a retry would find nothing.
  expect(await agent.conversations.answer(asked.id, { requestId: "ans-1", text: "Names only." })).toBe("done");
  await agent.operator.setPaused(false);
  await agent.waitForIdle();
  expect((await rowOf(agent, asked.id))?.needs).toBeUndefined();
  expect(userText(await agent.transcript(30, asked.id as never)).split("Message from your operator:").length - 1).toBe(1);
  expect(await agent.conversations.answer(9999 as never, { requestId: "ans-2", text: "Hello." })).toBe("not_found");
});

it("conversations (plan 7.12): ask_operator refuses options past four and a conversation the list does not name", async () => {
  const { agent, faux } = await kit();
  const record = await agent.conversation.commit((tx) => tx.createConversation({ ownership: { kind: "ownerless" } }), context);
  const unlisted = (await agent.conversations.open(record.id))!;
  await unlisted.configure({ model: { provider: "faux", modelId: "test" } }, context);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Too many?", options: "a|b|c|d|e" }), fauxToolCall("ask_operator", { question: "Who answers?" })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Done."),
  ]);
  await unlisted.submit({ type: "input", content: "Ask something." }, context);
  await unlisted.waitForIdle(context);
  const seen = JSON.stringify(await unlisted.context(context));
  expect(seen).toContain("options are at most 4 answers");
  expect(seen).toContain("this conversation is not listed");
  expect((await agent.conversations.list()).filter((row) => row.needs)).toEqual([]);
});

it("conversations (plan 7.1): a list row shows running while its turn runs, and transcripts read one conversation at a time", async () => {
  const { agent, faux } = await kit();
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let started = () => {};
  const running = new Promise<void>((resolve) => { started = resolve; });
  faux.setResponses([async () => { started(); await held; return fauxAssistantMessage("Looked."); }]);
  const { id } = await agent.conversations.create({ requestId: "req-5", text: "Look around." });
  await running;
  expect((await rowOf(agent, id))?.state).toBe("running");
  release();
  await idle(agent, id);
  expect((await rowOf(agent, id))?.state).toBe("idle");
  expect(JSON.stringify(await agent.transcript(20, id as never))).toContain("Looked.");
  expect(JSON.stringify(await agent.transcript(20))).not.toContain("Looked.");
  await expect(agent.transcript(20, 9999 as never)).rejects.toThrow(/no conversation 9999/);
});

// plan 7.2: Slice 3 measures a store with a year of routes. 150,000 is the plan's estimate;
// the default is smaller so the suite stays quick. TASKFAST_ROUTES=150000 records the real figure.
it("conversations (plan 7.2): a store holding many route documents reopens and commits", async () => {
  const total = Number(process.env.TASKFAST_ROUTES ?? 3000);
  const first = await kit();
  for (let from = 0; from < total; from += 500) {
    await first.agent.conversation.commit(async (tx) => {
      for (let n = from; n < Math.min(total, from + 500); n++) (await tx.doc(Route, `action:seed-${n}`, 1)).at = "2026-06-20T00:00:00.000Z";
    }, context);
  }
  await first.agent.close();
  const began = performance.now();
  const second = await kit({ dir: first.dir });
  const opened = performance.now();
  await second.agent.operator.addOrder("Still works.");
  const committed = performance.now();
  // A reservation writes a new route beside the seeded ones.
  second.faux.setResponses([fauxAssistantMessage([fauxToolCall("bid_create", { task_id: "11111111-1111-4111-8111-111111111111", price: "40.00" })], { stopReason: "toolUse" }), fauxAssistantMessage("Bid placed.")]);
  await second.agent.ping();
  await second.agent.waitForIdle();
  const reserved = performance.now();
  console.info(`routes=${total} open=${Math.round(opened - began)}ms commit=${Math.round(committed - opened)}ms turn-with-reservation=${Math.round(reserved - committed)}ms`);
  expect(Object.values((await second.agent.status()).actions).map((action) => action.status)).toEqual(["done"]);
  expect((await second.agent.operator.state()).orders).toEqual(["Still works."]);
  expect((await second.agent.conversations.list()).map((row) => row.title).sort()).toEqual(["Check-in", "Earlier conversation", "Task 11111111"]);
});

const ask = (question: string) => fauxAssistantMessage([fauxToolCall("ask_operator", { question })], { stopReason: "toolUse" });

it("conversations (plan 7.12): a retried old answer request ID clears no newer question and sends nothing", async () => {
  const { agent, faux } = await kit();
  faux.setResponses([ask("Q1?"), fauxAssistantMessage("Waiting."), ask("Q2?"), fauxAssistantMessage("Waiting again.")]);
  await agent.ping();
  await agent.waitForIdle();
  const { id } = (await agent.conversations.list())[0]!;
  expect(await agent.conversations.answer(id, { requestId: "r1", text: "Yes." })).toBe("done");
  await agent.waitForIdle();
  expect((await rowOf(agent, id))?.needs).toMatchObject({ kind: "question", text: "Q2?" });
  const calls = faux.state.callCount;
  expect(await agent.conversations.answer(id, { requestId: "r1", text: "Yes." })).toBe("done");
  await agent.waitForIdle();
  expect((await rowOf(agent, id))?.needs).toMatchObject({ kind: "question", text: "Q2?" });
  expect(faux.state.callCount).toBe(calls);
});

it("conversations (plan 7.12): a later question or refusal does not replace an unanswered question", async () => {
  const { agent, faux } = await kit({ limits: { perJobUsd: 2, dailyUsd: 50 } });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "First?" }), fauxToolCall("ask_operator", { question: "Second?" })], { stopReason: "toolUse" }), fauxAssistantMessage([fauxToolCall("post_task", post)], { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
  await agent.ping();
  await agent.waitForIdle();
  expect((await agent.conversations.list())[0]!.needs).toMatchObject({ kind: "question", text: "First?" });
});

it("conversations (plan 7.10): a crash after the opening input is submitted and before it is cleared submits nothing twice", async () => {
  const first = await kit();
  first.faux.setResponses([fauxAssistantMessage("Looked.")]);
  const { id } = await first.agent.conversations.create({ requestId: "req-9", text: "Look at today's bids." });
  await idle(first.agent, id);
  expect(first.faux.state.callCount).toBe(1);
  // The lost clear: the row still holds the opening input Pi already has.
  await first.agent.conversation.commit(async (tx) => { (await tx.doc(Conversations)).open[String(id)]!.first = { requestId: `first:${id}`, text: "Look at today's bids." }; }, context);
  await first.agent.close();
  const second = await kit({ dir: first.dir });
  second.faux.setResponses([fauxAssistantMessage("Again?")]);
  await second.agent.recover();
  await idle(second.agent, id);
  expect(second.faux.state.callCount).toBe(0);
  expect((await rowOf(second.agent, id))?.first).toBeUndefined();
  expect(userText(await second.agent.transcript(20, id as never)).split("Look at today's bids.").length - 1).toBe(1);
});

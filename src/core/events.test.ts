import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { Conversations, type Needs } from "./conversation-list.js";
import { EVENT_RETRY, Events, openEventWork, type EventWorkHost } from "./events.js";
import { setNeeds } from "./needs-you.js";
import { openAgentStorage } from "./storage.js";

// The event machine against real Pi submissions and persistent SQLite, not a marketplace agent.
const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close(context).catch(() => {})));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const event = (id: string) => ({ event_id: id, event: "message_received" });
const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "scripted model failure" });
function marker() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}
async function open(options: {
  dir?: string;
  clock?: { at: number };
  maySchedule?: () => Promise<boolean>;
  wrap?: (conversation: EventWorkHost["conversation"]) => EventWorkHost["conversation"];
} = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "event-work-"));
  if (!dirs.includes(dir)) dirs.push(dir);
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(await openAgentStorage(join(dir, "state.sqlite")), {
    models, registry: createRegistry(), settings: { toolExecution: "sequential" },
  }, context);
  harnesses.push(harness);
  const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "test" } } });
  const clock = options.clock ?? { at: Date.parse("2026-06-20T12:00:00Z") };
  const logs: string[] = [];
  const work = await openEventWork({
    conversation: options.wrap?.(conversation) ?? conversation, read: harness, context,
    now: () => clock.at, log: (line) => logs.push(line), maySchedule: options.maySchedule ?? (async () => true),
    start: async (_id, _cls, submit) => ({ started: true, value: await submit() }),
  });
  return { dir, faux, harness, conversation, clock, logs, work };
}

it("initializes an empty document and admits one JSON snapshot per event ID", async () => {
  const kit = await open();
  expect(await kit.work.read()).toEqual({});
  const input = { ...event("one"), data: { message: "Original." } };
  await kit.work.admit(input);
  input.data.message = "Changed.";
  await kit.work.admit(input);
  const admitted = await kit.work.read();
  expect(admitted).toEqual({
    "event:one": { kind: "admitted", attempt: 0, event: { ...event("one"), data: { message: "Original." } } },
  });
  expect(kit.faux.state.callCount).toBe(0);
  await kit.harness.close(context);
  const reopened = await open({ dir: kit.dir });
  expect(await reopened.work.read()).toEqual(admitted);
});

it("refuses invalid events before committing admission", async () => {
  const kit = await open();
  await expect(kit.work.admit({ event_id: "", event: "message_received" })).rejects.toThrow("event refused:");
  expect(await kit.work.read()).toEqual({});
});

it("holds admitted events and rechecks scheduling before every submission", async () => {
  let checks = 0;
  let allowed = false;
  const kit = await open({ maySchedule: async () => allowed && ++checks === 1 });
  kit.faux.setResponses([fauxAssistantMessage("Handled.")]);
  await kit.work.admit(event("first"));
  await kit.work.admit(event("second"));
  await kit.work.advance();
  expect(kit.faux.state.callCount).toBe(0);
  allowed = true;
  await kit.work.advance();
  await kit.conversation.waitForIdle(context);
  expect(checks).toBe(2);
  expect((await kit.work.read())["event:first"].kind).toBe("submitted");
  expect((await kit.work.read())["event:second"].kind).toBe("admitted");
  expect(kit.faux.state.callCount).toBe(1);
});

it("marks completed work done and never resubmits it, including after reopen", async () => {
  const kit = await open();
  kit.faux.setResponses([fauxAssistantMessage("Done.")]);
  await kit.work.admit(event("done"));
  await kit.work.advance();
  await kit.conversation.waitForIdle(context);
  await kit.work.advance();
  expect((await kit.work.read())["event:done"].kind).toBe("done");
  await kit.work.advance();
  expect(kit.faux.state.callCount).toBe(1);
  await kit.harness.close(context);
  const reopened = await open({ dir: kit.dir });
  await reopened.work.admit(event("done"));
  await reopened.work.advance();
  expect(reopened.faux.state.callCount).toBe(0);
});

it("leaves queued and placed submissions alone until their runs settle", async () => {
  const kit = await open();
  const entered = marker();
  const release = marker();
  kit.faux.setResponses([
    async () => { entered.resolve(); await release.promise; return fauxAssistantMessage("First handled."); },
    fauxAssistantMessage("Second handled."),
  ]);
  await kit.work.admit(event("first"));
  await kit.work.admit(event("second"));
  try {
    await kit.work.advance();
    await entered.promise;
    const before = await kit.work.read();
    const records = await kit.harness.inspect(context);
    expect(records.submissions.map((record) => record.status).sort()).toEqual(["placed", "queued"]);
    await kit.work.advance();
    expect(await kit.work.read()).toEqual(before);
    expect(kit.faux.state.callCount).toBe(1);
  } finally { release.resolve(); }
  await kit.conversation.waitForIdle(context);
  await kit.work.advance();
  expect(Object.values(await kit.work.read()).map((work) => work.kind)).toEqual(["done", "done"]);
  expect(kit.faux.state.callCount).toBe(2);
});

it("persists growing jittered backoff across reopening, caps retries and logs abandonment once", async () => {
  let kit = await open();
  const clock = kit.clock;
  kit.faux.setResponses([failure]);
  await kit.work.admit(event("failing"));
  await kit.work.advance();
  await kit.conversation.waitForIdle(context);
  for (let attempt = 0; attempt < EVENT_RETRY.retries; attempt++) {
    const failedAt = clock.at;
    await kit.work.advance();
    const retry = (await kit.work.read())["event:failing"];
    expect(retry.kind).toBe("admitted");
    if (retry.kind !== "admitted") throw new Error("expected a retry");
    const base = EVENT_RETRY.minTimeout * EVENT_RETRY.factor ** attempt;
    expect(retry.notBefore).toBeGreaterThanOrEqual(failedAt + Math.min(base, EVENT_RETRY.maxTimeout));
    expect(retry.notBefore).toBeLessThanOrEqual(failedAt + Math.min(2 * base, EVENT_RETRY.maxTimeout));
    expect(retry.attempt).toBe(attempt + 1);
    await kit.harness.close(context);
    kit = await open({ dir: kit.dir, clock });
    expect((await kit.work.read())["event:failing"]).toEqual(retry);
    kit.faux.setResponses([failure]);
    clock.at = retry.notBefore! - 1;
    await kit.work.advance();
    expect(kit.faux.state.callCount).toBe(0);
    clock.at++;
    await kit.work.advance();
    await kit.conversation.waitForIdle(context);
    expect(kit.faux.state.callCount).toBe(1);
  }
  await kit.work.advance();
  await kit.work.advance();
  expect((await kit.work.read())["event:failing"]).toMatchObject({ kind: "abandoned", attempt: EVENT_RETRY.retries });
  expect(kit.logs).toEqual([`event:failing abandoned after ${EVENT_RETRY.retries + 1} failed model runs`]);
  await kit.harness.close(context);
  kit = await open({ dir: kit.dir, clock });
  await kit.work.advance();
  expect(kit.faux.state.callCount).toBe(0);
  expect(kit.logs).toEqual([]);
  await kit.work.retry("failing");
  expect((await kit.work.read())["event:failing"]).toMatchObject({ kind: "admitted", attempt: EVENT_RETRY.retries + 1 });
  kit.faux.setResponses([failure]);
  await kit.work.advance();
  await kit.conversation.waitForIdle(context);
  await kit.work.advance();
  expect((await kit.work.read())["event:failing"].kind).toBe("abandoned");
  expect(kit.logs).toEqual([`event:failing abandoned after ${EVENT_RETRY.retries + 2} failed model runs`]);
});

it("refuses retry for missing, admitted, submitted and done events", async () => {
  const kit = await open();
  await expect(kit.work.retry("missing")).rejects.toThrow("event missing is not abandoned");
  await kit.work.admit(event("one"));
  await expect(kit.work.retry("one")).rejects.toThrow("not abandoned");
  kit.faux.setResponses([fauxAssistantMessage("Done.")]);
  await kit.work.advance();
  await expect(kit.work.retry("one")).rejects.toThrow("not abandoned");
  await kit.conversation.waitForIdle(context);
  await kit.work.advance();
  await expect(kit.work.retry("one")).rejects.toThrow("not abandoned");
});

it("dedupes the request after interruption between submit and saving its ID", async () => {
  const kit = await open({ wrap: (conversation) => ({
    id: conversation.id, commit: conversation.commit.bind(conversation),
    submit: async (...args) => {
      await conversation.submit(...args);
      throw new Error("interrupted after submit");
    },
  }) });
  kit.faux.setResponses([fauxAssistantMessage("Handled before interruption.")]);
  await kit.work.admit(event("crash"));
  await expect(kit.work.advance()).rejects.toThrow("interrupted after submit");
  await kit.conversation.waitForIdle(context);
  expect((await kit.work.read())["event:crash"].kind).toBe("admitted");
  const original = await kit.conversation.commit((tx) => tx.submissionByRequest(kit.conversation.id, "event:event:crash:0"), context);
  expect(original).toBeDefined();
  await kit.harness.close(context);
  const reopened = await open({ dir: kit.dir });
  await reopened.work.advance();
  await reopened.conversation.waitForIdle(context);
  await reopened.work.advance();
  expect((await reopened.work.read())["event:crash"]).toMatchObject({ kind: "done", submission: original!.id });
  expect(reopened.faux.state.callCount).toBe(0);
  expect(kit.faux.state.callCount).toBe(1);
  const records = await reopened.harness.inspect(context);
  expect(records.submissions).toEqual([]);
  const page = await reopened.conversation.entries({ order: "ascending" }, 100, undefined, context);
  expect(JSON.stringify(page.items).split("Marketplace event:")).toHaveLength(2);
});

// The note left on a conversation after `retry("stuck")`, when it held `needs` and `event:stuck` was abandoned.
async function retried(needs: Omit<Needs, "at">) {
  const kit = await open();
  const at = "2026-06-20T12:00:00.000Z";
  await kit.conversation.commit(async (tx) => {
    (await tx.doc(Events)).events["event:stuck"] = { kind: "abandoned", event: event("stuck"), attempt: EVENT_RETRY.retries, conversation: 7 as never, submission: 1 as never };
    (await tx.doc(Conversations)).open["7"] = { kind: "operator", title: "Chat", createdAt: at, activityAt: at, needs: { ...needs, at } };
  }, context);
  await kit.work.retry("stuck");
  expect((await kit.work.read())["event:stuck"].kind).toBe("admitted");
  return (await kit.harness.snapshot(Conversations, context))!.open["7"]!.needs;
}
const WRITE = "submit:11111111-1111-4111-8111-111111111111";
const WRITE_LINE = "A write in this conversation is uncertain and never retried.";
const STUCK_LINE = "Event stuck failed its model runs and was abandoned.";
const OTHER_LINE = "Event two failed its model runs and was abandoned.";

it("needs (AGENTS.md, A question or a refusal for the operator is a note): retry takes the event's line off a note that still holds an uncertain write", async () => {
  const at = "2026-06-20T12:00:00.000Z";
  const left = { kind: "uncertain", text: WRITE_LINE, at, keys: [WRITE] };
  // As an answer builds it, and as a later abandoned event replaces an uncertain note.
  expect(await retried({ kind: "uncertain", text: `${WRITE_LINE}\n${STUCK_LINE}`, keys: [WRITE, "event:stuck"] })).toEqual(left);
  expect(await retried({ kind: "abandoned", text: "Event message_received failed 6 model runs and was abandoned.", keys: [WRITE, "event:stuck"] })).toEqual(left);
});

it("needs (AGENTS.md, A question or a refusal for the operator is a note): retry of one of two abandoned events leaves only the other event's line", async () => {
  expect(await retried({ kind: "abandoned", text: `${STUCK_LINE}\n${OTHER_LINE}`, keys: ["event:stuck", "event:two"] })).toMatchObject({ kind: "abandoned", keys: ["event:two"], text: OTHER_LINE });
});

it("needs (AGENTS.md, A question or a refusal for the operator is a note): retry keeps a question and a refusal, and rewrites an older note from its keys", async () => {
  for (const kind of ["question", "refused"] as const) {
    expect(await retried({ kind, text: "Which?", keys: ["event:stuck", WRITE] })).toMatchObject({ kind, text: "Which?", keys: [WRITE] });
    const alone = await retried({ kind, text: "Which?", keys: ["event:stuck"] });
    expect(alone).toMatchObject({ kind, text: "Which?" });
    expect(alone?.keys).toBeUndefined();
  }
  // A note saved without facts has only its keys to be written from.
  expect(await retried({ kind: "uncertain", text: "submit_work: check the task.", keys: ["event:stuck", WRITE] })).toMatchObject({ kind: "uncertain", text: WRITE_LINE, keys: [WRITE] });
});

it("needs (AGENTS.md, A question or a refusal for the operator is a note): retry of an event leaves the line of a write held beside it", async () => {
  const kit = await open();
  const at = "2026-06-20T12:00:00.000Z";
  const submitLine = "task_submit: the command may have reached the server. Counted, never retried.";
  await kit.conversation.commit(async (tx) => {
    (await tx.doc(Events)).events["event:stuck"] = { kind: "abandoned", event: event("stuck"), attempt: EVENT_RETRY.retries, conversation: 7 as never, submission: 1 as never };
    (await tx.doc(Conversations)).open["7"] = { kind: "operator", title: "Chat", createdAt: at, activityAt: at };
    const ledger = { identity: null, actions: {} };
    await setNeeds(tx, ledger, 7 as never, { kind: "held", key: WRITE, fact: { tool: "task_submit" } }, at);
    await setNeeds(tx, ledger, 7 as never, { kind: "held", key: "event:stuck", fact: { event: { name: "message_received", runs: 6 } } }, at);
  }, context);
  const needs = async () => (await kit.harness.snapshot(Conversations, context))!.open["7"]!.needs;
  expect(await needs()).toMatchObject({ kind: "uncertain", keys: [WRITE, "event:stuck"], text: `${submitLine}\nEvent message_received failed 6 model runs and was abandoned.` });
  await kit.work.retry("stuck");
  expect(await needs()).toEqual({ kind: "uncertain", text: submitLine, at, keys: [WRITE], held: { [WRITE]: { tool: "task_submit" } } });
  expect((await kit.work.read())["event:stuck"]).toMatchObject({ kind: "admitted", attempt: EVENT_RETRY.retries + 1 });
});

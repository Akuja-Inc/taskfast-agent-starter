import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness, type ConversationId } from "@earendil-works/pi-durable";
import { afterEach, expect, it } from "vitest";
import { openEventWork, type EventWorkHost } from "./events.js";
import { openAgentStorage } from "./storage.js";

// AGENTS.md, "An event belongs to one conversation": the routing pass commits an event's target conversation
// on its record before it submits, so a retry after a crash submits to the same conversation. Real SQLite and Pi stores.
const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];
const harnesses: Harness[] = [];
afterEach(async () => {
  await Promise.all(harnesses.splice(0).map((harness) => harness.close(context).catch(() => {})));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const event = { event_id: "e1", event: "match_blocked", task_id: "5c8f0d2b-3a4e-4f60-9b1c-2d3e4f5a6b7c" };

async function open(options: { dir?: string; routes: ConversationId[]; crashBeforeSubmit?: boolean }) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "event-routing-"));
  if (!dirs.includes(dir)) dirs.push(dir);
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const harness = await Harness.open(await openAgentStorage(join(dir, "state.sqlite")), { models, registry: createRegistry(), settings: { toolExecution: "sequential" } }, context);
  harnesses.push(harness);
  const conversation = await harness.root(context, { agent: { model: { provider: "faux", modelId: "test" } } });
  const asked: ConversationId[] = [];
  const routed: string[] = [];
  const host: EventWorkHost = {
    conversation, read: harness, context, now: () => Date.parse("2026-06-20T12:00:00Z"), log: () => {}, maySchedule: async () => true,
    // The crash is the process dying after routing and before the submit.
    start: async (_id, _cls, submit) => { if (options.crashBeforeSubmit) throw new Error("crashed before submit"); return { started: true, value: await submit() }; },
    route: async (e) => { routed.push(e.event_id); return options.routes.shift()!; },
    target: async (id) => { asked.push(id); return { cls: "job", submit: (draft, ctx) => conversation.submit(draft, ctx), opening: async () => "" }; },
  };
  return { dir, conversation, work: await openEventWork(host), asked, routed };
}

it("AGENTS.md, an event belongs to one conversation: a retry after a crash before submit goes to the conversation the first attempt was routed to", async () => {
  const first = await open({ routes: [7 as ConversationId, 8 as ConversationId], crashBeforeSubmit: true });
  await first.work.admit(event);
  await expect(first.work.advance()).rejects.toThrow("crashed before submit");
  expect(first.routed).toEqual(["e1"]);
  expect((await first.work.read())["event:e1"]).toMatchObject({ kind: "admitted", conversation: 7 });
  await harnesses.pop()!.close(context);
  // Routing would now answer 8, as it does when a bid linked the task meanwhile; the record still says 7.
  const second = await open({ dir: first.dir, routes: [8 as ConversationId] });
  await second.work.advance().catch(() => {});
  expect(second.routed).toEqual([]);
  expect(second.asked).toEqual([7]);
});

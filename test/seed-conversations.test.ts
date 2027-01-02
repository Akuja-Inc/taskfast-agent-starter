import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startConsole, type ConsoleView } from "../src/console.js";
import type { ListPage } from "../src/core/conversations.js";
import { seedConversations, type Seeded } from "./seed-conversations.js";

// The slice 7 seed (plan section 8, "Seed") read back through the real console API: the counts the mockups show.
const token = "seed-conversations-token";
let seed: Seeded;
let base = "";
let close = async () => {};
const dir = mkdtempSync(join(tmpdir(), "seed-conversations-"));
beforeAll(async () => {
  seed = await seedConversations({ dir });
  close = () => seed.close();
  const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "northline", spec: seed.spec, agent: seed.agent, host: seed.host }] });
  base = `http://127.0.0.1:${server.port}/api/agents/northline`;
  close = async () => { await server.close(); await seed.close(); };
}, 120_000);
afterAll(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
const get = async <T,>(path: string): Promise<T> => {
  const response = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
  expect(response.status, path).toBe(200);
  return response.json() as Promise<T>;
};

it("plan 8 slice 7 seed: 3 Needs you, 243 Active with 3 running and 1 waiting at a cap of 3, 58 Done today and 2,914 Done earlier", async () => {
  const view = await get<ConsoleView>("");
  expect(view.conversations.counts).toEqual({ needs: 3, active: 243, doneToday: 58, running: 3, waiting: 1 });
  expect(view.conversations.slots.limit).toBe(3);
  expect(view.conversations.slots.running.map((row) => row.id).sort()).toEqual([seed.ids.chat, seed.ids.crm, seed.ids.donor].sort());
  expect(view.conversations.line.rows.map((row) => row.id)).toEqual([seed.ids.transcribe]);
  expect(view.conversations.needs.map((row) => row.needs!.kind).sort()).toEqual(["question", "refused", "uncertain"]);
  const page = await get<ListPage>("/conversations?section=active");
  expect(page.counts).toEqual({ needs: 3, active: 243, doneToday: 58, doneEarlier: 2914 });
  expect(page.byState).toEqual({ "bid placed": 167, assigned: 21, "in review": 14, settling: 6, disputed: 1, posted: 9, paid: 1, "bid accepted": 19, chats: 4 });
  // Search "CRM" with the Assigned chip: one row.
  expect((await get<ListPage>("/conversations?section=active&state=assigned&q=CRM")).rows.map((row) => row.id)).toEqual([seed.ids.crm]);
});

it("plan 8 slice 7 seed: the job conversation runs from its bid to payment, PAID, and the chat has its first reply", async () => {
  const job = await get<ConsoleView>(`?c=${seed.ids.grant}`);
  expect(job.selected).toMatchObject({ kind: "job", title: "Proofread 40-page grant report", jobState: "paid" });
  const kinds = job.timeline.map((turn) => turn.kind === "event" ? (turn.event as { event: string }).event : turn.kind);
  expect(kinds).toEqual(["other", "bid_accepted", "operator", "task_assigned", "payment_disbursed"]);
  expect(job.timeline.flatMap((turn) => turn.replies.flatMap((reply) => reply.calls.map((c) => `${c.name}:${c.outcome}`)))).toEqual(["task_submit:ok"]);
  const chat = await get<ConsoleView>(`?c=${seed.ids.chat}`);
  expect(chat.selected).toMatchObject({ kind: "operator", archivable: true, startedWith: { max: 4096 } });
  expect(JSON.stringify(chat.timeline)).toContain("31 copyediting bids");
  const asked = await get<ConsoleView>(`?c=${seed.ids.menu}`);
  expect(asked.selected!.needs).toMatchObject({ kind: "question", options: ["Names only", "Ask the poster"] });
});

it("plan 8 slice 7 seed: the backlog puts 4 in the waiting line, the operator chat first with a queued message", async () => {
  const pause = await seed.backlog();
  const view = await get<ConsoleView>(`?c=${pause}`);
  expect(view.conversations.counts).toMatchObject({ running: 3, waiting: 4 });
  expect(view.conversations.line.rows[0]!.id).toBe(pause);
  expect(view.queuedMessages).toHaveLength(1);
});

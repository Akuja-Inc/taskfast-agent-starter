import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID, type ConversationId, type Tx } from "@earendil-works/pi-durable";
import { isDeepStrictEqual } from "node:util";
import { startConsole, view as consoleView, type ConsoleView } from "../src/console.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "../src/core/agent.js";
import type { CliResult } from "../src/core/cli.js";
import { Conversations, Done, type ConversationRow, type DoneRow, type Index } from "../src/core/conversation-list.js";
import type { ListPage } from "../src/core/conversations.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { openAgentStorage } from "../src/core/storage.js";
import { stubAgent, stubConversations } from "./agent-stub.js";
import { browser, browserPath } from "./browser.js";
import { example } from "./example.js";

// The console API for many conversations (plan 7.12, slice 7 contract), against real SQLite and Pi stores and the
// faux provider, through the local console server.
const context = BACKGROUND_CONTEXT;
const token = "c".repeat(64);
const ROOT = ROOT_CONVERSATION_ID as number;
const dirs: string[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => {});
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

// One agent on a real store behind the console. `clock.at` is the agent's time; the storage proxy counts commits
// and the `taskfast.done` months read from disk. Every CLI call other than the opening identity reads is recorded.
async function kit(o: { dir?: string; clock?: { at: number }; respond?: (args: string[]) => CliResult | undefined } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "console-conversations-"));
  if (!o.dir) dirs.push(dir);
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const counts = { commits: 0, months: [] as string[] };
  const unexpected: string[][] = [];
  const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" };
  const agent = await openMarketplaceAgent({
    storePath: join(dir, "state.sqlite"), spec, models, recoverEveryMs: 60_000,
    runtime: { env: "staging", configPath: join(dir, "config.json") },
    ...(o.clock ? { now: () => new Date(o.clock!.at) } : {}),
    command: async (_runtime, args): Promise<CliResult> => {
      if (isDeepStrictEqual(args, ["me"])) return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
      if (isDeepStrictEqual(args, ["platform", "config"])) return { outcome: "ok", data: { config: { submission_fee: "3.00" } } };
      const scripted = o.respond?.(args);
      if (scripted) return scripted;
      unexpected.push(args);
      return { outcome: "failed", error: "unexpected command" };
    },
    openStorage: async (file) => new Proxy(await openAgentStorage(file), {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          if (key === "commit") counts.commits++;
          const address = args[0] as { kind?: string; key?: string } | undefined;
          if (key === "findDocument" && address?.kind === "taskfast.done") counts.months.push(address.key!);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }),
  });
  await agent.operator.setPaused(true);
  const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "me", spec, agent }] });
  const close = async () => { await server.close(); await agent.close(); };
  closers.push(close);
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const get = (path: string) => fetch(url(`/api/agents/me${path}`), { headers });
  const post = (path: string, body: unknown) => fetch(url(`/api/agents/me${path}`), { method: "POST", headers, body: JSON.stringify(body) });
  const view = async (path = ""): Promise<ConsoleView> => (await get(path)).json() as Promise<ConsoleView>;
  const page = async (query: string): Promise<ListPage> => (await get(`/conversations?${query}`)).json() as Promise<ListPage>;
  const revision = async () => (await view()).conversations.revision;
  return { dir, agent, faux, counts, unexpected, get, post, view, page, revision, close, url };
}

// Edits the stored list in one commit, as the kit's own writes do.
const edit = (agent: MarketplaceAgent, change: (index: Index, tx: Tx) => Promise<void> | void) =>
  agent.conversation.commit(async (tx) => { const index = await tx.doc(Conversations); await change(index, tx); index.revision++; }, context);
const chat = async (agent: MarketplaceAgent, requestId: string, text: string, title?: string) =>
  (await agent.conversations.create({ requestId, text, ...(title ? { title } : {}) })).id as number;
const sentChat = async (agent: MarketplaceAgent, requestId: string, text: string) => {
  const id = await chat(agent, requestId, text);
  await edit(agent, (index) => { delete index.open[String(id)]!.first; });
  return id;
};
// Real conversations listed with the given rows: the operator queue and a reopen read every conversation the list names.
async function seed(agent: MarketplaceAgent, rows: ConversationRow[]): Promise<number[]> {
  const ids: number[] = [];
  for (const [n, _row] of rows.entries()) ids.push(await chat(agent, `seed-${n}`, "Seeded."));
  await edit(agent, (index) => { ids.forEach((id, n) => { index.open[String(id)] = rows[n]!; }); });
  return ids;
}
const at = (minute: number) => new Date(Date.UTC(2026, 11, 11, 8, minute)).toISOString();
const job = (n: number, state: string, title = `Job ${n}`): ConversationRow =>
  ({ kind: "job", title, taskId: `task-${String(n).padStart(4, "0")}`, side: "work", jobState: state, jobStateAt: at(n % 60), createdAt: at(0), activityAt: new Date(Date.UTC(2026, 11, 11, 9, 0, n)).toISOString() });
const done = (id: number, doneAt: string, title = `Done ${id}`): DoneRow => ({ id, kind: "job", title, createdAt: doneAt, doneAt, taskId: `done-${id}` });

it("console conversations (contract: list pages and counts): Active pages 50 rows newest first with a cursor, and counts each section", async () => {
  const clock = { at: Date.parse("2026-10-01T00:00:00Z") };
  const k = await kit({ clock });
  clock.at = Date.parse("2026-12-11T12:00:00Z");
  const ids = await seed(k.agent, [
    ...Array.from({ length: 120 }, (_, n) => job(n, n % 2 ? "bid placed" : "working")),
    ...Array.from({ length: 3 }, (_, n): ConversationRow => ({ ...job(200 + n, "assigned"), needs: { kind: "refused", text: "over limit", at: at(n) } })),
  ]);
  await edit(k.agent, async (_index, tx) => {
    const today = await tx.doc(Done, "2026-12", "");
    for (let n = 0; n < 4; n++) today.items.push(done(7000 + n, "2026-12-11T06:00:00.000Z"));
    for (let n = 0; n < 30; n++) today.items.push(done(7100 + n, "2026-12-02T06:00:00.000Z"));
    const october = await tx.doc(Done, "2026-10", "");
    for (let n = 0; n < 40; n++) october.items.push(done(7200 + n, "2026-10-05T06:00:00.000Z"));
  });
  const first = await k.page("section=active");
  // The earlier conversation is Active too: 120 jobs and the root.
  expect(first.counts).toEqual({ needs: 3, active: 121, doneToday: 4, doneEarlier: 70 });
  expect(first.byState).toEqual({ "bid placed": 60, working: 60, chats: 1 });
  expect(first.rows).toHaveLength(50);
  expect(first.rows[0]).toMatchObject({ id: ids[119], kind: "job", state: "idle", taskId: "task-0119", jobState: "bid placed" });
  expect(first.next).toBe(`${first.rows[49].activityAt}|${first.rows[49].id}`);
  const second = await k.page(`section=active&cursor=${first.next}`);
  expect(second.rows[0].id).toBe(ids[69]);
  const third = await k.page(`section=active&cursor=${second.next}`);
  expect(third.rows).toHaveLength(21);
  expect(third.next).toBeUndefined();
  expect(new Set([...first.rows, ...second.rows, ...third.rows].map((row) => row.id)).size).toBe(121);

  // Done pages newest month first, newest row first, and its cursor is the sort key of the last row given.
  const doneFirst = await k.page("section=done");
  expect(doneFirst.rows).toHaveLength(50);
  expect(doneFirst.rows[0]).toMatchObject({ id: 7003, state: "done", done: { at: "2026-12-11T06:00:00.000Z" } });
  expect(doneFirst.next).toBe(`${doneFirst.rows[49].done!.at}|${doneFirst.rows[49].id}`);
  const doneSecond = await k.page(`section=done&cursor=${doneFirst.next}`);
  expect(doneSecond.rows).toHaveLength(24);
  expect(doneSecond.next).toBeUndefined();

  const response = await k.get("");
  const view = await response.json() as ConsoleView;
  expect(response.status, JSON.stringify(view)).toBe(200);
  expect(view.conversations.counts).toEqual({ needs: 3, active: 121, doneToday: 4, running: 0, waiting: 0 });
  expect(view.conversations.needs).toHaveLength(3);
  expect(k.unexpected).toEqual([]);
  // 123 real conversations, each its own commit and gate pass.
}, 60_000);

it("console conversations (contract: search): q matches title and task ID without case, never transcript text, in open rows and archive months", async () => {
  const k = await kit();
  const id = await chat(k.agent, "search-chat", "The word marigold is only in the transcript.", "Plain chat");
  const [guide] = await seed(k.agent, [job(1, "working", "Copy edit the guide")]);
  await edit(k.agent, async (_index, tx) => {
    (await tx.doc(Done, new Date().toISOString().slice(0, 7), "")).items.push(done(7001, new Date().toISOString(), "Old guide photos"));
  });
  k.faux.setResponses([fauxAssistantMessage("Noted marigold.")]);
  await k.agent.operator.setPaused(false);
  await k.agent.waitForIdle();
  expect(JSON.stringify(await k.agent.transcript(20, id as ConversationId))).toContain("marigold");

  expect((await k.page("section=active&q=PLAIN")).rows.map((row) => row.id)).toEqual([id]);
  expect((await k.page("section=active&q=TASK-0001")).rows.map((row) => row.id)).toEqual([guide]);
  expect((await k.page("section=active&q=guide")).rows.map((row) => row.id)).toEqual([guide]);
  expect((await k.page("section=done&q=guide")).rows.map((row) => row.id)).toEqual([7001]);
  expect((await k.page("section=done&q=done-7001")).rows.map((row) => row.id)).toEqual([7001]);
  // Transcript text is not searched.
  expect((await k.page("section=active&q=marigold")).rows).toEqual([]);
  expect((await k.page("section=done&q=marigold")).rows).toEqual([]);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: section and state filters): needs, active and done sections, a job state or chats, and bad queries refused", async () => {
  const k = await kit();
  const id = await chat(k.agent, "filter-chat", "Hello.");
  const [bid, working, asked] = await seed(k.agent, [
    job(1, "bid placed"), job(2, "working"),
    { ...job(3, "working"), needs: { kind: "question", text: "Which size?", options: ["Small", "Large"], at: at(3) } },
  ]);
  expect((await k.page("section=active&state=working")).rows.map((row) => row.id)).toEqual([working]);
  expect((await k.page("section=active&state=bid%20placed")).rows.map((row) => row.id)).toEqual([bid]);
  expect((await k.page("section=active&state=chats")).rows.map((row) => row.id).sort()).toEqual([ROOT, id].sort());
  const needs = await k.page("section=needs");
  expect(needs.rows).toEqual([expect.objectContaining({ id: asked, state: "needs-you", needs: { kind: "question", text: "Which size?", options: ["Small", "Large"], at: at(3) } })]);
  expect((await k.page("section=needs&state=chats")).rows).toEqual([]);
  expect((await k.page("section=active")).byState).toEqual({ "bid placed": 1, working: 1, chats: 2 });

  for (const bad of ["", "section=later", "section=active&state=" + "s".repeat(41), "section=active&q=" + "q".repeat(201), "section=active&cursor=x", "section=active&cursor=50", "section=done&cursor=50", "section=done&cursor=2026-10:16"]) {
    const response = await k.get(`/conversations?${bad}`);
    expect(response.status, bad).toBe(400);
  }
  expect((await k.get(`/conversations?section=active&state=${"s".repeat(40)}&q=${"q".repeat(200)}`)).status).toBe(200);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: New conversation): one request ID twice makes one chat, another ID another, and a bad body is refused", async () => {
  const k = await kit();
  const chats = async () => (await k.page("section=active&state=chats")).rows.length;
  expect(await chats()).toBe(1);
  const one = await k.post("/conversations", { requestId: "new-1", text: "Look at today's bids.", title: "Bids" });
  expect(one.status).toBe(201);
  const { id } = await one.json() as { id: number };
  const again = await k.post("/conversations", { requestId: "new-1", text: "Look at today's bids." });
  expect(again.status).toBe(201);
  expect(await again.json()).toEqual({ id });
  expect(await chats()).toBe(2);
  expect((await k.view(`?c=${id}`)).selected).toMatchObject({ id, kind: "operator", title: "Bids" });
  expect((await k.post("/conversations", { requestId: "new-2", text: "Another." })).status).toBe(201);
  expect(await chats()).toBe(3);
  for (const bad of [{ text: "x" }, { requestId: "new-3" }, { requestId: "bad id", text: "x" }, { requestId: "new-3", text: "  " }, { requestId: "new-3", text: "x", title: 5 }, { requestId: "new-3", text: "x".repeat(4001) }]) {
    expect((await k.post("/conversations", bad)).status, JSON.stringify(bad).slice(0, 60)).toBe(400);
  }
  expect(await chats()).toBe(3);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: archive carries revision): a stale revision is refused with 409 and changes nothing; the current one archives", async () => {
  const k = await kit();
  const id = await sentChat(k.agent, "archive-chat", "Archive me later.");
  const shown = await k.revision();
  await edit(k.agent, () => {});
  const stale = await k.post(`/conversations/${id}`, { action: "archive", revision: shown });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: "conversations changed; refresh" });
  expect((await k.view(`?c=${id}`)).selected!.state).not.toBe("done");
  expect((await k.post(`/conversations/${id}`, { action: "archive" })).status).toBe(400);
  expect((await k.post(`/conversations/${id}`, { action: "archive", revision: "1" })).status).toBe(400);
  expect((await k.post(`/conversations/${id}`, { action: "archive", revision: await k.revision() })).status).toBe(204);
  // A Done conversation opens read-only.
  expect((await k.view(`?c=${id}`)).selected).toMatchObject({ id, state: "done", done: { at: expect.any(String) } });
  const root = await k.post(`/conversations/${ROOT}`, { action: "archive", revision: await k.revision() });
  expect(root.status).toBe(409);
  expect(await root.json()).toEqual({ error: "this conversation cannot be archived" });
  expect((await k.post(`/conversations/${id}`, { action: "forget", revision: await k.revision() })).status).toBe(400);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: archive carries revision): the view marks only an open operator chat other than the root archivable", async () => {
  const k = await kit();
  const id = await sentChat(k.agent, "archivable-chat", "Archive me later.");
  const [work] = await seed(k.agent, [job(1, "assigned")]);
  expect((await k.view(`?c=${id}`)).selected).toMatchObject({ id, archivable: true });
  // Broken preconditions: the root, a job, and the same chat once it is done.
  expect((await k.view()).selected).toMatchObject({ id: ROOT, kind: "operator", archivable: false });
  expect((await k.view(`?c=${work}`)).selected).toMatchObject({ id: work, archivable: false });
  expect((await k.post(`/conversations/${id}`, { action: "archive", revision: await k.revision() })).status).toBe(204);
  expect((await k.view(`?c=${id}`)).selected).toMatchObject({ id, state: "done", archivable: false });
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: answer carries revision): a stale revision buffers no message and keeps the question; the current one answers", async () => {
  const k = await kit();
  const id = await chat(k.agent, "answer-chat", "Ask me.");
  await edit(k.agent, (index) => { index.open[String(id)]!.needs = { kind: "question", text: "Which size?", options: ["Small"], at: at(1) }; });
  const shown = await k.revision();
  await edit(k.agent, () => {});
  const stale = await k.post(`/conversations/${id}`, { action: "answer", requestId: "ans-1", text: "Small.", revision: shown });
  expect(stale.status).toBe(409);
  expect(await k.agent.operator.queued()).toEqual([]);
  expect((await k.view(`?c=${id}`)).selected!.needs?.kind).toBe("question");
  expect((await k.post(`/conversations/${id}`, { action: "answer", text: "Small.", revision: await k.revision() })).status).toBe(400);
  expect((await k.post(`/conversations/${id}`, { action: "answer", requestId: "ans-1", text: "Small.", revision: await k.revision() })).status).toBe(204);
  expect((await k.view(`?c=${id}`)).selected!.needs).toBeUndefined();
  expect(await k.agent.operator.queued()).toEqual([expect.objectContaining({ requestId: "answer:ans-1", conversation: id, text: "Small." })]);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: checked carries revision): a stale revision keeps the refusal; the current one clears it; a question needs an answer", async () => {
  const k = await kit();
  const id = await chat(k.agent, "checked-chat", "Try a write.");
  await edit(k.agent, (index) => { index.open[String(id)]!.needs = { kind: "refused", text: "Over the daily limit.", at: at(1) }; });
  const shown = await k.revision();
  await edit(k.agent, () => {});
  expect((await k.post(`/conversations/${id}`, { action: "checked", revision: shown })).status).toBe(409);
  expect((await k.view(`?c=${id}`)).selected!.needs?.kind).toBe("refused");
  expect((await k.post(`/conversations/${id}`, { action: "checked", revision: await k.revision() })).status).toBe(204);
  expect((await k.view(`?c=${id}`)).selected!.state).not.toBe("needs-you");
  expect((await k.view(`?c=${id}`)).selected!.needs).toBeUndefined();
  await edit(k.agent, (index) => { index.open[String(id)]!.needs = { kind: "question", text: "Which size?", at: at(2) }; });
  const question = await k.post(`/conversations/${id}`, { action: "checked", revision: await k.revision() });
  expect(question.status).toBe(409);
  expect((await k.view(`?c=${id}`)).selected!.needs?.kind).toBe("question");
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract rules 2 and 4): an ID the list does not name answers 404 on the view, the stream and every write; a non-number c answers 400", async () => {
  const k = await kit();
  const id = await chat(k.agent, "known-chat", "Known.");
  const foreign = 424_242;
  for (const path of [`?c=${foreign}`, `/stream?c=${foreign}`]) {
    const response = await k.get(path);
    expect(response.status, path).toBe(404);
    expect(await response.json()).toEqual({ error: `no conversation ${foreign}` });
  }
  const revision = await k.revision();
  for (const body of [{ action: "archive", revision }, { action: "answer", requestId: "a-1", text: "Hi.", revision }, { action: "checked", revision }]) {
    expect((await k.post(`/conversations/${foreign}`, body)).status, body.action).toBe(404);
    // The same write to a listed conversation passes the lookup.
    expect((await k.post(`/conversations/${id}`, { ...body, revision: 0 })).status, body.action).toBe(409);
  }
  for (const c of ["abc", "-1", "1.5", "", "1e3"]) expect((await k.get(`?c=${c}`)).status, c).toBe(400);
  expect((await k.post("/conversations/abc", { action: "archive", revision })).status).toBe(400);
  expect((await k.get(`?c=${id}`)).status).toBe(200);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract rule 1): no c selects the root; c selects that conversation in the view and the stream", async () => {
  const k = await kit();
  const id = await chat(k.agent, "select-chat", "Pick me.", "Picked");
  expect((await k.view()).selected).toMatchObject({ id: ROOT, kind: "operator", title: "Earlier conversation", state: "idle" });
  expect((await k.view(`?c=${ROOT}`)).selected!.id).toBe(ROOT);
  expect((await k.view(`?c=${id}`)).selected).toMatchObject({ id, title: "Picked" });
  const response = await k.get(`/stream?c=${id}`);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  while (!buffer.includes("\n\n")) buffer += (await reader.read()).value ?? "";
  await reader.cancel();
  const first = JSON.parse(buffer.slice(buffer.indexOf("data: ") + 6, buffer.indexOf("\n\n"))) as ConsoleView;
  expect(first.selected).toMatchObject({ id, title: "Picked" });
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: default): the newest Needs-you row, else the newest Active row", async () => {
  const k = await kit();
  const older = await chat(k.agent, "default-1", "First.");
  const newer = await chat(k.agent, "default-2", "Second.");
  await edit(k.agent, (index) => {
    index.open[String(older)]!.needs = { kind: "refused", text: "No.", at: at(1) };
    index.open[String(newer)]!.needs = { kind: "uncertain", text: "Maybe.", at: at(2) };
  });
  expect((await k.view()).conversations.default).toBe(newer);
  expect((await k.view()).conversations.needs.map((row) => row.id)).toEqual([newer, older]);
  // Clear the needs: the newest Active row is the default.
  await edit(k.agent, (index) => {
    delete index.open[String(older)]!.needs;
    delete index.open[String(newer)]!.needs;
    index.open[String(older)]!.activityAt = "2099-01-01T00:00:00.000Z";
  });
  expect((await k.view()).conversations.default).toBe(older);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: bounded view): a view read touches at most the two archive months of the last 24 hours", async () => {
  const clock = { at: Date.parse("2026-01-15T00:00:00Z") };
  const first = await kit({ clock });
  const id = await chat(first.agent, "bounded-chat", "Hello.");
  await first.agent.conversation.commit(async (tx) => {
    for (const month of ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05", "2026-06"]) (await tx.doc(Done, month, "")).items.push(done(9000 + Number(month.slice(5)), `${month}-01T00:00:00.000Z`));
  }, context);
  await first.close();
  // Early on the first of June the last 24 hours reach into May.
  clock.at = Date.parse("2026-06-01T10:00:00Z");
  const k = await kit({ dir: first.dir, clock });
  k.counts.months.length = 0;
  for (const path of ["", `?c=${id}`, `?c=${ROOT}`]) {
    const view = await k.view(path);
    expect(view.conversations.counts.doneToday).toBe(1);
  }
  expect(new Set(k.counts.months)).toEqual(new Set(["2026-06", "2026-05"]));
  // A list page counts Done earlier, and is the call that reads every month.
  k.counts.months.length = 0;
  expect((await k.page("section=needs")).counts).toMatchObject({ doneToday: 1, doneEarlier: 5 });
  // The view already read June and May; the page reads the rest, and nothing before the list began.
  expect(new Set(k.counts.months)).toEqual(new Set(["2026-01", "2026-02", "2026-03", "2026-04"]));
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: list cursors are keys): a row added between two pages repeats no row and skips none", async () => {
  const clock = { at: Date.parse("2026-10-01T00:00:00Z") };
  const k = await kit({ clock });
  clock.at = Date.parse("2026-12-11T12:00:00Z");
  const ids = await seed(k.agent, Array.from({ length: 60 }, (_, n) => job(n, "working")));
  await edit(k.agent, async (_index, tx) => {
    for (let n = 0; n < 40; n++) (await tx.doc(Done, "2026-12", "")).items.push(done(7000 + n, `2026-12-0${1 + (n % 9)}T06:00:00.000Z`));
    for (let n = 0; n < 20; n++) (await tx.doc(Done, "2026-11", "")).items.push(done(7100 + n, `2026-11-0${1 + (n % 9)}T06:00:00.000Z`));
  });
  const first = await k.page("section=active");
  const doneFirst = await k.page("section=done");
  expect([first.rows.length, doneFirst.rows.length]).toEqual([50, 50]);
  // Between pages: a new chat lands at the top of Active, and a Done row lands among the rows already given.
  await chat(k.agent, "late-chat", "Late.");
  await edit(k.agent, async (_index, tx) => { (await tx.doc(Done, "2026-12", "")).items.push(done(7999, "2026-12-09T07:00:00.000Z")); });
  const second = await k.page(`section=active&cursor=${encodeURIComponent(first.next!)}`);
  // 60 jobs and the root were listed when page one was read: every one appears once across the two pages.
  expect([...first.rows, ...second.rows].map((row) => row.id).sort((a, b) => a - b)).toEqual([ROOT, ...ids].sort((a, b) => a - b));
  const doneSecond = await k.page(`section=done&cursor=${encodeURIComponent(doneFirst.next!)}`);
  expect(doneSecond.rows.map((row) => row.id).filter((id) => doneFirst.rows.some((row) => row.id === id))).toEqual([]);
  expect(doneSecond.rows).toHaveLength(10);
  expect(doneSecond.rows.map((row) => row.id)).not.toContain(7999);
  expect(k.unexpected).toEqual([]);
}, 60_000);

it("console conversations (contract rule 2: c is a canonical whole number): c with a leading zero answers 400, like the page's own link rule", async () => {
  const k = await kit();
  expect((await k.get(`?c=${ROOT}`)).status).toBe(200);
  for (const c of ["007", "0007", "00", "01"]) {
    expect((await k.get(`?c=${c}`)).status, c).toBe(400);
    expect((await k.get(`/stream?c=${c}`)).status, `stream ${c}`).toBe(400);
  }
  expect((await k.post("/conversations/007", { action: "archive", revision: await k.revision() })).status).toBe(400);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (one list read per view): a pushed view reads the conversation list once, for the counts and the selected row together", async () => {
  const calls = { overview: 0, find: 0 };
  const base = stubConversations();
  const agent = stubAgent({ conversations: { ...base, find: async (...args) => { calls.find++; return base.find(...args); }, overview: async (o) => { calls.overview++; return base.overview(o); } } });
  const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" };
  const shown = await consoleView("staging", { id: "me", spec, agent });
  expect(calls).toEqual({ overview: 1, find: 0 });
  expect(shown.selected).toMatchObject({ id: ROOT, title: "Earlier conversation" });
});

it("console conversations (contract rule 1, no GET writes): a view, a stream and a list page with c commit nothing; a write does", async () => {
  const k = await kit();
  const id = await chat(k.agent, "nowrite-chat", "Hello.");
  const before = k.counts.commits;
  await k.view(`?c=${id}`);
  await k.view();
  await k.page("section=active&q=hello");
  await k.page("section=done");
  const response = await k.get(`/stream?c=${id}`);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  await reader.read();
  await reader.cancel();
  expect(k.counts.commits).toBe(before);
  // The counter sees writes: a checked change commits.
  await edit(k.agent, (index) => { index.open[String(id)]!.needs = { kind: "refused", text: "No.", at: at(1) }; });
  expect((await k.post(`/conversations/${id}`, { action: "checked", revision: await k.revision() })).status).toBe(204);
  expect(k.counts.commits).toBeGreaterThan(before);
  expect(k.unexpected).toEqual([]);
});

it("console conversations (contract: selected timeline and queue): the timeline and queued messages are the selected conversation's", async () => {
  const k = await kit();
  const id = await chat(k.agent, "timeline-chat", "Chat words.");
  k.faux.setResponses([fauxAssistantMessage("Reply in the chat.")]);
  await k.agent.operator.setPaused(false);
  await k.agent.waitForIdle();
  await k.agent.operator.setPaused(true);
  await k.agent.operator.message({ requestId: "to-root", text: "Root words." });
  await k.agent.operator.message({ requestId: "to-chat", text: "More chat words.", conversation: id as ConversationId });

  const inChat = await k.view(`?c=${id}`);
  expect(JSON.stringify(inChat.timeline)).toContain("Reply in the chat.");
  expect(inChat.queuedMessages.map((message) => message.requestId)).toEqual(["to-chat"]);
  const inRoot = await k.view();
  expect(JSON.stringify(inRoot.timeline)).not.toContain("Reply in the chat.");
  expect(inRoot.queuedMessages.map((message) => message.requestId)).toEqual(["to-root"]);
  // The chat opened with the open-work summary; the root has none.
  expect(inChat.selected!.startedWith).toEqual({ bytes: expect.any(Number), max: 4096 });
  expect(inChat.selected!.startedWith!.bytes).toBeGreaterThan(0);
  expect(inRoot.selected!.startedWith).toBeUndefined();
  expect(k.unexpected).toEqual([]);
});

it("console (AGENTS.md, A question or a refusal for the operator is a note): answering over HTTP shows the held refund's hash and sends no extra field", async () => {
  const task = "11111111-1111-4111-8111-111111111111";
  const hash = `0x${"cd".repeat(32)}`;
  const refunds: string[][] = [];
  const k = await kit({ respond: (args) => {
    if (JSON.stringify(args) !== JSON.stringify(["escrow", "refund", "--", task])) return undefined;
    refunds.push(args);
    return { outcome: "uncertain", error: "server: receipt not seen", sentTx: hash, sentStep: "execute" };
  } });
  await k.agent.operator.setPaused(false);
  k.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask_operator", { question: "Which?" }), fauxToolCall("escrow_refund", { task_id: task, attempt: 1 })], { stopReason: "toolUse" }), fauxAssistantMessage("Asked.")]);
  const id = await chat(k.agent, "refund-chat", "Get the deposit back.");
  await k.agent.waitForIdle();
  await k.agent.operator.setPaused(true);
  expect((await k.view(`?c=${id}`)).selected!.needs).toMatchObject({ kind: "question", text: "Which?" });
  expect((await k.post(`/conversations/${id}`, { action: "answer", requestId: "ans-1", text: "Carry on.", revision: await k.revision() })).status).toBe(204);
  const shown = await k.view(`?c=${id}`);
  for (const needs of [shown.selected!.needs!, shown.conversations.needs.find((row) => row.id === id)!.needs!]) {
    expect(Object.keys(needs).sort()).toEqual(["at", "kind", "text"]);
    expect(needs.kind).toBe("uncertain");
    for (const part of [hash, `call escrow_refund with task_id ${task} and attempt 2`]) expect(needs.text).toContain(part);
  }
  expect(JSON.stringify(shown)).not.toMatch(/"(held|keys)":/);
  expect(refunds).toHaveLength(1);
  expect(k.unexpected).toEqual([]);
}, 30_000);

it("console refusals (AGENTS.md, Every console refusal has a name): an unlisted or transcript-less conversation is named no_conversation at 404, 400 and 500", async () => {
  const k = await kit();
  // Read before the broken row is planted: with it listed, the root's view fails too.
  const revision = await k.revision();
  await edit(k.agent, (index) => { index.open["100000"] = job(1, "working"); });
  const seen = async (response: Response) => [response.status, response.headers.get("x-console-refusal"), await response.json()];
  const missing = (status: number, id: number) => [status, "no_conversation", { error: `no conversation ${id}` }];
  expect(await seen(await k.get("?c=424242"))).toEqual(missing(404, 424242));
  expect(await seen(await k.post("/conversations/424242", { action: "checked", revision }))).toEqual(missing(404, 424242));
  expect(await seen(await k.post("/messages", { requestId: "m-1", text: "Hello", conversation: 424242 }))).toEqual(missing(400, 424242));
  expect(await seen(await k.get("?c=100000"))).toEqual(missing(500, 100000));
  expect(k.unexpected).toEqual([]);
});

it("console conversations (gh#376): an archive of a chat whose first message is not sent answers 409 with a reason, and the chat stays", async () => {
  const k = await kit();
  const id = await chat(k.agent, "unsent-chat", "Not sent yet.");
  const revision = await k.revision();
  const refused = await k.post(`/conversations/${id}`, { action: "archive", revision });
  expect(refused.status).toBe(409);
  expect([refused.headers.get("x-console-refusal"), await refused.json()]).toEqual(["not_archivable", { error: "The first message of this chat is not sent yet. Archive the chat after the agent gets the message." }]);
  expect(await k.revision()).toBe(revision);
  expect((await k.view(`?c=${id}`)).selected).toMatchObject({ id, archivable: true });
  expect((await k.page("section=done")).rows).toEqual([]);
  expect(k.unexpected).toEqual([]);
});

const UNSENT = "The first message of this chat is not sent yet. Archive the chat after the agent gets the message.";

it("console refusals (AGENTS.md, Every console refusal has a name): an archive of a chat with an unsent first message is named not_archivable", async () => {
  const k = await kit();
  const id = await chat(k.agent, "named-unsent", "Not sent yet.");
  const refused = await k.post(`/conversations/${id}`, { action: "archive", revision: await k.revision() });
  expect([refused.status, refused.headers.get("x-console-refusal"), await refused.json()]).toEqual([409, "not_archivable", { error: UNSENT }]);
  expect(k.unexpected).toEqual([]);
});

const shown = `[...document.querySelectorAll("p, div")].filter((node) => node.childElementCount === 0 && node.textContent === ${JSON.stringify(UNSENT)}).filter((node) => { const box = node.getBoundingClientRect(); const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); return box.height > 0 && box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth && node.contains(hit); }).map((node) => node.className)`;

describe.skipIf(!browserPath)("console conversations in Chromium", () => {
  it("console conversations (gh#376): the reason for a refused archive is on screen after the tap, on a phone and on a desktop", async () => {
    const k = await kit();
    for (const [width, height, mobile, edge, box] of [
      [390, 844, true, "center", "error refused"],
      [390, 844, true, "end", "error refused"],
      [390, 844, true, "start", "error refused"],
      [1440, 900, false, "center", "error action-error"],
    ] as const) {
      const id = await chat(k.agent, `tap-${width}-${edge}`, "Plan the weekend launch");
      const page = await browser(k.url(`/agents/me?c=${id}#token=${token}`), closers);
      await page.protocol("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
      await page.until("document.querySelector('[data-focus=archive]')");
      const at = await page.evaluate(`(() => { const button = document.querySelector("[data-focus=archive]"); button.scrollIntoView({ block: "${edge}", behavior: "instant" }); const box = button.getBoundingClientRect(); const x = box.left + box.width / 2, y = box.top + box.height / 2; return { x, y, onTop: document.elementFromPoint(x, y) === button }; })()`) as { x: number; y: number; onTop: boolean };
      if (!at.onTop) await page.evaluate(`scrollBy(0, ${edge === "end" ? 200 : -200})`);
      const tap = await page.evaluate(`(() => { const box = document.querySelector("[data-focus=archive]").getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; })()`) as { x: number; y: number };
      for (const type of ["mousePressed", "mouseReleased"]) await page.protocol("Input.dispatchMouseEvent", { type, ...tap, button: "left", clickCount: 1 });
      await page.until(`document.body.textContent.includes(${JSON.stringify(UNSENT)})`);
      await expect.poll(() => page.evaluate(shown), { message: `${width}x${height} button at ${edge}`, timeout: 5_000 }).toEqual([box]);
      expect((await k.view(`?c=${id}`)).selected).toMatchObject({ id, archivable: true });
    }
    expect(k.unexpected).toEqual([]);
  }, 120_000);
});

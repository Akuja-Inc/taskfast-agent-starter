import { describe, expect, it } from "vitest";
import type { RefusalName } from "../src/console-protocol.js";
import { consoleSession } from "../src/console-session.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { openAgentKit } from "./agent-kit.js";
import { realConsole, token } from "./console-real-host.js";
import { example } from "./example.js";

class Refused extends Error { constructor(readonly status: number, message = "refused", readonly refusal?: RefusalName) { super(message); } }
const make = (request: (method: string, path: string, body?: unknown) => Promise<unknown> = async () => null) => {
  let n = 0;
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const session = consoleSession({ request: async (method, path, body) => { calls.push({ method, path, body }); return request(method, path, body); }, id: () => `id-${++n}` });
  return { session, calls };
};
const rows = (...ids: string[]) => ids.map((requestId) => ({ requestId }));
const deferred = () => { let resolve!: () => void, reject!: (error: unknown) => void; const promise = new Promise<unknown>((a, b) => { resolve = () => a(null); reject = b; }); return { promise, resolve, reject }; };

it("keeps a message's ID and mode on retry while the trimmed text is unchanged, even after typing and undoing", async () => {
  let fail = true;
  const { session, calls } = make(async () => { if (fail) throw new Error("link lost"); return null; });
  expect(await session.send("shop", " Same message ", "steer")).toMatchObject({ status: "failed", reason: "link lost", attempt: { requestId: "id-1", mode: "steer" } });
  fail = false;
  expect((await session.send("shop", "Same message", "followUp")).attempt).toEqual({ requestId: "id-1", text: "Same message", mode: "steer" });
  expect(calls.map((call) => call.body)).toEqual([{ requestId: "id-1", text: "Same message", steer: true }, { requestId: "id-1", text: "Same message", steer: true }]);
  expect(calls[0].path).toBe("/api/agents/shop/messages");
});

it("mints a new ID for changed text, never sends steer:false, and forgets a message once the host admits it", async () => {
  const { session, calls } = make();
  await session.send("shop", "Next run", "followUp");
  await session.send("shop", "Next run", "followUp");
  expect(calls.map((call) => call.body)).toEqual([{ requestId: "id-1", text: "Next run" }, { requestId: "id-2", text: "Next run" }]);
  expect(session.state().composer).toEqual({});
});

it("sends nothing for empty text and ignores a send while one is in flight, for that agent only", async () => {
  const gate = deferred();
  const { session, calls } = make(() => gate.promise);
  expect(await session.send("shop", "  ", "followUp")).toEqual({ status: "skipped" });
  const first = session.send("shop", "hello", "followUp");
  expect(await session.send("shop", "hello", "steer")).toEqual({ status: "skipped" });
  expect(session.state().composer.shop.pending).toBe(true);
  const other = session.send("bakery", "hello", "followUp");
  gate.resolve();
  expect((await first).status).toBe("sent");
  expect((await other).status).toBe("sent");
  expect(calls).toHaveLength(2);
});

it("blocks a steer while a steer or withdrawal runs or has finished, and a withdrawal while its own or a steer runs", async () => {
  const gate = deferred();
  const { session, calls } = make(() => gate.promise);
  const steering = session.steer("shop", "a");
  expect(await session.withdraw("shop", "a")).toEqual({ status: "skipped" });
  expect(await session.steer("shop", "a")).toEqual({ status: "skipped" });
  gate.resolve();
  expect((await steering).status).toBe("done");
  expect(await session.steer("shop", "a")).toEqual({ status: "skipped" });
  expect((await session.withdraw("shop", "a")).status).toBe("done");
  expect(await session.withdraw("shop", "a")).toEqual({ status: "skipped" });
  expect(await session.steer("shop", "a")).toEqual({ status: "skipped" });
  expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/agents/shop/steer/a", "DELETE /api/agents/shop/messages/a"]);
});

it("treats a 404 or 409 as the agent already having the message, and any other failure as retryable", async () => {
  for (const [status, said, name] of [[404, "Queued message not found.", "message_not_found"], [409, "The agent already has this message.", "message_placed"]] as const) {
    const { session } = make(async () => { throw new Refused(status, said, name); });
    expect((await session.steer("shop", "a")).status).toBe("late");
    expect((await session.withdraw("shop", "b")).status).toBe("late");
    expect(session.state().queue.shop).toMatchObject({ a: { done: true, error: "" }, b: { done: true, error: "" } });
  }
  let fail = true;
  const { session } = make(async () => { if (fail) throw new Refused(500, "boom"); return null; });
  expect(await session.withdraw("shop", "a")).toEqual({ status: "failed", reason: "boom" });
  expect(session.state().queue.shop.a).toMatchObject({ pending: false, done: false, error: "Could not withdraw this message. Try again. boom" });
  fail = false;
  expect((await session.withdraw("shop", "a")).status).toBe("done");
});

it("encodes ids into the path", async () => {
  const { session, calls } = make();
  await session.withdraw("a b", "chosen / id");
  expect(calls[0].path).toBe("/api/agents/a%20b/messages/chosen%20%2F%20id");
});

it("tracks no more rows than the queue shows plus requests in flight, however many it withdraws", async () => {
  const { session } = make();
  for (let round = 0; round < 500; round++) {
    const id = `m${round}`;
    await session.withdraw("shop", id);
    expect(session.observe("shop", rows(id, "other"))).toEqual([]);
    expect(Object.keys(session.state().queue.shop ?? {}).length).toBeLessThanOrEqual(1);
    expect(session.observe("shop", rows("other"))).toEqual([id]);
  }
  expect(session.state().queue).toEqual({});
  const gate = deferred();
  const slow = make(() => gate.promise);
  const running = slow.session.steer("shop", "x");
  slow.session.observe("shop", rows());
  expect(Object.keys(slow.session.state().queue.shop)).toEqual(["x"]);
  gate.resolve();
  await running;
  slow.session.observe("shop", rows());
  expect(slow.session.state().queue).toEqual({});
});

it("names a withdrawn row that left the view, and says nothing for a steer or a row still shown", async () => {
  const { session } = make();
  await session.withdraw("shop", "w");
  await session.steer("shop", "s");
  expect(session.observe("shop", rows("w", "s"))).toEqual([]);
  expect(session.observe("shop", rows("w"))).toEqual([]);
  expect(session.observe("shop", rows())).toEqual(["w"]);
  expect(session.observe("elsewhere", rows())).toEqual([]);
});

it("picks the nearest visible neighbour after a withdrawal, then the ones before it, then nothing", () => {
  const { session } = make();
  const before = rows("first", "middle", "last");
  expect(session.neighbour(before, rows("first", "last"), "middle")).toBe("last");
  expect(session.neighbour(before, rows("first"), "middle")).toBe("first");
  expect(session.neighbour(before, rows("first"), "last")).toBe("first");
  expect(session.neighbour(before, [], "middle")).toBeUndefined();
});

it("keeps a row retryable when the host refuses because the agent is not ready, or the route is unknown", async () => {
  for (const [status, said, name] of [[409, "agent is not ready", "not_ready"], [409, "agent lifecycle changed; refresh before trying again", "lifecycle_changed"], [404, "not found", "not_found"]] as const) {
    let refuse = true;
    const { session, calls } = make(async () => { if (refuse) throw new Refused(status, said, name); return null; });
    expect(await session.withdraw("shop", "a")).toEqual({ status: "failed", reason: said });
    expect(session.state().queue.shop.a).toMatchObject({ pending: false, done: false });
    refuse = false;
    expect((await session.withdraw("shop", "a")).status).toBe("done");
    expect(calls).toHaveLength(2);
  }
});

it("reports a withdrawal whose row left the view while the request is still running, and keeps blocking repeats", async () => {
  const gate = deferred();
  const { session, calls } = make(() => gate.promise);
  const running = session.withdraw("shop", "a");
  expect(session.observe("shop", rows("b"))).toEqual(["a"]);
  expect(await session.withdraw("shop", "a")).toEqual({ status: "skipped" });
  expect(session.state().queue.shop.a.pending).toBe(true);
  gate.resolve();
  expect((await running).status).toBe("done");
  expect(calls).toHaveLength(1);
  expect(session.observe("shop", rows("b"))).toEqual(["a"]);
  expect(session.state().queue).toEqual({});
});

it("announces a started queue request, and nothing for a request it ignores", async () => {
  const scopes: string[] = [];
  const gate = deferred();
  const session = consoleSession({ request: () => gate.promise, id: () => "x", changed: (scope) => scopes.push(scope) });
  const first = session.withdraw("shop", "a");
  expect(scopes).toEqual(["queue"]);
  await session.withdraw("shop", "a");
  expect(scopes).toEqual(["queue"]);
  gate.resolve();
  await first;
  expect(scopes).toEqual(["queue", "queue"]);
});

it("sends a different draft while an earlier send is still running, and blocks only a repeat of the same text", async () => {
  const gates = [deferred(), deferred()];
  let n = 0;
  const { session, calls } = make(() => gates[n++].promise);
  const first = session.send("shop", "follow up", "followUp");
  expect(await session.send("shop", " follow up ", "steer")).toEqual({ status: "skipped" });
  const second = session.send("shop", "urgent", "steer");
  expect(calls.map((call) => call.body)).toEqual([{ requestId: "id-1", text: "follow up" }, { requestId: "id-2", text: "urgent", steer: true }]);
  expect(session.state().composer.shop.pending).toBe(true);
  gates[0].resolve();
  expect((await first).status).toBe("sent");
  expect(session.state().composer.shop).toMatchObject({ pending: true, attempt: { requestId: "id-2" } });
  gates[1].resolve();
  expect((await second).status).toBe("sent");
  expect(session.state().composer).toEqual({});
});

it("keeps a finished steer on the row when a later withdrawal fails, beside the withdrawal's error", async () => {
  let fail = false;
  const { session, calls } = make(async () => { if (fail) throw new Refused(500, "boom"); return null; });
  expect((await session.steer("shop", "a")).status).toBe("done");
  fail = true;
  expect((await session.withdraw("shop", "a")).status).toBe("failed");
  expect(session.state().queue.shop.a).toMatchObject({ op: "withdraw", steered: true, error: "Could not withdraw this message. Try again. boom" });
  expect(await session.steer("shop", "a")).toEqual({ status: "skipped" });
  fail = false;
  expect((await session.withdraw("shop", "a")).status).toBe("done");
  expect(calls).toHaveLength(3);
});

it("tells the adapter which call starts a queue request, so a finishing request can leave notices alone", async () => {
  const seen: unknown[][] = [];
  const session = consoleSession({ request: async () => null, id: () => "x", changed: (...args) => seen.push(args) });
  await session.withdraw("shop", "a");
  expect(seen).toEqual([["queue", true], ["queue", false]]);
});

it("keeps every unresolved attempt by trimmed text, so a retry of a lost send reuses its own ID and mode", async () => {
  const lost = deferred(), later = deferred();
  const replies = [lost, later];
  let n = 0;
  const { session, calls } = make(() => replies[n++]?.promise ?? Promise.resolve(null));
  const first = session.send("shop", "A", "followUp");
  const second = session.send("shop", "B", "steer");
  later.resolve();
  expect((await second).status).toBe("sent");
  lost.reject(new Error("link lost"));
  expect((await first).status).toBe("failed");
  expect((await session.send("shop", " A ", "steer")).attempt).toEqual({ requestId: "id-1", text: "A", mode: "followUp" });
  expect(calls[2].body).toEqual({ requestId: "id-1", text: "A" });
  expect(session.busy("shop", "A")).toBe(false);
});

it("says whether this exact draft is already being sent", async () => {
  const gate = deferred();
  const { session } = make(() => gate.promise);
  const running = session.send("shop", "A", "followUp");
  expect(session.busy("shop", " A ")).toBe(true);
  expect(session.busy("shop", "B")).toBe(false);
  expect(session.busy("bakery", "A")).toBe(false);
  gate.resolve();
  await running;
  expect(session.busy("shop", "A")).toBe(false);
});

it("keeps composers, unresolved attempts and queue rows per conversation, and sends the conversation with the message", async () => {
  const gate = deferred();
  const { session, calls } = make(() => gate.promise);
  const a = session.send("shop", "Same words", "followUp", 4);
  // The same words in another conversation are a separate message, not a repeat.
  const b = session.send("shop", "Same words", "followUp", 9);
  const root = session.send("shop", "Same words", "followUp");
  expect(session.busy("shop", "Same words", 4)).toBe(true);
  expect(session.busy("shop", "Same words", 5)).toBe(false);
  expect(Object.keys(session.state().composer).sort()).toEqual([session.scope("shop"), session.scope("shop", 4), session.scope("shop", 9)].sort());
  gate.resolve();
  await Promise.all([a, b, root]);
  expect(calls.map((call) => call.body)).toEqual([
    { requestId: "id-1", text: "Same words", conversation: 4 }, { requestId: "id-2", text: "Same words", conversation: 9 }, { requestId: "id-3", text: "Same words" },
  ]);
  expect(session.state().composer).toEqual({});
});

it("tracks a steer and a withdrawal per conversation, and forgets a row only in the conversation whose view dropped it", async () => {
  const { session } = make();
  await session.steer("shop", "req-1", 4);
  await session.withdraw("shop", "req-1", 9);
  const queue = session.state().queue;
  expect(Object.keys(queue[session.scope("shop", 4)])).toEqual(["req-1"]);
  expect(Object.keys(queue[session.scope("shop", 9)])).toEqual(["req-1"]);
  // Conversation 4 lists the row, conversation 9 no longer does.
  session.observe("shop", rows("req-1"), 4);
  expect(session.observe("shop", rows(), 9)).toEqual(["req-1"]);
  expect(Object.keys(session.state().queue)).toEqual([session.scope("shop", 4)]);
});

describe("README Console: one retry rule for messages, answers and new chats", () => {
  type Kind = "message" | "answer" | "chat";
  const deliver = (session: ReturnType<typeof make>["session"], kind: Kind, place: number, text: string) =>
    kind === "message" ? session.send("shop", text, "followUp", place) : kind === "answer" ? session.answer("shop", place, text, 1) : session.start("shop", text);

  it("keeps one ID per kind, place and words until the host confirms it, over generated orders of sends", async () => {
    for (let seed = 1; seed <= 200; seed++) {
      let state = seed, lost = false;
      const pick = (size: number) => (state = (state * 48271) % 2147483647) % size;
      const { session, calls } = make(async (_method, path) => { if (lost) throw new Error("link lost"); return path.endsWith("/conversations") ? { id: 30 } : null; });
      const open = new Map<string, string>(), minted = new Set<string>();
      for (let step = 0; step < 30; step++) {
        const kind = (["message", "answer", "chat"] as const)[pick(3)], place = 1 + pick(2), text = ["yes", "no"][pick(2)];
        const key = [kind, kind === "chat" ? "" : place, text].join("/"), at = `seed ${seed} step ${step} ${key}`;
        lost = pick(2) === 0;
        expect((await deliver(session, kind, place, text)).status, at).toBe(lost ? "failed" : "sent");
        const id = (calls.at(-1)!.body as { requestId: string }).requestId;
        if (open.has(key)) expect(id, at).toBe(open.get(key));
        else expect(minted.has(id), at).toBe(false);
        minted.add(id);
        if (lost) open.set(key, id); else open.delete(key);
      }
      expect(calls).toHaveLength(30);
    }
  });

  it("skips the same answer or new chat while it is on its way, and sends other words", async () => {
    const gate = deferred();
    const { session, calls } = make(async (_method, path) => { await gate.promise; return path.endsWith("/conversations") ? { id: 30 } : null; });
    const first = [session.answer("shop", 7, "yes", 1), session.start("shop", "Plan")];
    expect(await session.answer("shop", 7, " yes ", 2)).toEqual({ status: "skipped" });
    expect(await session.start("shop", "Plan", "Title")).toEqual({ status: "skipped" });
    expect(await session.start("shop", "  ")).toEqual({ status: "skipped" });
    const other = [session.answer("shop", 7, "no", 1), session.start("shop", "Other")];
    gate.resolve();
    expect((await Promise.all([...first, ...other])).map((sent) => sent.status)).toEqual(["sent", "sent", "sent", "sent"]);
    expect(calls).toHaveLength(4);
  });

  it("keeps the ID of a new chat when the reply names no conversation", async () => {
    for (const reply of [null, {}, { id: "30" }]) {
      let named: unknown = reply;
      const { session, calls } = make(async () => named);
      expect(await session.start("shop", "Plan")).toEqual({ status: "failed", error: new Error("The host named no conversation.") });
      named = { id: 30 };
      expect(await session.start("shop", "Plan", "Later title")).toEqual({ status: "sent", value: 30 });
      expect(calls.map((call) => call.body)).toEqual([{ requestId: "id-1", text: "Plan" }, { requestId: "id-1", text: "Plan", title: "Later title" }]);
    }
  });

  it("a lost reply and a retry make one chat and one answer on the real console and a real store", async (test) => {
    const { agent } = await openAgentKit(test, { recoverEveryMs: 60_000 });
    await agent.operator.setPaused(true);
    const host = await realConsole({ id: "shop", spec: { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" }, agent });
    try {
      let lose = true, minted = 0;
      const session = consoleSession({ id: () => `lost-${++minted}`, request: async (method, path, body) => {
        const reply = await fetch(host.url + path, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
        if (!reply.ok) throw new Error(await reply.text());
        const value = reply.status === 204 ? null : await reply.json();
        if (lose) throw new Error("reply lost");
        return value;
      } });
      const before = (await agent.conversations.list()).length;
      expect((await session.start("shop", "Ask me.")).status).toBe("failed");
      lose = false;
      const made = await session.start("shop", "Ask me.");
      expect(made.status).toBe("sent");
      const id = (made as { value: number }).value, rows = await agent.conversations.list();
      expect(rows).toHaveLength(before + 1);
      expect(rows.some((row) => Number(row.id) === id)).toBe(true);
      const revision = async () => (await agent.conversations.overview()).revision;
      const shown = await revision();
      lose = true;
      expect((await session.answer("shop", id, "Small", shown)).status).toBe("failed");
      await agent.conversations.create({ requestId: "other", text: "Moves the revision." });
      expect(await revision()).not.toBe(shown);
      lose = false;
      expect((await session.answer("shop", id, "Small", shown)).status).toBe("sent");
      expect((await agent.operator.queued()).filter((item) => item.text === "Small")).toEqual([expect.objectContaining({ requestId: "answer:lost-2", conversation: id })]);
      const chats = { method: "POST", url: "/api/agents/shop/conversations", status: 201 }, answers = { method: "POST", url: `/api/agents/shop/conversations/${id}`, status: 204 };
      await host.expectRequests(chats, chats, answers, answers);
    } finally { await host.close(); }
  }, 30_000);
});

describe("README Console: one list rule for the page and the terminal UI", () => {
  type Ask = { agent: string; section: string; q: string; state: string; cursor: string; at: number; answer(body: unknown): void; fail(error: unknown): void };
  const lists = () => {
    const open: Ask[] = [], unexpected: string[] = [], waits: { at: number; run(): void }[] = [];
    let clock = 0, drawn = 0;
    const session = consoleSession({
      id: () => "unused",
      after: (ms, run) => { const wait = { at: clock + ms, run }; waits.push(wait); return () => { const i = waits.indexOf(wait); if (i >= 0) waits.splice(i, 1); }; },
      changed: (scope) => { if (scope === "list") drawn++; },
      request: (method, path, body) => new Promise((answer, fail) => {
        const url = new URL(path, "http://host"), agent = /^\/api\/agents\/([^/]+)\/conversations$/.exec(url.pathname)?.[1];
        if (method !== "GET" || body !== undefined || !agent) { unexpected.push(method + " " + path); return fail(new Error("unexpected")); }
        const has = (name: string) => url.searchParams.get(name) ?? "";
        open.push({ agent, section: has("section"), q: has("q"), state: has("state"), cursor: has("cursor"), at: open.length, answer, fail });
      }),
    });
    const tick = (ms: number) => { clock += ms; for (const wait of waits.filter((w) => w.at <= clock)) { waits.splice(waits.indexOf(wait), 1); wait.run(); } };
    const take = (section: string, over: Partial<Ask> = {}) => { const i = open.findIndex((ask) => ask.section === section && Object.entries(over).every(([k, v]) => ask[k as keyof Ask] === v)); if (i < 0) throw new Error("not asked: " + section); return open.splice(i, 1)[0]; };
    return { ...session.list, list: session.state().list, open, unexpected, tick, take, asked: () => open.map(({ agent, section, q, state, cursor }) => [agent, section, q, state, cursor].join("|")), drawn: () => drawn };
  };
  const page = (ids: number[], next?: string) => ({ rows: ids.map((id) => ({ id })), next, counts: {}, byState: {} });
  const ids = (shown?: { rows: unknown[] }) => shown?.rows.map((row) => (row as { id: number }).id);
  const shop = { id: "shop", generation: 1 }, other = { id: "other", generation: 1 };
  const landed = () => new Promise((done) => setImmediate(done));

  it("drops a reply and an error whose agent, search or read is no longer asked for, and keeps the current ones", async () => {
    for (const late of ["answer", "fail"] as const) for (const [name, leave] of Object.entries({
      agent: (l: ReturnType<typeof lists>) => l.follow(other, 1), generation: (l: ReturnType<typeof lists>) => l.follow({ ...shop, generation: 2 }, 1),
      search: (l: ReturnType<typeof lists>) => { l.search("crm"); l.tick(250); }, chip: (l: ReturnType<typeof lists>) => l.filter("paid"), revision: (l: ReturnType<typeof lists>) => l.follow(shop, 2),
    })) {
      const l = lists();
      l.follow(shop, 1);
      const old = l.take("active");
      leave(l);
      const now = l.take("active");
      old[late](late === "answer" ? page([1]) : new Error("late"));
      await landed();
      expect([name, late, ids(l.list.pages.active), l.list.error]).toEqual([name, late, undefined, ""]);
      now.answer(page([2])); await landed();
      expect([name, late, ids(l.list.pages.active), l.list.error]).toEqual([name, late, [2], ""]);
      expect(l.unexpected).toEqual([]);
    }
    const l = lists();
    l.follow(shop, 1); l.take("active").fail(new Error("down")); await landed();
    expect(l.list.error).toBe("Could not load the list. down");
    for (const [i, body] of [null, {}, { rows: "x" }].entries()) { l.follow(shop, i + 2); l.take("active").answer(body); await landed(); expect(l.list.error).toBe("Could not load the list. The host sent no list."); }
  });

  it("waits 250 ms after the last key, asks a search once, and asks nothing for words typed and taken back", async () => {
    const l = lists();
    l.follow(shop, 1); l.take("active").answer(page([1])); await landed();
    l.search("c"); l.tick(249); l.search("crm "); l.tick(249);
    expect(l.asked()).toEqual([]);
    expect(ids(l.list.pages.active)).toEqual([1]);
    l.tick(1);
    expect(l.asked()).toEqual(["shop|needs|crm||", "shop|active|crm||"]);
    expect(l.list.pages).toEqual({});
    l.take("needs").answer(page([])); l.take("active").answer(page([3])); await landed();
    l.search("crmx"); l.tick(100); l.search("crm"); l.tick(250);
    expect(l.asked()).toEqual([]);
    expect(ids(l.list.pages.active)).toEqual([3]);
    l.search("menu"); l.filter("paid"); l.tick(250);
    expect(l.asked()).toEqual(["shop|needs|menu|paid|", "shop|active|menu|paid|"]);
    expect(l.unexpected).toEqual([]);
  });

  it("starts over for another agent, and keeps the search, chip and folds of an agent that reopened", () => {
    const l = lists();
    l.follow(shop, 1); l.filter("paid"); l.fold({ today: true }); l.search("crm");
    l.follow({ ...shop, generation: 2 }); l.open.length = 0; l.tick(250);
    expect(l.asked()).toEqual([]);
    l.follow({ ...shop, generation: 2 }, 1);
    expect(l.asked()).toEqual(["shop|needs|crm|paid|", "shop|active|crm|paid|", "shop|done|crm|paid|"]);
    l.search("menu"); l.follow(other); l.open.length = 0; l.tick(250); l.follow(other, 1);
    expect(l.asked()).toEqual(["other|active|||"]);
    expect(l.list).toEqual({ typed: "", q: "", state: "", folds: { today: false, earlier: false }, pages: { done: undefined }, error: "" });
  });

  it("asks for more only with a next page and no read on its way, and asks again after a failure", async () => {
    const l = lists();
    l.follow(shop, 1); l.more("active"); expect(l.asked()).toEqual(["shop|active|||"]);
    l.take("active").answer(page([1, 2], "n1")); await landed();
    l.more("active"); l.more("active"); expect(l.asked()).toEqual(["shop|active|||n1"]);
    l.take("active").fail(new Error("down")); await landed();
    expect(ids(l.list.pages.active)).toEqual([1, 2]);
    l.more("active"); l.take("active", { cursor: "n1" }).answer(page([3])); await landed();
    expect(ids(l.list.pages.active)).toEqual([1, 2, 3]);
    l.more("active"); expect(l.asked()).toEqual([]);
    l.follow(shop, 2); l.more("active"); expect(l.asked()).toEqual(["shop|active|||"]);
  });

  it("reads Done when a fold opens, once, and again after the list changed while both folds were closed", async () => {
    const l = lists();
    l.follow(shop); l.filter("paid"); l.fold({ today: true }); expect(l.asked()).toEqual([]);
    l.filter(""); l.fold({ today: false }); l.follow(shop, 1); l.take("active").fail(new Error("down")); await landed();
    expect(l.list.error).toBe("Could not load the list. down");
    l.fold({ today: true }); l.fold({ earlier: true }); expect(l.asked()).toEqual(["shop|done|||"]);
    l.take("done").answer(page([40])); await landed();
    expect([ids(l.list.pages.done), l.list.error]).toEqual([[40], ""]);
    l.fold({ today: false }); l.fold({ today: true }); expect(l.asked()).toEqual([]);
    l.fold({ today: false, earlier: false }); l.follow(shop, 2); expect(l.asked()).toEqual(["shop|active|||"]);
    expect(l.list.pages.done).toBeUndefined();
    l.fold({ today: true }); l.take("done").answer(page([41, 40])); await landed();
    expect(ids(l.list.pages.done)).toEqual([41, 40]);
    l.follow(shop, 3); expect(l.asked()).toEqual(["shop|active|||", "shop|active|||", "shop|done|||"]);
    expect(l.unexpected).toEqual([]);
  });

  it("sends no waiting search to a target that is not ready, and reads once, with it, when the agent is ready again", async () => {
    const l = lists();
    l.follow(shop, 1); l.filter("paid"); l.fold({ today: true }); l.open.length = 0;
    l.search("crm"); l.tick(249);
    l.suspend(); l.tick(1); l.suspend(); l.more("active"); l.follow(shop); l.tick(1000);
    expect(l.asked()).toEqual([]);
    expect([l.list.typed, l.list.state, l.list.folds]).toEqual(["crm", "paid", { today: true, earlier: false }]);
    l.follow(shop, 1); l.follow(shop, 1);
    expect(l.asked()).toEqual(["shop|needs|crm|paid|", "shop|active|crm|paid|", "shop|done|crm|paid|"]);
    expect(l.unexpected).toEqual([]);
  });

  it("drops a reply and an error held across a target that is not ready", async () => {
    for (const late of ["answer", "fail"] as const) {
      const l = lists();
      l.follow(shop, 1);
      const old = l.take("active");
      l.suspend();
      old[late](late === "answer" ? page([1]) : new Error("late"));
      await landed();
      expect([late, ids(l.list.pages.active), l.list.error]).toEqual([late, undefined, ""]);
      l.follow(shop, 1); l.take("active").answer(page([2])); await landed();
      expect([late, ids(l.list.pages.active), l.list.error]).toEqual([late, [2], ""]);
      expect([l.asked(), l.unexpected]).toEqual([[], []]);
    }
    // Rows and an error already on screen go too: they are from before the stop.
    const l = lists();
    l.follow(shop, 1); l.take("active").answer(page([1], "n1")); await landed();
    l.more("active"); l.take("active").fail(new Error("down")); await landed();
    l.suspend();
    expect([l.list.pages, l.list.error]).toEqual([{}, ""]);
  });

  it("shows only rows of the agent, search and revision asked for, over generated orders of events and replies", async () => {
    const random = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    let appended = 0, dropped = 0;
    for (let seed = 1; seed <= 200; seed++) {
      const next = random(seed), pick = <T,>(of: readonly T[]) => of[Math.floor(next() * of.length)], l = lists();
      let agent = shop, revision = 1;
      // The host's list at the time of the ask: 5 rows, 2 to a page, each named by everything it belongs to.
      const stamp = new WeakMap<Ask, number>();
      const reply = (ask: Ask) => { const from = Number(ask.cursor.split("@")[0] || 0), rev = stamp.get(ask)!; return { ...page([]), rows: [0, 1].map((n) => from + n).filter((n) => n < 5).map((n) => ({ id: [ask.agent, ask.q, ask.state, ask.section, rev, n].join("|") })), next: from + 2 < 5 ? from + 2 + "@" + rev : undefined }; };
      const mark = () => { for (const ask of l.open) if (!stamp.has(ask)) stamp.set(ask, revision); };
      const check = (at: string) => {
        for (const [section, shown] of Object.entries(l.list.pages)) if (shown) {
          const rows = (shown.rows as unknown as { id: string }[]).map((row) => row.id.split("|"));
          expect(rows.map(([id, q, state, of, , n]) => [id, q, state, of, n].join("|")), at).toEqual(rows.map((_, n) => [agent.id, l.list.q, l.list.state, section, n].join("|")));
          if (rows.length > 2) appended++;
        }
      };
      l.follow(agent, revision); mark();
      for (let step = 0; step < 40; step++) {
        const event = pick(["reply", "reply", "reply", "error", "push", "more", "more", "type", "tick", "chip", "fold", "agent"]);
        if ((event === "reply" || event === "error") && l.open.length) { const ask = l.open.splice(Math.floor(next() * l.open.length), 1)[0], before = l.list.pages; if (event === "reply") ask.answer(reply(ask)); else ask.fail(new Error("down")); await landed(); if (event === "reply" && l.list.pages === before) dropped++; }
        else if (event === "push") l.follow(agent, ++revision);
        else if (event === "more") l.more(pick(["active", "done"] as const));
        else if (event === "type") l.search(pick(["a", "b", ""]));
        else if (event === "tick") l.tick(pick([100, 250]));
        else if (event === "chip") l.filter(pick(["paid", ""]));
        else if (event === "fold") l.fold({ [pick(["today", "earlier"])]: next() < 0.5 });
        else if (event === "agent") { agent = agent === shop ? other : shop; l.follow(agent, revision); }
        mark(); check(`seed ${seed}, step ${step}, ${event}`);
      }
      l.tick(250); l.follow(agent, ++revision); mark();
      while (l.open.length) { const ask = l.open.splice(Math.floor(next() * l.open.length), 1)[0]; ask.answer(reply(ask)); await landed(); }
      check(`seed ${seed}, settled`);
      for (const shown of [l.list.pages.active, l.list.pages.done]) if (shown) expect((shown.rows[0] as unknown as { id: string }).id.split("|")[4], `seed ${seed}, newest`).toBe(String(revision));
      expect(l.list.pages.active, `seed ${seed}`).toBeDefined();
      expect(l.unexpected).toEqual([]);
    }
    expect(appended).toBeGreaterThan(100);
    expect(dropped).toBeGreaterThan(100);
  });
});

describe("gh#362 followed conversation: one rule for the page and the terminal UI", () => {
  const SHOP = { id: "shop", generation: 1 };
  const chat = (id: number, over: { orders?: number; notes?: number; default?: number } = {}) => ({ selected: { id }, timeline: ["turn"], queuedMessages: ["row"], operator: { orderRevision: over.orders ?? 1 }, notesRevision: over.notes ?? 1, conversations: { default: over.default ?? id } });
  // A host whose every read waits for the test, and streams that the test pushes.
  function follower(readFirst = false, client: { shown?: (next: { operator: { orderRevision: number }; notesRevision: number }) => boolean; failed?: () => boolean } = {}) {
    const reads: { path: string; resolve: (view: unknown) => Promise<void>; reject: (error: unknown) => Promise<void>; aborted: () => boolean }[] = [];
    const streams: { path: string; push: (view: unknown) => void; poll: () => void; closed: number }[] = [];
    const log: unknown[] = [];
    const land = async () => { for (let n = 0; n < 5; n++) await Promise.resolve(); };
    const session = consoleSession({
      request: (_method, path, _body, signal) => new Promise((resolve, reject) => { reads.push({ path, resolve: (view) => { resolve(view); return land(); }, reject: (error) => { reject(error); return land(); }, aborted: () => !!signal?.aborted }); }),
      id: () => "id",
      followed: {
        readFirst,
        stream: (path, push, poll) => { const stream = { path, push, poll, closed: 0 }; streams.push(stream); return () => { stream.closed++; }; },
        left: (kept) => { log.push(["left", kept && { selected: kept.selected, timeline: kept.timeline, queued: kept.queuedMessages }]); },
        shown: (next, first, start) => { log.push(["shown", next.selected?.id, first, start]); return client.shown?.(next) ?? true; },
        missing: (conversation) => { log.push(["missing", conversation]); },
        failed: (error) => { log.push(["failed", (error as Error).message]); return client.failed?.(); },
      },
    });
    return { view: session.view, reads, streams, log, land };
  }
  const gone = () => new Refused(404, "gone", "no_conversation");

  const ENDS: Record<string, (at: ReturnType<typeof follower>) => unknown> = {
    "another conversation": ({ view }) => view.show(SHOP, 2),
    "another agent": ({ view }) => view.show({ id: "other", generation: 1 }, 1),
    "a new generation": ({ view }) => view.show({ id: "shop", generation: 2 }, 1),
    "no ready agent": ({ view }) => view.show(),
    "a switch away and back": ({ view }) => { view.show(SHOP, 2); view.show(SHOP, 1); },
    "an unlisted conversation": ({ streams, reads }) => { streams[0].poll(); return reads[2].reject(gone()); },
    "a pushed view": ({ streams }) => streams[0].push(chat(1)),
    "a later read": ({ streams, reads }) => { streams[0].poll(); return reads[2].resolve(chat(1)); },
  };
  it.each(Object.keys(ENDS).flatMap((end) => (["view", "error", "no_conversation"] as const).map((late) => [end, late] as const)))("after %s, an earlier read's late %s counts for nothing", async (end, late) => {
    // The terminal's follower: each poll of its stream asks, so two reads can be on their way.
    const at = follower(true);
    at.view.show(SHOP, 1);
    await at.reads[0].resolve(chat(1));
    at.streams[0].poll();
    expect(at.reads.map((read) => read.path)).toEqual(["/api/agents/shop?c=1", "/api/agents/shop?c=1"]);
    await ENDS[end](at);
    const before = [...at.log], streams = at.streams.map((stream) => stream.closed), asked = at.reads.length;
    await (late === "view" ? at.reads[1].resolve(chat(1)) : at.reads[1].reject(late === "error" ? new Error("boom") : gone()));
    expect(at.log).toEqual(before);
    expect(at.streams.map((stream) => stream.closed)).toEqual(streams);
    expect(at.reads).toHaveLength(asked);
  });

  it("aborts the read, closes the stream once and drops what the old stream still pushes when the target changes", async () => {
    const at = follower();
    at.view.show(SHOP, 1);
    at.view.poll();
    at.view.show(SHOP, 2);
    expect(at.reads[0].aborted()).toBe(true);
    const before = at.log.length;
    at.streams[0].push(chat(1));
    at.streams[0].poll();
    expect(at.log).toHaveLength(before);
    expect(at.reads).toHaveLength(1);
    expect(at.streams.map((stream) => [stream.path, stream.closed])).toEqual([["/api/agents/shop/stream?c=1", 1], ["/api/agents/shop/stream?c=2", 0]]);
    at.view.show(SHOP, 2);
    expect(at.streams).toHaveLength(2);
  });

  it("keeps the agent's view without a conversation on a switch, and nothing for another agent or generation", () => {
    const at = follower();
    at.view.show(SHOP, 1);
    at.streams[0].push(chat(1));
    at.view.show(SHOP, 2);
    expect(at.log.at(-1)).toEqual(["left", { selected: undefined, timeline: [], queued: [] }]);
    at.streams[1].push(chat(2));
    at.view.show({ id: "shop", generation: 2 }, 2);
    expect(at.log.at(-1)).toEqual(["left", undefined]);
    at.streams[2].push(chat(2));
    at.view.show({ id: "other", generation: 2 }, 2);
    expect(at.log.at(-1)).toEqual(["left", undefined]);
  });

  it("lets only the first view move a target without a conversation to the default, and no later push", () => {
    const at = follower();
    at.view.show(SHOP);
    at.streams[0].push(chat(1, { default: 7 }));
    expect(at.log).toContainEqual(["shown", 1, true, 7]);
    expect(at.streams.map((stream) => stream.path)).toEqual(["/api/agents/shop/stream", "/api/agents/shop/stream?c=7"]);
    at.streams[1].push(chat(7, { default: 7 }));
    at.streams[1].push(chat(7, { default: 9 }));
    expect(at.log.slice(-2)).toEqual([["shown", 7, true, undefined], ["shown", 7, false, undefined]]);
    const root = follower();
    root.view.show(SHOP);
    root.streams[0].push(chat(1));
    root.streams[0].push(chat(1, { default: 9 }));
    expect(root.log.slice(-2)).toEqual([["shown", 1, true, 1], ["shown", 1, false, undefined]]);
    expect(root.streams).toHaveLength(1);
    at.view.show();
    at.view.show(SHOP, undefined, false);
    at.streams[2].push(chat(1, { default: 7 }));
    expect(at.log.at(-1)).toEqual(["shown", 1, true, undefined]);
    expect(at.streams).toHaveLength(3);
  });

  it("stops asking for a conversation that is not listed until the target changes", async () => {
    const at = follower();
    at.view.show(SHOP, 99);
    at.view.poll();
    await at.reads[0].reject(gone());
    expect(at.log.at(-1)).toEqual(["missing", 99]);
    expect(at.streams[0].closed).toBe(1);
    at.view.poll(); at.streams[0].poll(); at.view.show(SHOP, 99);
    expect(at.reads).toHaveLength(1);
    at.view.show({ id: "shop", generation: 2 }, 99);
    at.view.poll();
    expect(at.reads).toHaveLength(2);
  });

  it("drops a view with an older order or note revision and asks once more", async () => {
    for (const older of [{ orders: 4 }, { notes: 4 }]) {
      const at = follower();
      at.view.show(SHOP, 1);
      at.streams[0].push(chat(1, { orders: 5, notes: 5 }));
      const before = at.log.length;
      at.streams[0].poll();
      await at.reads[0].resolve(chat(1, { orders: 5, notes: 5, ...older }));
      await at.land();
      expect(at.reads).toHaveLength(2);
      await at.reads[1].resolve(chat(1, { orders: 5, notes: 5, ...older }));
      await at.land();
      expect(at.reads).toHaveLength(2);
      expect(at.log).toHaveLength(before);
    }
  });

  it("asks on the client's clock only while the stream is down and no read is on its way, and the stream's own poll asks past a hung poll", async () => {
    const at = follower();
    at.view.poll();
    expect(at.reads).toHaveLength(0);
    at.view.show(SHOP, 1);
    at.view.poll(); at.view.poll(); at.streams[0].poll();
    expect(at.reads).toHaveLength(1);
    at.streams[0].push(chat(1));
    await at.reads[0].resolve(chat(1));
    at.view.poll();
    expect(at.reads).toHaveLength(1);
    const page = follower();
    page.view.show(SHOP, 1);
    page.streams[0].poll(); page.streams[0].poll();
    expect(page.reads).toHaveLength(1);
    const terminal = follower(true);
    terminal.view.show(SHOP, 1);
    await terminal.reads[0].resolve(chat(1));
    terminal.streams[0].poll(); terminal.streams[0].poll();
    expect(terminal.reads).toHaveLength(3);
  });

  // A follower of one of the two revisions that the guard reads, and the revisions that it draws.
  function revised(readFirst: boolean, kind: "orders" | "notes") {
    const drawn: number[] = [];
    const at = follower(readFirst, { shown: (next) => { drawn.push(kind === "orders" ? next.operator.orderRevision : next.notesRevision); return true; } });
    return { ...at, drawn, at: (revision: number) => chat(1, { [kind]: revision }) };
  }

  it.each(["orders", "notes"] as const)("after a pushed view with older %s is rejected, a read on its way still counts", async (kind) => {
    const page = revised(false, kind);
    page.view.show(SHOP, 1);
    page.streams[0].push(page.at(5));
    page.streams[0].poll();
    page.streams[0].push(page.at(4));
    await page.reads[0].resolve(page.at(6));
    expect(page.drawn).toEqual([5, 6]);
    expect(page.reads).toHaveLength(1);
  });

  it.each(["orders", "notes"] as const)("after a later read with older %s is rejected, an earlier read on its way still counts", async (kind) => {
    const terminal = revised(true, kind);
    terminal.view.show(SHOP, 1);
    await terminal.reads[0].resolve(terminal.at(5));
    terminal.streams[0].poll(); terminal.streams[0].poll();
    await terminal.reads[2].resolve(terminal.at(4));
    await terminal.reads[1].resolve(terminal.at(6));
    expect(terminal.drawn).toEqual([5, 6]);
  });

  it("asks once more for a rejected view only while no fresher read is out, and never twice", async () => {
    const terminal = revised(true, "orders");
    terminal.view.show(SHOP, 1);
    await terminal.reads[0].resolve(terminal.at(5));
    terminal.streams[0].poll(); terminal.streams[0].poll();
    await terminal.reads[1].resolve(terminal.at(4));
    expect(terminal.reads).toHaveLength(3);
    await terminal.reads[2].resolve(terminal.at(4));
    expect(terminal.reads).toHaveLength(4);
    await terminal.reads[3].resolve(terminal.at(4));
    expect(terminal.reads).toHaveLength(4);
    expect(terminal.drawn).toEqual([5]);
  });

  it("does not count a rejected push as the stream delivering, so the client's clock still asks", async () => {
    const page = revised(false, "orders");
    page.view.show(SHOP, 1);
    page.streams[0].push(page.at(5));
    page.streams[0].poll();
    await page.reads[0].resolve(page.at(5));
    page.streams[0].push(page.at(4));
    page.view.poll();
    expect(page.reads).toHaveLength(2);
  });

  it("reads the followed target anew only when it is picked again, and holds the conversation meanwhile", () => {
    const at = follower();
    at.view.show(SHOP, 1);
    at.streams[0].push(chat(1));
    at.view.show(SHOP, 1);
    expect(at.streams).toHaveLength(1);
    at.view.show(SHOP, 1, true, true);
    expect(at.streams.map((stream) => stream.closed)).toEqual([1, 0]);
    expect(at.log.at(-1)).toEqual(["left", { selected: undefined, timeline: [], queued: [] }]);
  });

  it("reports a view that the client could not draw as a failed read", async () => {
    const at = follower(false, { shown: () => { throw new Error("cannot draw"); } });
    at.view.show(SHOP, 1);
    at.view.poll();
    await at.reads[0].resolve(chat(1));
    expect(at.log.at(-1)).toEqual(["failed", "cannot draw"]);
  });

  it("after a failed read, takes an older revision only for a client that dropped its view", async () => {
    for (const dropped of [true, false]) {
      const at = follower(false, { failed: () => dropped });
      at.view.show(SHOP, 1);
      at.streams[0].push(chat(1, { orders: 5 }));
      at.streams[0].poll();
      await at.reads[0].reject(new Error("boom"));
      const before = at.log.length;
      at.streams[0].push(chat(1, { orders: 0 }));
      expect(at.log.length - before).toBe(dropped ? 1 : 0);
    }
  });

  it("opens the terminal's stream after its first view, and none after a failed one", async () => {
    const at = follower(true);
    at.view.show(SHOP, 1);
    expect(at.streams).toHaveLength(0);
    await at.reads[0].resolve(chat(1)); await at.land();
    expect(at.streams).toHaveLength(1);
    const down = follower(true);
    down.view.show(SHOP, 1);
    await down.reads[0].reject(new Error("boom")); await down.land();
    expect(down.log.at(-1)).toEqual(["failed", "boom"]);
    expect(down.streams).toHaveLength(0);
  });
});

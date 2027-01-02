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

import { expect, it, vi } from "vitest";
import { consoleSession } from "../src/console-session.js";

class Refused extends Error { constructor(readonly status: number, message = "refused") { super(message); } }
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
  for (const [status, said] of [[404, "Queued message not found."], [409, "The agent already has this message."]] as const) {
    const { session } = make(async () => { throw new Refused(status, said); });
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
  for (const [status, said] of [[409, "agent is not ready"], [409, "agent lifecycle changed; refresh before trying again"], [404, "not found"]] as const) {
    let refuse = true;
    const { session, calls } = make(async () => { if (refuse) throw new Refused(status, said); return null; });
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

type Entry = { id: string; role?: string; generation: number; state: string; phase?: string; reason?: string };
const clock = () => {
  let ids = 0, now = 0;
  const timeouts = new Map<number, { at: number; run: () => void }>();
  const intervals = new Map<number, { every: number; next: number; run: () => void }>();
  return {
    timers: {
      setTimeout: (run: () => void, ms: number) => { timeouts.set(++ids, { at: now + ms, run }); return ids; },
      clearTimeout: (id: unknown) => { timeouts.delete(id as number); },
      setInterval: (run: () => void, every: number) => { intervals.set(++ids, { every, next: now + every, run }); return ids; },
      clearInterval: (id: unknown) => { intervals.delete(id as number); },
    },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timeouts.entries()].filter(([, t]) => t.at <= end).map(([id, t]) => ({ id, at: t.at, run: t.run, kind: "t" as "t" | "i" }))
          .concat([...intervals.entries()].filter(([, t]) => t.next <= end).map(([id, t]) => ({ id, at: t.next, run: t.run, kind: "i" as "t" | "i" }))).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = due.at;
        if (due.kind === "t") timeouts.delete(due.id); else intervals.get(due.id)!.next += intervals.get(due.id)!.every;
        due.run();
      }
      now = end;
    },
    count: () => timeouts.size + intervals.size,
  };
};
const live = (script: (method: string, path: string, body: unknown, signal?: AbortSignal) => Promise<unknown>, selected = "shop") => {
  const time = clock();
  const log = { views: [] as unknown[], rosters: [] as unknown[], fails: [] as string[], unauthorized: [] as string[], follows: [] as { path: string; stop: number; onView(view: unknown): void; poll(): void }[], requests: [] as string[] };
  const session = consoleSession({
    request: (method, path, body, signal) => { log.requests.push(`${method} ${path}`); return script(method, path, body, signal); },
    id: () => "id",
    timers: time.timers,
    selected: () => selected,
    credential: () => "tok",
    roster: (list) => log.rosters.push(list),
    view: (view) => log.views.push(view),
    fail: (message) => log.fails.push(message),
    unauthorized: (message) => log.unauthorized.push(message),
    follow: (path, onView, poll) => { const record = { path, stop: 0, onView, poll }; log.follows.push(record); return () => { record.stop++; }; },
  });
  return { session, time, log };
};
const listing = (...agents: Entry[]) => ({ env: "local", agents });
const flush = async () => { for (let n = 0; n < 5; n++) await Promise.resolve(); };

it("polls the roster once at a time and gives up on a slow poll after five seconds of the injected clock", async () => {
  const gate = deferred();
  let signal: AbortSignal | undefined;
  const { session, time, log } = live((_m, _p, _b, s) => { signal = s; return new Promise((_, reject) => { s?.addEventListener("abort", () => reject(new Error("aborted"))); void gate.promise; }); });
  const first = session.poll();
  await session.poll();
  expect(log.requests).toEqual(["GET /api/agents"]);
  time.advance(4999);
  expect(signal?.aborted).toBe(false);
  time.advance(1);
  await first;
  expect(signal?.aborted).toBe(true);
  expect(log.fails).toEqual(["Cannot refresh agent status. Retrying…"]);
  void session.poll();
  expect(log.requests).toHaveLength(2);
});

it("stops the old follower exactly once and opens one new one when the selected agent's generation changes", async () => {
  let roster = listing({ id: "shop", generation: 1, state: "ready" });
  const { session, log } = live(async (_m, path) => path === "/api/agents" ? roster : { id: "shop" });
  await session.poll();
  await flush();
  expect(log.follows.map((follow) => follow.path)).toEqual(["/api/agents/shop/stream"]);
  await session.poll();
  await flush();
  expect(log.follows).toHaveLength(1);
  roster = listing({ id: "shop", generation: 2, state: "ready" });
  await session.poll();
  await flush();
  expect(log.follows.map((follow) => follow.stop)).toEqual([1, 0]);
  expect(log.follows).toHaveLength(2);
  log.follows[0].onView({ id: "OLD STREAM" });
  log.follows[0].poll();
  await flush();
  expect(log.views).not.toContainEqual({ id: "OLD STREAM" });
});

it("ignores a view that arrives late from an older generation, from the first read or from its stream", async () => {
  let roster = listing({ id: "shop", generation: 1, state: "ready" });
  const old = deferred();
  const reads: string[] = [];
  const { session, log } = live(async (_m, path) => {
    if (path === "/api/agents") return roster;
    reads.push(path);
    if (reads.length === 1) { await old.promise; return { id: "OLD" }; }
    return { id: "NEW" };
  });
  await session.poll();
  roster = listing({ id: "shop", generation: 2, state: "ready" });
  await session.poll();
  await flush();
  old.resolve();
  await flush();
  expect(log.views.filter(Boolean)).toEqual([{ id: "NEW" }]);
  log.follows.at(-1)!.onView({ id: "NEW STREAM" });
  expect(log.views.filter(Boolean)).toEqual([{ id: "NEW" }, { id: "NEW STREAM" }]);
});

it("sends a startup action only for the matching generation and state, and sends nothing for a second press", async () => {
  const gate = deferred();
  let roster = listing({ id: "shop", generation: 3, state: "stopped", reason: "held" });
  const { session, log } = live(async (method, path) => { if (method === "POST") await gate.promise; return path === "/api/agents" ? roster : null; });
  await session.poll();
  expect(await session.startup("cancel")).toEqual({ status: "skipped" });
  expect(await session.startup("retry", { id: "shop", generation: 2 })).toEqual({ status: "skipped" });
  const first = session.startup("retry", { id: "shop", generation: 3 });
  expect(await session.startup("retry")).toEqual({ status: "skipped" });
  expect(session.state().startup["shop/3"]).toMatchObject({ pending: true, action: "retry" });
  gate.resolve();
  expect((await first).status).toBe("sent");
  expect(log.requests.filter((request) => request.startsWith("POST"))).toEqual(["POST /api/agents/shop/startup/retry"]);
  roster = listing({ id: "shop", generation: 4, state: "ready" });
  await session.poll();
  expect(await session.startup("retry")).toEqual({ status: "skipped" });
});

it("clears its interval, aborts a running poll and stops its follower when it stops", async () => {
  const roster = listing({ id: "shop", generation: 1, state: "ready" });
  let signal: AbortSignal | undefined;
  const { session, time, log } = live(async (_m, path, _b, s) => { signal = s; return path === "/api/agents" ? roster : { id: "shop" }; });
  session.start(1000);
  expect(time.count()).toBe(1);
  time.advance(1000);
  await flush();
  expect(log.follows).toHaveLength(1);
  let slowSignal: AbortSignal | undefined;
  const slow = live((_m, _p, _b, s) => { slowSignal = s; return new Promise(() => {}); });
  slow.session.start(1000);
  slow.time.advance(1000);
  expect(slow.log.requests).toHaveLength(1);
  expect(slowSignal?.aborted).toBe(false);
  slow.session.stop();
  expect(slowSignal?.aborted).toBe(true);
  expect(slow.time.count()).toBe(0);
  session.stop();
  expect(time.count()).toBe(0);
  expect(log.follows[0].stop).toBe(1);
  expect(signal?.aborted ?? true).toBeTypeOf("boolean");
  time.advance(10_000);
  expect(log.requests.filter((request) => request === "GET /api/agents")).toHaveLength(1);
});

it("refuses a roster entry with no state or generation, instead of treating it as ready", () => {
  const { session } = live(async () => null);
  expect(() => session.parseRoster({ env: "local", agents: [{ id: "shop", role: "poster" }] })).toThrow("Invalid agent generation.");
  expect(() => session.parseRoster({ env: "local", agents: [{ id: "shop", generation: 1 }] })).toThrow("Invalid agent state.");
  expect(() => session.parseRoster({ env: "local", agents: [{ id: "shop", state: "ready", generation: -1 }] })).toThrow("Invalid agent generation.");
  expect(() => session.parseRoster({ env: "prod2", agents: [] })).toThrow("Invalid agent roster.");
  expect(session.parseRoster({ env: "local", agents: [{ id: "shop", role: "poster", state: "ready", generation: 1 }, { id: "w", state: "starting", generation: 2, phase: "opening" }, { id: "x", state: "stopped", generation: 0, reason: "held" }] }).agents.map((agent) => agent.state)).toEqual(["ready", "starting", "stopped"]);
});

it("reports a refused token once, then sends nothing with it until the page has a new one", async () => {
  let refuse = true;
  const { session, time, log } = live(async () => { if (refuse) throw Object.assign(new Error("The console token was refused."), { status: 401 }); return listing({ id: "shop", generation: 1, state: "ready" }); });
  session.start(1000);
  time.advance(1000);
  await flush();
  expect(log.unauthorized).toEqual(["The console token was refused."]);
  expect(log.fails).toEqual([]);
  expect(time.count()).toBe(0);
  await session.poll();
  expect((await session.send("shop", "hello", "followUp")).status).toBe("failed");
  expect(log.requests).toEqual(["GET /api/agents"]);
  refuse = false;
  session.resume();
  await session.poll();
  expect(log.requests.filter((request) => request === "GET /api/agents")).toHaveLength(2);
  expect(log.unauthorized).toHaveLength(1);
});

it("calls the global timers as bare functions, which a browser requires", async () => {
  const strict = <T extends (...args: never[]) => unknown>(real: T) => function (this: unknown, ...args: Parameters<T>) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    return real(...args);
  };
  vi.stubGlobal("setTimeout", strict(setTimeout));
  vi.stubGlobal("clearTimeout", strict(clearTimeout));
  vi.stubGlobal("setInterval", strict(setInterval));
  vi.stubGlobal("clearInterval", strict(clearInterval));
  try {
    const fails: string[] = [];
    const session = consoleSession({ request: async () => ({ env: "local", agents: [] }), id: () => "x", fail: (message) => fails.push(message) });
    await session.poll();
    session.start(1000);
    session.stop();
    expect(fails).toEqual([]);
  } finally { vi.unstubAllGlobals(); }
});

it("lets a newer stream update win over a view read that started before it, whether the read answers or fails", async () => {
  for (const outcome of ["answers", "fails"] as const) {
    const gate = deferred();
    const roster = listing({ id: "shop", generation: 1, state: "ready" });
    const { session, log } = live(async (_m, path) => {
      if (path === "/api/agents") return roster;
      await gate.promise;
      return { frozen: true };
    });
    const reads = outcome === "fails" ? () => { gate.reject(new Error("read failed")); } : () => { gate.resolve(); };
    await session.poll();
    await flush();
    log.follows[0].onView({ frozen: false });
    reads();
    await flush();
    expect(log.views.filter(Boolean)).toEqual([{ frozen: false }]);
    expect(log.fails).toEqual([]);
  }
});

it("starts no second view read while one is stalled, and reads again once it times out", async () => {
  const roster = listing({ id: "shop", generation: 1, state: "ready" });
  let reads = 0;
  const { session, time, log } = live((_m, path, _b, signal) => {
    if (path === "/api/agents") return Promise.resolve(roster);
    reads++;
    return new Promise((_, reject) => { signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
  });
  await session.poll();
  await flush();
  expect(reads).toBe(1);
  for (let tick = 0; tick < 4; tick++) log.follows[0].poll();
  expect(reads).toBe(1);
  time.advance(5000);
  await flush();
  log.follows[0].poll();
  expect(reads).toBe(2);
});

it("clears the view and opens no stream while the token is refused, even when the roster is refused first", async () => {
  let refuse = false;
  const { session, log } = live(async (_m, path) => {
    if (refuse) throw Object.assign(new Error("The console token was refused."), { status: 401 });
    return path === "/api/agents" ? listing({ id: "shop", generation: 1, state: "ready" }) : { id: "shop" };
  });
  await session.poll();
  await flush();
  expect(log.views.at(-1)).toEqual({ id: "shop" });
  refuse = true;
  await session.poll();
  expect(log.views.at(-1)).toBeNull();
  expect(log.unauthorized).toEqual(["The console token was refused."]);
  expect(log.follows.map((follow) => follow.stop)).toEqual([1]);
  session.sync(true);
  await flush();
  expect(log.follows).toHaveLength(1);
});

it("retries the view on later roster polls while the stream has said nothing, after a temporary view error", async () => {
  let failing = true, reads = 0;
  const { session, log } = live(async (_m, path) => {
    if (path === "/api/agents") return listing({ id: "shop", generation: 1, state: "ready" });
    reads++;
    if (failing) throw new Error("temporary");
    return { id: "shop" };
  });
  await session.poll();
  await flush();
  expect(log.views.filter(Boolean)).toEqual([]);
  failing = false;
  await session.poll();
  await flush();
  expect(log.views.filter(Boolean)).toEqual([{ id: "shop" }]);
  await session.poll();
  await flush();
  expect(reads).toBe(2);
});

it("reports no roster error once a view read has revoked the token, even for the roster read that stopping aborts", async () => {
  const viewGate = deferred();
  let rosterReads = 0;
  const { session, log } = live(async (_m, path, _b, signal) => {
    if (path === "/api/agents") {
      if (++rosterReads === 1) return listing({ id: "shop", generation: 1, state: "ready" });
      return new Promise((_, reject) => { signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
    }
    await viewGate.promise;
    throw Object.assign(new Error("The console token was refused."), { status: 401 });
  });
  await session.poll();
  await flush();
  const second = session.poll();
  viewGate.resolve();
  await second;
  await flush();
  expect(log.unauthorized).toEqual(["The console token was refused."]);
  expect(log.fails).toEqual([]);
});

it("drops a roster read that was aborted by a token refusal, even though it resolves afterwards", async () => {
  const viewGate = deferred(), rosterGate = deferred();
  let rosterReads = 0;
  const { session, log } = live(async (_m, path) => {
    if (path === "/api/agents") {
      if (++rosterReads === 1) return listing({ id: "shop", generation: 1, state: "ready" });
      await rosterGate.promise;
      return listing({ id: "shop", generation: 2, state: "stopped", reason: "held" });
    }
    await viewGate.promise;
    throw Object.assign(new Error("The console token was refused."), { status: 401 });
  });
  await session.poll();
  await flush();
  const second = session.poll();
  viewGate.resolve();
  await flush();
  rosterGate.resolve();
  await second;
  await flush();
  expect(log.unauthorized).toEqual(["The console token was refused."]);
  expect(log.rosters).toHaveLength(1);
  expect(log.fails).toEqual([]);
});

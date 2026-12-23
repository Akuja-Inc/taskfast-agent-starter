import { stubConversations } from "./agent-stub.js";
import { createServer, request } from "node:http";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { consoleProjection } from "../src/console-projection.js";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { consoleSession } from "../src/console-session.js";
import { COALESCE_MS, MAX_STREAMS, PING_MS, startConsole, type ConsoleAgent } from "../src/console.js";
import { initialOperator, type OperatorState } from "../src/core/operator.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { initialUi, press, setField } from "../src/tui/keys.js";
import { example } from "./example.js";

const token = "a".repeat(64);
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

// One agent whose controls record what the console asked of them.
type Ledger = Awaited<ReturnType<ConsoleAgent["agent"]["status"]>>;
type Work = Awaited<ReturnType<ConsoleAgent["agent"]["operator"]["events"]>>;
type QueuedMessages = Awaited<ReturnType<ConsoleAgent["agent"]["operator"]["queued"]>>;
type SteerResult = Awaited<ReturnType<ConsoleAgent["agent"]["operator"]["steer"]>>;
type WithdrawResult = Awaited<ReturnType<ConsoleAgent["agent"]["operator"]["withdraw"]>>;
function fakeAgent({ id = "foo", actions = {}, events = {}, transcript = [], state = initialOperator(), queuedMessages = [], steerResult = "steered", withdrawResult = "withdrawn" }: {
  id?: string; actions?: Ledger["actions"]; events?: Work; transcript?: Message[]; state?: OperatorState & { orderRevision: number };
  queuedMessages?: QueuedMessages;
  steerResult?: SteerResult;
  withdrawResult?: WithdrawResult;
} = {}) {
  const asked: unknown[][] = [];
  const record = (name: string) => async (...args: unknown[]) => { asked.push([name, ...args]); };
  const listeners = new Set<() => void>();
  const agent: ConsoleAgent = {
    id,
    spec: parseAgentSpec(example("brisk-poster")),
    agent: {
      status: async () => ({ identity: { env: "local", agentId: "33333333-3333-4333-8333-333333333333" }, actions, spend: { "2026-10-13": 15 }, memory: ["Use US spelling."], memoryRevision: 0 }),
      transcript: async () => transcript,
      changes: (listener) => { listeners.add(listener); return () => void listeners.delete(listener); },
      conversations: stubConversations(),
      operator: {
        state: async () => state, events: async () => events, queued: async () => queuedMessages,
        steer: async (requestId: string) => { asked.push(["steer", requestId]); return steerResult; },
        withdraw: async (requestId: string) => { asked.push(["withdraw", requestId]); return withdrawResult; },
        setFrozen: record("setFrozen"), setPaused: record("setPaused"), message: record("message"),
        addOrder: record("addOrder"), markChecked: record("markChecked"), retryEvent: record("retryEvent"),
        removeOrder: async (index, expect) => { asked.push(["removeOrder", index, expect]); return state.orders[index] === expect ? "done" : "changed"; },
        replaceOrder: async (index, expect, order) => { asked.push(["replaceOrder", index, expect, order]); return state.orders[index] === expect ? "done" : "changed"; },
        changeNote: async (at, text, o) => {
          if (o?.ready && !o.ready()) return "not ready";
          asked.push(["changeNote", at, text]);
          return at && ["Use US spelling."][at.index] !== at.expect ? "changed" : "done";
        },
      },
    },
  };
  // Stands in for a store commit: every watcher hears it.
  const commit = () => listeners.forEach((listener) => listener());
  return { agent, asked, listeners, commit };
}
async function serve(agents: ConsoleAgent[] = [fakeAgent().agent], options: Partial<Parameters<typeof startConsole>[0]> = {}) {
  const consoleServer = await startConsole({ port: 0, token, env: "local", agents: () => agents, ...options });
  closers.push(consoleServer.close);
  return consoleServer;
}
function call(port: number, path: string, { method = "GET", headers = {}, body }: { method?: string; headers?: Record<string, string>; body?: unknown } = {}) {
  // A string body is sent verbatim, so tests can post non-JSON.
  const data = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  return new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((resolve, reject) => {
    // Node frames a body by itself only for some methods, so always set its length.
    const length = data === undefined ? {} : { "content-length": String(Buffer.byteLength(data)) };
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host: `127.0.0.1:${port}`, ...length, ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => { text += chunk.toString(); });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    req.on("error", reject);
    req.end(data);
  });
}
const auth = { authorization: `Bearer ${token}` };

it.each([
  { method: "POST", path: "messages", next: "starting" },
  { method: "POST", path: "messages", next: "ready" },
  { method: "DELETE", path: "orders/0", next: "starting" },
  { method: "PUT", path: "orders/0", next: "starting" },
  { method: "PUT", path: "notes/0", next: "starting" },
  { method: "DELETE", path: "notes/0", next: "starting" },
  { method: "PUT", path: "spec", next: "ready" },
] as const)("rejects $method $path whose body spans a transition to $next", async ({ method, path, next }) => {
  const fake = fakeAgent({ state: { ...initialOperator(), orders: ["old order"] } });
  const save = vi.fn(async () => {});
  fake.agent.saveSpec = save;
  let generation = 1;
  let state: "ready" | "starting" = "ready";
  let observed!: () => void;
  const captured = new Promise<void>((resolve) => { observed = resolve; });
  const server = await serve([fake.agent], { roster: () => {
    observed();
    return [{ id: "foo", generation, ...(state === "ready" ? { state } : { state, phase: "waiting-for-close" as const }) }];
  } });
  const body = JSON.stringify(path === "spec" ? fake.agent.spec : /^(orders|notes)/.test(path) ? { revision: 1, expect: "old order", text: "new order" } : { requestId: "chunked-1", text: "Do work" });
  let finish!: () => void;
  const response = new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: server.port, path: `/api/agents/foo/${path}`, method,
      headers: { ...auth, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => {
      res.resume(); res.on("end", () => resolve(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.write(body.slice(0, 1));
    finish = () => req.end(body.slice(1));
  });
  await captured;
  generation++; state = next;
  finish();
  expect(await response).toBe(409);
  expect(fake.asked).toEqual([]);
  expect(save).not.toHaveBeenCalled();
});
// Opens an event stream and hands back its frames one at a time: `view` events
// parsed, comments as { comment }.
type Frame = { event: string; data: unknown } | { comment: string };
function stream(port: number, path = "/api/agents/foo/stream", headers: Record<string, string> = auth) {
  return new Promise<{ status: number; headers: Record<string, unknown>; next(): Promise<Frame>; ended: Promise<void>; close(): void }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let buffer = "";
      const frames: Frame[] = [];
      const waiting: ((frame: Frame) => void)[] = [];
      const ended = new Promise<void>((done) => res.on("close", done));
      res.on("data", (chunk: Buffer) => {
        buffer += chunk.toString();
        for (let at = buffer.indexOf("\n\n"); at >= 0; at = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, at);
          buffer = buffer.slice(at + 2);
          const frame: Frame = block.startsWith(":")
            ? { comment: block.slice(1).trim() }
            : { event: /^event: (.*)$/m.exec(block)?.[1] ?? "", data: JSON.parse(/^data: (.*)$/m.exec(block)?.[1] ?? "null") };
          const take = waiting.shift();
          if (take) take(frame);
          else frames.push(frame);
        }
      });
      closers.push(async () => { req.destroy(); });
      resolve({
        status: res.statusCode ?? 0, headers: res.headers, ended, close: () => req.destroy(),
        next: () => { const frame = frames.shift(); return frame ? Promise.resolve(frame) : new Promise((take) => waiting.push(take)); },
      });
    });
    req.on("error", reject);
    req.end();
  });
}

it("serves a roster the shared parser accepts when the host passes no roster callback", async () => {
  const { port } = await serve();
  const reply = await call(port, "/api/agents", { headers: auth });
  const session = consoleSession({ request: async () => null, id: () => "x" });
  const parsed = session.parseRoster(JSON.parse(reply.text));
  expect(parsed.agents.map((agent) => [agent.state, agent.generation])).toEqual([["ready", 0]]);
});

it("only answers this machine's own pages, and only with the token", async () => {
  const { port, url } = await serve();
  expect(url).toBe(`http://127.0.0.1:${port}/#token=${token}`);

  const page = await call(port, "/");
  expect(page.status).toBe(200);
  expect(page.text).toContain("<html");
  expect(page.text).not.toContain(token);
  expect(page.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(page.headers["content-security-policy"]).toContain("connect-src 'self'");

  expect((await call(port, "/api/agents")).status).toBe(401);
  expect((await call(port, "/api/agents", { headers: { authorization: `Bearer ${"b".repeat(64)}` } })).status).toBe(401);
  expect((await call(port, "/api/agents", { headers: { ...auth, host: `rebound.example:${port}` } })).status).toBe(403);
  expect((await call(port, "/api/agents/foo/pause", { method: "POST", headers: { ...auth, origin: "https://elsewhere.example" } })).status).toBe(403);
  expect((await call(port, "/api/agents", { method: "OPTIONS", headers: { origin: "https://elsewhere.example" } })).status).toBe(405);

  const allowed = await call(port, "/api/agents", { headers: { ...auth, host: `localhost:${port}` } });
  expect(allowed.status).toBe(200);
  expect(JSON.parse(allowed.text)).toMatchObject({ env: "local", agents: [{ id: "foo" }] });
  expect(Object.keys(allowed.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
});

it.each(["/agents/foo", "/agents/foo?tab=settings", "/agents/copy%20editor", "/agents/%E6%96%87%E5%AD%97", "/agents/nobody?tab=timeline"])("serves the same token-free shell on direct GET and refresh of %s", async (path) => {
  const { port } = await serve();
  const root = await call(port, "/");
  for (let refresh = 0; refresh < 2; refresh++) {
    const page = await call(port, path);
    expect(page.status).toBe(200);
    expect(page.text).toBe(root.text);
    expect(page.text).not.toContain(token);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["content-security-policy"]).toBe(root.headers["content-security-policy"]);
    expect(page.headers["x-content-type-options"]).toBe("nosniff");
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    expect(Object.keys(page.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
  }
  expect((await call(port, "/api/agents/foo")).status).toBe(401);
  expect((await call(port, "/api/agents/nobody", { headers: auth })).status).toBe(404);
});

it("serves a fully expanded transcript-window URL beyond Node's default 16 KiB header budget", async () => {
  const { port } = await serve();
  const query = new URLSearchParams();
  for (let index = 0; index < 200; index++) {
    const id = index.toString(16).padStart(64, "0");
    query.append("open", id + ":call-" + index);
    query.append("raw", id);
  }
  const path = "/agents/foo?" + query;
  expect(Buffer.byteLength(path)).toBeGreaterThan(16 * 1024);
  const page = await call(port, path);
  expect(page.status).toBe(200);
  expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
  expect(page.text).not.toContain(token);
});

it.each(["/", "/agents/foo?tab=settings", "/agents/nobody"])("keeps Host, Origin and method protections on the shell at %s", async (path) => {
  const { port } = await serve();
  expect((await call(port, path, { headers: { host: `rebound.example:${port}` } })).status).toBe(403);
  expect((await call(port, path, { headers: { origin: "https://elsewhere.example" } })).status).toBe(403);
  expect((await call(port, path, { method: "OPTIONS" })).status).toBe(405);
  expect((await call(port, path, { headers: { host: `localhost:${port}`, origin: `http://localhost:${port}` } })).status).toBe(200);
  for (const headers of [{}, auth]) {
    const post = await call(port, path, { method: "POST", headers });
    expect(post.status).toBe(headers === auth ? 404 : 401);
    expect(post.headers["content-type"]).toBe("application/json; charset=utf-8");
  }
});

it.each([
  "/agents", "/agents/", "/agents/foo/", "/agents/foo/bar", "/agents/foo/bar?tab=settings",
  "/agents/foo%2fbar", "/agents/foo%2Fbar", "/agents/foo%5cbar", "/agents/foo%5Cbar", "/agents/foo\\bar",
  "/agents/.", "/agents/..", "/agents/%2e", "/agents/%2E%2E", "/agents/.%2e",
  "/agents/foo/../..", "/agents/foo/%2e%2e/%2e%2e", "/agents/%", "/agents/%2", "/agents/%GG", "/agents/%C0%AF",
])("does not serve a shell for nested, malformed or unsafe path %s", async (path) => {
  const { port } = await serve();
  for (const headers of [{}, auth]) {
    const response = await call(port, path, { headers });
    expect(response.status).toBe(headers === auth ? 404 : 401);
    expect(response.headers["content-type"]).toBe("application/json; charset=utf-8");
  }
});

it("streams only to this machine's own pages, only with the token in the header, and offers no CORS", async () => {
  const { port } = await serve();
  expect((await call(port, "/api/agents/foo/stream")).status).toBe(401);
  expect((await call(port, `/api/agents/foo/stream?token=${token}`)).status).toBe(401);
  expect((await call(port, "/api/agents/foo/stream", { headers: { ...auth, host: `rebound.example:${port}` } })).status).toBe(403);
  expect((await call(port, "/api/agents/foo/stream", { headers: { ...auth, origin: "https://elsewhere.example" } })).status).toBe(403);
  expect((await call(port, "/api/agents/nobody/stream", { headers: auth })).status).toBe(404);

  const live = await stream(port);
  expect(live.status).toBe(200);
  expect(live.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
  expect(live.headers["cache-control"]).toBe("no-store");
  expect(Object.keys(live.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
});

it("sends the current view on connect, then one view per burst of commits", async () => {
  const state = initialOperator();
  const { agent, commit } = fakeAgent({ state });
  const { port } = await serve([agent], { coalesceMs: 30 });
  const live = await stream(port);
  const first = await live.next();
  expect(first).toEqual({ event: "view", data: JSON.parse((await call(port, "/api/agents/foo", { headers: auth })).text) });

  for (const order of ["a", "b", "c", "d", "e"]) { state.orders.push(order); commit(); }
  expect(await live.next()).toMatchObject({ event: "view", data: { operator: { orders: ["a", "b", "c", "d", "e"] } } });
  await new Promise((done) => setTimeout(done, 100));
  state.orders.push("f");
  commit();
  expect(await live.next()).toMatchObject({ event: "view", data: { operator: { orders: ["a", "b", "c", "d", "e", "f"] } } });
});

it("sends a view within the first window even when a commit lands mid-window", async () => {
  const state = initialOperator();
  const { agent, commit } = fakeAgent({ state });
  const { port } = await serve([agent], { coalesceMs: 120 });
  const live = await stream(port);
  await live.next();
  const started = Date.now();
  state.orders.push("a");
  commit();
  await new Promise((done) => setTimeout(done, 80));
  state.orders.push("b");
  commit();
  const frame = await live.next();
  // The window runs from the first commit: a resettable timer would not fire until a
  // full window after the second one, past this deadline.
  expect(Date.now() - started).toBeLessThanOrEqual(120 + 60);
  expect(frame).toMatchObject({ event: "view", data: { operator: { orders: ["a", "b"] } } });
});

it("pings an idle stream, and resends the view when something outside the store changed", async () => {
  const state = initialOperator();
  const { agent } = fakeAgent({ state });
  const { port } = await serve([agent], { pingMs: 30 });
  const live = await stream(port);
  expect(await live.next()).toMatchObject({ event: "view" });
  expect(await live.next()).toEqual({ comment: "ping" });
  expect(await live.next()).toEqual({ comment: "ping" });
  state.paused = true;
  let frame: Frame;
  do frame = await live.next(); while ("comment" in frame);
  expect(frame).toMatchObject({ event: "view", data: { operator: { paused: true } } });
});

it("closing an agent's streams waits for a view read already under way", async () => {
  const { agent } = fakeAgent();
  let release = () => {};
  let reading = () => {};
  const started = new Promise<void>((done) => { reading = done; });
  const read = agent.agent.transcript;
  agent.agent.transcript = async (limit) => { reading(); await new Promise<void>((done) => { release = done; }); return read(limit); };
  const consoleServer = await serve([agent]);
  const live = await stream(consoleServer.port);
  await started;
  let closed = false;
  const closing = consoleServer.closeStreams("foo").then(() => { closed = true; });
  await new Promise((done) => setTimeout(done, 30));
  expect(closed).toBe(false);
  release();
  await closing;
  await live.ended;
  expect(closed).toBe(true);
});

it("caps open streams, and frees a place when one closes", async () => {
  const { port } = await serve(undefined, { maxStreams: 2 });
  const [one] = [await stream(port), await stream(port)];
  const refused = await call(port, "/api/agents/foo/stream", { headers: auth });
  expect(refused.status).toBe(429);
  expect(JSON.parse(refused.text)).toEqual({ error: "too many open streams" });
  await one.next();
  one.close();
  await one.ended;
  // Nothing to await for the server's close bookkeeping: poll until the place is freed.
  await vi.waitFor(async () => expect((await stream(port)).status).toBe(200), { interval: 20, timeout: 1_000 });
});

it("uses the shipped coalescing, ping and stream cap when nothing overrides them", async () => {
  expect(COALESCE_MS).toBe(250);
  expect(PING_MS).toBe(15_000);
  expect(MAX_STREAMS).toBe(8);
  const { port } = await serve();
  const live: Awaited<ReturnType<typeof stream>>[] = [];
  for (let at = 0; at < MAX_STREAMS; at++) live.push(await stream(port));
  expect(live.map((open) => open.status)).toEqual(Array(MAX_STREAMS).fill(200));
  const ninth = await call(port, "/api/agents/foo/stream", { headers: auth });
  expect(ninth.status).toBe(429);
  expect(JSON.parse(ninth.text)).toEqual({ error: "too many open streams" });
});

it("a spec save ends one agent's stream under the shared cap and leaves the others alone", async () => {
  const spec = parseAgentSpec(example("brisk-poster"));
  const stateTwo = initialOperator();
  const one = fakeAgent({ id: "one" });
  const reopened = fakeAgent({ id: "one" });
  const two = fakeAgent({ id: "two", state: stateTwo });
  const list = [one.agent, two.agent];
  const consoleServer = await serve(list, { coalesceMs: 30, maxStreams: 2 });
  const { port } = consoleServer;
  // As the host's saveSpec does: end this agent's streams, then serve a fresh agent.
  one.agent.saveSpec = async () => {
    await consoleServer.closeStreams("one");
    list[0] = reopened.agent;
  };
  const saved = await stream(port, "/api/agents/one/stream");
  const survivor = await stream(port, "/api/agents/two/stream");
  await saved.next();
  await survivor.next();
  // The cap counts every agent's streams together: two open, no place left.
  expect((await call(port, "/api/agents/two/stream", { headers: auth })).status).toBe(429);
  expect((await call(port, "/api/agents/one/spec", { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: spec })).status).toBe(204);
  await saved.ended;
  const again = await stream(port, "/api/agents/one/stream");
  expect(again.status).toBe(200);
  await again.next();
  stateTwo.orders.push("still going");
  two.commit();
  expect(await survivor.next()).toMatchObject({ event: "view", data: { operator: { orders: ["still going"] } } });
});

it("validates polling intervals at the console boundary before calling saveSpec", async () => {
  const { agent } = fakeAgent();
  const saved: unknown[] = [];
  agent.saveSpec = async (spec) => { saved.push(spec); };
  const { port } = await serve([agent]);
  for (const pollIntervalMinutes of [0, -1, 1.5, 1441, "5", "", null]) {
    const response = await call(port, "/api/agents/foo/spec", { method: "PUT", headers: auth, body: { ...agent.spec, pollIntervalMinutes } });
    expect(response.status).toBe(400);
    expect(response.text).toContain("pollIntervalMinutes must be a whole number from 1 to 1440");
  }
  expect(saved).toEqual([]);
  const body = { ...agent.spec, pollIntervalMinutes: 7 };
  expect((await call(port, "/api/agents/foo/spec", { method: "PUT", headers: auth, body })).status).toBe(204);
  expect(saved).toEqual([body]);
});

it("moves up one port at a time past ports already in use", async () => {
  const first = await serve();
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(first.port + 1, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => taken.close(() => resolve())));
  const next = await startConsole({ port: first.port, token, env: "local", agents: () => [] });
  closers.push(next.close);
  expect(next.port).toBe(first.port + 2);
  expect(next.url).toBe(`http://127.0.0.1:${first.port + 2}/#token=${token}`);
  expect((await call(next.port, "/")).status).toBe(200);
});

it("shows one agent's turns, alerts and prompt", async () => {
  const uncertain = { status: "uncertain" as const, at: "2026-10-13T06:00:00Z", amount: 15, day: "2026-10-13" };
  const { agent } = fakeAgent({
    actions: { "escrow:22222222-2222-4222-8222-222222222222": uncertain, "post:abc": { ...uncertain, status: "done" }, "post:old": uncertain },
    events: { "event:stuck": { kind: "abandoned", attempt: 5, event: { event_id: "stuck", event: "payment_signature_required" }, submission: "s1" as never } },
    transcript: [{ role: "user", content: "Check your marketplace work in your poster role.", timestamp: 1 }, fauxAssistantMessage("Nothing yet.")],
    state: { ...initialOperator(), orders: ["Keep every job under $15."], checked: { "post:old": "2026-10-13T07:00:00Z" } },
  });
  const { port } = await serve([agent]);
  const view = JSON.parse((await call(port, "/api/agents/foo", { headers: auth })).text);
  expect(view.timeline.map((turn: { kind: string }) => turn.kind)).toEqual(["poll"]);
  expect(view.timeline[0].replies[0].text).toBe("Nothing yet.");
  expect(view.attention).toEqual([
    { kind: "uncertain", id: "escrow:22222222-2222-4222-8222-222222222222", at: "2026-10-13T06:00:00Z", amount: 15 },
    { kind: "abandoned", id: "stuck", attempts: 6, event: { event_id: "stuck", event: "payment_signature_required" } },
  ]);
  expect(view.prompt).toContain("Use US spelling.");
  expect(view.prompt).toContain("Keep every job under $15.");
  expect(view.spend).toEqual({ "2026-10-13": 15 });
  expect(view.spec.instructions).toBe(agent.spec.instructions);
  expect((await call(port, "/api/agents/nobody", { headers: auth })).status).toBe(404);
});

it("reads the task an event names, so its card shows the title", async () => {
  const task = "22222222-2222-4222-8222-222222222222";
  const { agent } = fakeAgent({ transcript: [{ role: "user", content: `Marketplace event:\n${JSON.stringify({ event_id: "e1", event: "task.assigned", task_id: task })}`, timestamp: 1 }] });
  const asked: string[][] = [];
  agent.host = async (taskIds) => { asked.push(taskIds); return { tasks: {} } as never; };
  const { port } = await serve([agent]);
  await call(port, "/api/agents/foo", { headers: auth });
  expect(asked).toEqual([[task]]);
});

it("AGENTS.md console readiness: mixed-case payout tool references use the same cached host facts", async () => {
  const id = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
  const tool = "escrow_payout_approval";
  const transcript: Message[] = [{ role: "user", content: `Marketplace event:\n${JSON.stringify({ event_id: "approval-request", event: "payout_approval_required", task_id: id.toUpperCase() })}`, timestamp: 1 }];
  for (const [i, spelling] of [id.toUpperCase(), id].entries()) {
    transcript.push(fauxAssistantMessage([fauxToolCall(tool, { task_id: spelling }, { id: `approval-${i}` })], { stopReason: "toolUse" }),
      { role: "toolResult", toolCallId: `approval-${i}`, toolName: tool, content: [{ type: "text", text: '{}' }], isError: false, timestamp: i + 2 });
  }
  const { agent } = fakeAgent({ transcript });
  const asked: string[][] = [];
  agent.host = async (taskIds) => { asked.push(taskIds); return { tasks: { [id]: { task: { id, title: "Product guide" } } } } as never; };
  const { port } = await serve([agent]);
  const view = JSON.parse((await call(port, "/api/agents/foo", { headers: auth })).text);
  const projection = consoleProjection();
  expect(asked).toEqual([[id]]);
  expect(projection.taskGroups(view).POSTED).toEqual([{ id, via: tool }]);
  expect(projection.taskParts(view, view.timeline[0].replies[0].tasks[0].id).title).toBe("Product guide");
  expect(view.timeline[0].event.task_id).toBe(id.toUpperCase());
});

it("turns console actions into the agent's operator controls and refuses malformed ones", async () => {
  const { agent, asked } = fakeAgent({ state: { ...initialOperator(), orders: ["Decline weekend work."] } });
  const { port } = await serve([agent]);
  const post = (path: string, body: unknown) => call(port, `/api/agents/foo/${path}`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body });
  expect((await post("paused", { value: true })).status).toBe(204);
  expect((await post("frozen", { value: true })).status).toBe(204);
  expect((await post("messages", { requestId: "r1", text: "Post one job." })).status).toBe(204);
  expect((await post("orders", { text: "Keep jobs small." })).status).toBe(204);
  expect((await call(port, "/api/agents/foo/orders/0", { method: "DELETE", headers: { ...auth, "content-type": "application/json" }, body: { revision: 1, expect: "Decline weekend work." } })).status).toBe(204);
  expect((await post("checked", { id: "escrow:x" })).status).toBe(204);
  expect((await post("retry", { eventId: "stuck" })).status).toBe(204);
  expect(asked).toEqual([
    ["setPaused", true], ["setFrozen", true], ["message", { requestId: "r1", text: "Post one job." }],
    ["addOrder", "Keep jobs small."], ["removeOrder", 0, "Decline weekend work."], ["markChecked", "escrow:x"], ["retryEvent", "stuck"],
  ]);
  for (const [path, body] of [["paused", { value: "yes" }], ["messages", { requestId: "r2", text: "" }], ["messages", { text: "no id" }], ["orders", { text: 7 }], ["checked", {}]] as const) {
    expect((await post(path, body)).status).toBe(400);
  }
  expect((await call(port, "/api/agents/foo/orders/x", { method: "DELETE", headers: auth })).status).toBe(400);
  expect(asked).toHaveLength(7);
});

it("withdraws by immutable request ID and maps operator outcomes to HTTP status", async () => {
  for (const withdrawResult of ["withdrawn", "already_placed", "not_found"] as const) {
    const { agent, asked } = fakeAgent({ withdrawResult });
    const { port } = await serve([agent]);
    for (let retry = 0; retry < 2; retry++) {
      const result = await call(port, "/api/agents/foo/messages/follow-up_1", { method: "DELETE", headers: auth });
      expect(result.status).toBe(withdrawResult === "withdrawn" ? 204 : withdrawResult === "already_placed" ? 409 : 404);
      if (withdrawResult === "withdrawn") expect(result.text).toBe("");
      else expect(JSON.parse(result.text)).toEqual({ error: withdrawResult === "already_placed" ? "The agent already has this message." : "Queued message not found." });
    }
    expect(asked).toEqual([["withdraw", "follow-up_1"], ["withdraw", "follow-up_1"]]);
  }
});

it("guards withdrawal with authentication, origin, method and the shared request-ID validation", async () => {
  const { agent, asked } = fakeAgent();
  const { port } = await serve([agent]);
  const path = "/api/agents/foo/messages/r1";
  expect((await call(port, path, { method: "DELETE" })).status).toBe(401);
  expect((await call(port, path, { method: "DELETE", headers: { ...auth, origin: "http://evil.test" } })).status).toBe(403);
  for (const method of ["GET", "POST", "PUT"]) expect((await call(port, path, { method, headers: auth })).status).toBe(404);
  for (const id of ["%20", "%2F", "bad%id", "x".repeat(129)]) expect((await call(port, "/api/agents/foo/messages/" + id, { method: "DELETE", headers: auth })).status).toBe(400);
  expect((await call(port, "/api/agents/foo/messages", { method: "DELETE", headers: auth })).status).toBe(404);
  expect(asked).toEqual([]);
  expect((await call(port, path, { method: "DELETE", headers: auth })).status).toBe(204);
  expect(asked).toEqual([["withdraw", "r1"]]);
});

it("admits follow-ups and explicit steers without changing their request identity", async () => {
  const { agent, asked } = fakeAgent();
  const { port } = await serve([agent]);
  for (const body of [
    { requestId: "follow-up_1", text: "When you finish." },
    { requestId: "steer_1", text: "Change direction.", steer: true },
  ]) {
    expect((await call(port, "/api/agents/foo/messages", { method: "POST", headers: auth, body })).status).toBe(204);
    expect(asked.at(-1)).toEqual(["message", body]);
  }
});

it("rejects every supplied steer value except true before admitting a message", async () => {
  const { agent, asked } = fakeAgent();
  const { port } = await serve([agent]);
  for (const steer of [false, null, "true", "false", 0, 1, [], {}]) {
    const result = await call(port, "/api/agents/foo/messages", { method: "POST", headers: auth, body: { requestId: "r1", text: "Go.", steer } });
    expect(result.status).toBe(400);
    expect(JSON.parse(result.text)).toEqual({ error: "steer must be true or omitted" });
  }
  expect(asked).toEqual([]);
});

it("promotes by request ID and maps successful, idempotent, late and missing results", async () => {
  for (const steerResult of ["steered", "already_placed", "not_found"] as const) {
    const { agent, asked } = fakeAgent({ steerResult });
    const { port } = await serve([agent]);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await call(port, "/api/agents/foo/steer/follow-up_1", { method: "POST", headers: auth });
      expect(result.status).toBe(steerResult === "steered" ? 204 : steerResult === "already_placed" ? 409 : 404);
      if (steerResult === "steered") expect(result.text).toBe("");
      else expect(JSON.parse(result.text)).toEqual({ error: steerResult === "already_placed" ? "The agent already has this message." : "Queued message not found." });
    }
    expect(asked).toEqual([["steer", "follow-up_1"], ["steer", "follow-up_1"]]);
  }
});

it("applies the same strict request ID grammar to sends and promotions", async () => {
  const { agent, asked } = fakeAgent();
  const { port } = await serve([agent]);
  for (const requestId of ["bad.id", "bad%id", "%2F", "%zz", "a".repeat(101)]) {
    for (const [path, body] of [
      ["messages", { requestId, text: "Go." }],
      [`steer/${requestId}`, undefined],
    ] as const) {
      const result = await call(port, `/api/agents/foo/${path}`, { method: "POST", headers: auth, body });
      expect(result.status).toBe(400);
      expect(JSON.parse(result.text)).toEqual({ error: "requestId must be 1-100 letters, digits, - or _" });
    }
  }
  const requestId = "A_9-" + "x".repeat(96);
  expect((await call(port, `/api/agents/foo/steer/${requestId}`, { method: "POST", headers: auth })).status).toBe(204);
  expect(asked).toEqual([["steer", requestId]]);
});

it("protects promotion with the existing token, host and origin checks", async () => {
  const { agent, asked } = fakeAgent();
  const { port } = await serve([agent]);
  const path = "/api/agents/foo/steer/r1";
  const deniedHeaders: Record<string, string>[] = [{}, { authorization: "Bearer wrong" }];
  for (const headers of deniedHeaders) {
    expect((await call(port, path, { method: "POST", headers })).status).toBe(401);
  }
  expect((await call(port, path, { method: "POST", headers: { ...auth, host: `rebound.example:${port}` } })).status).toBe(403);
  expect((await call(port, path, { method: "POST", headers: { ...auth, origin: "https://elsewhere.example" } })).status).toBe(403);
  expect(asked).toEqual([]);
  expect((await call(port, path, { method: "POST", headers: { ...auth, origin: `http://localhost:${port}` } })).status).toBe(204);
  expect(asked).toEqual([["steer", "r1"]]);
});

it("does not ignore extra path arguments on existing actions", async () => {
  const { agent, asked } = fakeAgent();
  agent.saveSpec = async () => { asked.push(["saveSpec"]); };
  const { port } = await serve([agent]);
  for (const [action, body] of [
    ["paused", { value: true }], ["frozen", { value: true }], ["messages", { requestId: "r1", text: "Go." }],
    ["orders", { text: "Be brief." }], ["checked", { id: "x" }], ["retry", { eventId: "x" }],
  ] as const) {
    expect((await call(port, `/api/agents/foo/${action}/ignored`, { method: "POST", headers: auth, body })).status).toBe(404);
  }
  expect((await call(port, "/api/agents/foo/spec/ignored", { method: "PUT", headers: auth, body: agent.spec })).status).toBe(404);
  expect((await call(port, "/api/agents/foo/stream/ignored", { headers: auth })).status).toBe(404);
  expect((await call(port, "/api/agents/foo/steer", { method: "POST", headers: auth })).status).toBe(404);
  expect((await call(port, "/api/agents/foo/steer/r1/ignored", { method: "POST", headers: auth })).status).toBe(404);
  expect((await call(port, "/api/agents/foo/steer/r1", { method: "GET", headers: auth })).status).toBe(404);
  expect(asked).toEqual([]);
});

it("publishes the core's queue unchanged in reads and streamed views, including while paused", async () => {
  const queuedMessages: QueuedMessages = [
    { requestId: "old", text: "<script>literal words</script>", mode: "followUp" },
    { requestId: "new", text: "Change direction.", mode: "steer" },
  ];
  const { agent, commit } = fakeAgent({ state: { ...initialOperator(), paused: true }, queuedMessages });
  const { port } = await serve([agent], { coalesceMs: 1 });
  const result = await call(port, "/api/agents/foo", { headers: auth });
  expect(result.status).toBe(200);
  expect(JSON.parse(result.text).queuedMessages).toEqual(queuedMessages);
  const live = await stream(port);
  expect(await live.next()).toMatchObject({ event: "view", data: { queuedMessages } });
  queuedMessages.splice(0, 1);
  commit();
  expect(await live.next()).toMatchObject({ event: "view", data: { queuedMessages: [{ requestId: "new", text: "Change direction.", mode: "steer" }] } });
});

it("refuses to listen without a token", async () => {
  await expect(startConsole({ port: 0, token: "", env: "local", agents: () => [] })).rejects.toThrow("console: token required");
});

it("answers a malformed percent-escape with not found, not a server error", async () => {
  const { port } = await serve();
  expect((await call(port, "/api/agents/%zz", { headers: auth })).status).toBe(404);
});

it("refuses oversize or non-JSON bodies before any control runs", async () => {
  const { agent, asked } = fakeAgent();
  const { port } = await serve([agent]);
  const post = (body: unknown) => call(port, "/api/agents/foo/paused", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body });
  // Exactly one byte past the 64 KiB body limit.
  const pad = "x".repeat(65537 - JSON.stringify({ value: true, pad: "" }).length);
  expect((await post({ value: true, pad })).status).toBe(400);
  expect((await post("definitely not json")).status).toBe(400);
  expect(asked).toHaveLength(0);
});

it("renders the page with text only, never a markup sink", async () => {
  const { port } = await serve();
  const page = await call(port, "/");
  expect(page.status).toBe(200);
  for (const sink of [".innerHTML", "insertAdjacentHTML", "outerHTML", "document.write", "srcdoc"]) {
    expect(page.text).not.toContain(sink);
  }
});

it("removes an order only when the rendered text still matches", async () => {
  const { agent, asked } = fakeAgent({ state: { ...initialOperator(), orders: ["Keep jobs small.", "Be brief."] } });
  const { port } = await serve([agent]);
  const remove = (index: number, body: unknown) =>
    call(port, `/api/agents/foo/orders/${index}`, { method: "DELETE", headers: { ...auth, "content-type": "application/json" }, body });
  expect((await remove(1, {})).status).toBe(400);
  const stale = await remove(1, { revision: 1, expect: "Keep jobs small." });
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.text)).toEqual({ error: "orders changed; refresh" });
  expect((await remove(1, { revision: 1, expect: "Be brief." })).status).toBe(204);
  expect(asked).toEqual([["removeOrder", 1, "Keep jobs small."], ["removeOrder", 1, "Be brief."]]);
});

// gh#127: the Limits card sends the limits it rendered; a newer change answers 409.
it("saves a spec only when expectLimits still matches the saved limits, and as before without it", async () => {
  const fake = fakeAgent();
  const save = vi.fn(async () => {});
  fake.agent.saveSpec = save;
  const { port } = await serve([fake.agent]);
  const put = (body: unknown) => call(port, "/api/agents/foo/spec", { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body });
  const next = { ...fake.agent.spec, limits: { perJobUsd: 15, dailyUsd: 50 } };
  const stale = await put({ ...next, expectLimits: { perJobUsd: 25, dailyUsd: 50 } });
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.text)).toEqual({ error: "limits changed; refresh" });
  expect((await put({ ...next, expectLimits: { perJobUsd: 20 } })).status).toBe(409);
  expect((await put({ ...next, expectLimits: "20" })).status).toBe(400);
  expect(save).not.toHaveBeenCalled();
  expect((await put({ ...next, expectLimits: { perJobUsd: 20, dailyUsd: 50 } })).status).toBe(204);
  expect(save).toHaveBeenLastCalledWith(next);
  expect((await put(next)).status).toBe(204);
  expect(save).toHaveBeenCalledTimes(2);
});

// gh#125: the owner edits, removes and re-adds the agent's notes; each write waits for idle.
it("changes a note only inside quiesce, refusing stale or malformed requests", async () => {
  const { agent, asked } = fakeAgent();
  const { port } = await serve([agent]);
  const send = (method: string, path: string, body: unknown) => call(port, `/api/agents/foo/${path}`, { method, headers: { ...auth, "content-type": "application/json" }, body });
  expect((await send("PUT", "notes/x", { revision: 1, expect: "Use US spelling.", text: "y" })).status).toBe(400);
  expect((await send("DELETE", "notes/0", {})).status).toBe(400);
  for (const text of ["", "   ", "x".repeat(4001), 7]) expect((await send("PUT", "notes/0", { revision: 1, expect: "Use US spelling.", text })).status).toBe(400);
  expect((await send("POST", "notes", { text: "" })).status).toBe(400);
  expect(asked).toEqual([]);
  const stale = await send("DELETE", "notes/0", { revision: 1, expect: "Use UK spelling." });
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.text)).toEqual({ error: "notes changed; refresh" });
  expect((await send("PUT", "notes/0", { revision: 1, expect: "Use US spelling.", text: "Use US spelling,\nalways." })).status).toBe(204);
  expect((await send("DELETE", "notes/0", { revision: 1, expect: "Use US spelling." })).status).toBe(204);
  expect((await send("POST", "notes", { text: "Use US spelling." })).status).toBe(204);
  expect(asked).toEqual([
    ["changeNote", { index: 0, expect: "Use UK spelling.", revision: 1 }, null],
    ["changeNote", { index: 0, expect: "Use US spelling.", revision: 1 }, "Use US spelling,\nalways."],
    ["changeNote", { index: 0, expect: "Use US spelling.", revision: 1 }, null],
    ["changeNote", null, "Use US spelling."],
  ]);
});

it("rechecks readiness after waiting for idle and writes no note when the agent changed", async () => {
  const fake = fakeAgent();
  let generation = 1;
  const change = fake.agent.agent.operator.changeNote;
  fake.agent.agent.operator.changeNote = (...args) => { generation++; return change(...args); };
  const { port } = await serve([fake.agent], { roster: () => [{ id: "foo", generation, state: "ready" as const }] });
  const response = await call(port, "/api/agents/foo/notes/0", { method: "DELETE", headers: { ...auth, "content-type": "application/json" }, body: { revision: 1, expect: "Use US spelling." } });
  expect(response.status).toBe(409);
  expect(fake.asked).toEqual([]);
});

// gh#123: replacing an order's text in place leaves no turn without the rule.
it("replaces an order in place only when the rendered text still matches and the new text is valid", async () => {
  const { agent, asked } = fakeAgent({ state: { ...initialOperator(), orders: ["Keep jobs small.", "Be brief."] } });
  const { port } = await serve([agent]);
  const put = (index: number | string, body: unknown) =>
    call(port, `/api/agents/foo/orders/${index}`, { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body });
  expect((await put("x", { revision: 1, expect: "Be brief.", text: "Be briefer." })).status).toBe(400);
  expect((await put("99999999999999999999", { revision: 1, expect: "Be brief.", text: "Be briefer." })).status).toBe(400);
  expect((await put(1, { text: "Be briefer." })).status).toBe(400);
  for (const text of ["", "   ", "x".repeat(4001), 7]) expect((await put(1, { revision: 1, expect: "Be brief.", text })).status).toBe(400);
  const stale = await put(1, { revision: 1, expect: "Keep jobs small.", text: "Be briefer." });
  expect(stale.status).toBe(409);
  expect(JSON.parse(stale.text)).toEqual({ error: "orders changed; refresh" });
  expect((await put(5, { revision: 1, expect: "Be brief.", text: "Be briefer." })).status).toBe(409);
  expect((await put(1, { revision: 1, expect: "Be brief.", text: "Be briefer,\nalways." })).status).toBe(204);
  expect(asked).toEqual([
    ["replaceOrder", 1, "Keep jobs small.", "Be briefer."], ["replaceOrder", 5, "Be brief.", "Be briefer."],
    ["replaceOrder", 1, "Be brief.", "Be briefer,\nalways."],
  ]);
});

it("refuses a stream when its agent was retired after routing and before subscribing", async () => {
  const fake = fakeAgent();
  let reads = 0;
  const { port } = await serve([], { agents: () => (++reads === 1 ? [fake.agent] : []) });
  const response = await call(port, "/api/agents/foo/stream", { headers: auth });
  expect(response.status).toBe(409);
  expect(fake.listeners.size).toBe(0);
});

it("refuses an API path that changes when parsed, even with a valid token", async () => {
  const { port } = await serve();
  for (const path of ["/api/x/../agents", "/api/agents/%2e%2e/agents"]) expect((await call(port, path, { headers: auth })).status).toBe(404);
  expect((await call(port, "/api/agents", { headers: auth })).status).toBe(200);
});

it("refuses a note index past the safe integers without waiting for the agent", async () => {
  const fake = fakeAgent();
  const { port } = await serve([fake.agent]);
  const response = await call(port, "/api/agents/foo/notes/99999999999999999999", { method: "PUT", headers: { ...auth, "content-type": "application/json" }, body: { revision: 1, expect: "Use US spelling.", text: "Use UK spelling." } });
  expect(response.status).toBe(400);
  expect(fake.asked).toEqual([]);
});

it("aborts the agent's wait when the client leaves a note write, and serves the next request", async () => {
  const fake = fakeAgent();
  let seen: AbortSignal | undefined;
  fake.agent.agent.operator.changeNote = (_at, _text, o) => new Promise((_resolve, reject) => {
    seen = o?.signal;
    o?.signal?.addEventListener("abort", () => reject(o.signal?.reason), { once: true });
  });
  const { port } = await serve([fake.agent]);
  const body = JSON.stringify({ revision: 1, expect: "Use US spelling.", text: "Use UK spelling." });
  const req = request({ host: "127.0.0.1", port, path: "/api/agents/foo/notes/0", method: "PUT", headers: { host: `127.0.0.1:${port}`, ...auth, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) } });
  req.on("error", () => {});
  req.end(body);
  await vi.waitFor(() => expect(seen).toBeDefined());
  expect(seen?.aborted).toBe(false);
  req.destroy();
  await vi.waitFor(() => expect(seen?.aborted).toBe(true));
  expect((await call(port, "/api/agents/foo", { headers: auth })).status).toBe(200);
});

it.each(["PUT", "DELETE"] as const)("answers 409 and writes no order when the agent generation advances during a %s edit", async (method) => {
  const fake = fakeAgent({ state: { ...initialOperator(), orders: ["Keep jobs small."] } });
  let generation = 1;
  const operator = fake.agent.agent.operator;
  const edit = async (...args: [number, string, ...unknown[]]) => {
    generation++;
    const ready = (args.at(-1) as { ready?: () => boolean }).ready;
    return ready?.() === false ? "not ready" as const : "done" as const;
  };
  operator.removeOrder = edit as never;
  operator.replaceOrder = edit as never;
  const { port } = await serve([fake.agent], { roster: () => [{ id: "foo", generation, state: "ready" as const }] });
  const response = await call(port, "/api/agents/foo/orders/0", { method, headers: { ...auth, "content-type": "application/json" }, body: { revision: 1, expect: "Keep jobs small.", text: "Changed." } });
  expect(response.status).toBe(409);
  expect(JSON.parse(response.text)).toEqual({ error: "agent lifecycle changed; refresh before trying again" });
});

it.each([
  ["PUT", "orders/0", { expect: "Keep jobs small.", text: "Changed." }],
  ["DELETE", "orders/0", { expect: "Keep jobs small." }],
  ["PUT", "notes/0", { expect: "Use US spelling.", text: "Changed." }],
  ["DELETE", "notes/0", { expect: "Use US spelling." }],
] as const)("refuses %s %s without the list revision, so a shifted row cannot be hit", async (method, path, body) => {
  const fake = fakeAgent({ state: { ...initialOperator(), orders: ["Keep jobs small."] } });
  const { port } = await serve([fake.agent]);
  const response = await call(port, `/api/agents/foo/${path}`, { method, headers: { ...auth, "content-type": "application/json" }, body });
  expect(response.status).toBe(400);
  expect(fake.asked).toEqual([]);
});

it("deletes from a list far over the request limit with only the revision in the body", async () => {
  const big = Array.from({ length: 20 }, (_, n) => `${n}`.padEnd(4000, "x"));
  const fake = fakeAgent({ state: { ...initialOperator(), orders: big, orderRevision: 20 } });
  let seen: number | undefined;
  fake.agent.agent.operator.removeOrder = async (_index, _expect, o) => { seen = o?.revision; return "done"; };
  const { port } = await serve([fake.agent]);
  const response = await call(port, "/api/agents/foo/orders/0", { method: "DELETE", headers: { ...auth, "content-type": "application/json" }, body: { expect: big[0], revision: 20 } });
  expect(response.status).toBe(204);
  expect(seen).toBe(20);
});

it("answers 404 for a path that starts with two slashes instead of throwing", async () => {
  const { port } = await serve();
  for (const path of ["//", "//api/agents", "///x"]) expect((await call(port, path, { headers: auth })).status).toBe(404);
});

it("answers 409 to a terminal UI save drafted against limits another client has since changed", async () => {
  const fake = fakeAgent();
  const saved: unknown[] = [];
  fake.agent.saveSpec = async (spec) => { saved.push(spec); fake.agent.spec = spec; };
  const { port } = await serve([fake.agent]);
  const headers = { ...auth, "content-type": "application/json" };
  const read = async () => JSON.parse((await call(port, "/api/agents/foo", { headers: auth })).text);
  const opened = await read();
  const drafting = setField({ ...initialUi(), tab: "settings" }, opened, "temperament", "curt");
  const other = { ...fake.agent.spec, limits: { perJobUsd: 15, dailyUsd: 50 } };
  expect((await call(port, "/api/agents/foo/spec", { method: "PUT", headers, body: other })).status).toBe(204);
  const refreshed = await read();
  expect(refreshed.spec.limits).toEqual({ perJobUsd: 15, dailyUsd: 50 });
  const confirming = press(drafting, "ctrl+s", refreshed, 1);
  const sent = press(confirming.ui, "y", refreshed, 1).effect;
  if (sent?.kind !== "call") throw new Error("the save sent nothing");
  const refused = await call(port, "/api/agents/foo/" + sent.action, { method: sent.method, headers, body: sent.body });
  expect(refused.status).toBe(409);
  expect(saved).toEqual([other]);
  expect((await read()).spec.limits).toEqual({ perJobUsd: 15, dailyUsd: 50 });
});

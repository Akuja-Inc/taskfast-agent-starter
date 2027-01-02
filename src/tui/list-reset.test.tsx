// A switch to another agent clears the search, so nothing asked or loaded before it may reach the next list.
// Run with `bun run tui:test`.
import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { stubAgent } from "../../test/agent-stub.js";
import { example } from "../../test/example.js";
import { view } from "../console.js";
import { parseAgentSpec } from "../core/spec.js";
import { App } from "./app.js";

const spec = parseAgentSpec(example("brisk-poster"));
const views = { shop: await view("local", { id: "shop", spec, agent: stubAgent() }), other: await view("local", { id: "other", spec, agent: stubAgent() }) };
const page = (doneEarlier: number) => Response.json({ rows: [], counts: { needs: 0, active: 1, doneToday: 0, doneEarlier }, byState: {} });

type Routes = Record<string, () => Response | Promise<Response>>;
const roster = (...ids: string[]) => Response.json({ env: "local", agents: ids.map((id) => ({ id, generation: 1, state: "ready" })) });
const down503 = () => new Response(null, { status: 503 });
const never = () => new Promise<Response>(() => {});
const SHOP = "/api/agents/shop/conversations?section=", OTHER = "/api/agents/other/conversations?section=";

// The host answers exactly the URLs in `routes`, each a GET with no body and only the console token. Any other request
// is recorded, and the case asserts there is none. A 503 stream makes the TUI poll.
async function draw(routes: Routes, start = 1) {
  const asked: string[] = [], unexpected: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch(req) {
    const url = new URL(req.url), path = url.pathname + url.search;
    asked.push(path);
    if (req.method === "GET" && req.body === null && req.headers.get("authorization") === "Bearer test" && req.headers.get("content-type") === null && Object.hasOwn(routes, path)) return routes[path]();
    unexpected.push(`${req.method} ${path}`);
    return Response.json({ error: "unexpected request" }, { status: 500 });
  } });
  const setup = await testRender(() => <App origin={server.url.origin} token="test" start={start} open={() => {}} quit={() => {}} />, { width: 130, height: 40 });
  async function until(seen: (frame: string) => boolean): Promise<string> {
    for (let tries = 0; tries < 200; tries++) {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      if (seen(frame)) return frame;
      await Bun.sleep(25);
    }
    throw new Error(`never drew it:\n${setup.captureCharFrame()}`);
  }
  // Searches the list, waits until `asked` sees the request, and leaves the search box.
  async function search(asked: () => boolean) {
    setup.mockInput.pressKey("/");
    // One pass, so the search box takes the keys that follow.
    await Bun.sleep(50);
    await setup.renderOnce();
    for (const key of "zz") setup.mockInput.pressKey(key);
    await until(asked);
    setup.mockInput.pressEnter();
  }
  return { until, search, asked, unexpected, keys: setup.mockInput, stop: () => { setup.renderer.destroy(); server.stop(true); } };
}

// For a race, the test orders the events itself. The client's timers, the search delay (250 ms), the roster poll (1000 ms),
// the view poll (3000 ms) and the stream retry (5000 ms), run on a clock that only `tick` and `poll` move. Every other timer stays real, the renderer's too. A key
// reaches its handler inside pressKey, and a list request leaves inside the call that causes it, so `sent` is complete
// when that call returns. Bun's fake timers do not work here: they stop the renderer and `until`.
function control() {
  const real = { setTimeout, clearTimeout, setInterval, clearInterval, fetch };
  const timers = new Map<unknown, { due: number; every?: number; run: () => void }>();
  const sent: string[] = [], signals: (AbortSignal | null | undefined)[] = [];
  let now = 0, read = 0, views = 0;
  const hold = (run: () => void, ms: number, every?: number) => { const id = {}; timers.set(id, { due: now + ms, every, run }); return id; };
  const clear = (other: (id: never) => void) => (id: never) => { if (!timers.delete(id)) other(id); };
  Object.assign(globalThis, {
    setTimeout: (run: () => void, ms?: number) => (ms === 250 || ms === 5000 ? hold(run, ms) : real.setTimeout(run, ms)),
    setInterval: (run: () => void, ms?: number) => (ms === 1000 || ms === 3000 ? hold(run, ms, ms) : real.setInterval(run, ms)),
    clearTimeout: clear(real.clearTimeout),
    clearInterval: clear(real.clearInterval),
    fetch: async (input: string, init?: RequestInit) => {
      const url = new URL(input), list = url.pathname.endsWith("/conversations");
      if (list) sent.push(url.pathname + url.search);
      const detail = /^\/api\/agents\/[^/]+$/.test(url.pathname);
      if (detail) { views++; signals.push(init?.signal); }
      const response = await real.fetch(input, init).catch((error: unknown) => { if (detail) views--; throw error; });
      const json = response.json.bind(response);
      response.json = () => json().finally(() => { if (list) read++; else if (detail) views--; });
      return response;
    },
  });
  return {
    sent,
    signals,
    viewsOut: () => views,
    allRead: () => read === sent.length,
    // Moves the clock on and runs what falls due, in time order.
    tick(ms: number) {
      const to = now + ms;
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.due <= to).sort((a, b) => a[1].due - b[1].due)[0];
        if (!next) break;
        const [id, timer] = next;
        now = timer.due;
        if (timer.every) timer.due += timer.every; else timers.delete(id);
        timer.run();
      }
      now = to;
    },
    // Asks for the roster now, without moving the clock, so a waiting search does not come due.
    poll() { for (const timer of [...timers.values()]) if (timer.every === 1000) timer.run(); },
    restore() { Object.assign(globalThis, real); },
  };
}
async function drawHeld(routes: Routes, start?: number) {
  const time = control();
  try {
    const d = await draw(routes, start);
    // Waits until the client has read every list reply, then lets what it does with the last one finish.
    const settled = async () => { await d.until(() => time.allRead()); await new Promise((done) => setImmediate(done)); };
    return { ...d, time, settled, stop: () => { d.stop(); time.restore(); } };
  } catch (error) { time.restore(); throw error; }
}

test("starter#356: a switch with no view on screen keeps no filtered list", async () => {
  const held = new Map<string, (response: Response) => void>();
  const hold = (name: string) => () => new Promise<Response>((resolve) => held.set(name, resolve));
  let down = false, holdFresh = false;
  const d = await draw({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => down ? Response.json({ error: "down" }, { status: 500 }) : Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => holdFresh ? hold("fresh")() : page(14),
    [SHOP + "needs&q=zz"]: hold("needs"),
    [SHOP + "active&q=zz"]: hold("active"),
    // The second agent's view never arrives.
    "/api/agents/other": never,
  });
  try {
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    await d.search(() => held.has("needs") && held.has("active"));
    down = true;
    await d.until((frame) => frame.includes("Can't reach"));
    d.keys.pressKey(">");
    d.keys.pressKey("<");
    holdFresh = true;
    down = false;
    await d.until((frame) => frame.includes("DONE EARLIER") && !frame.includes("Can't reach"));
    held.get("needs")!(page(5));
    // The late reply has time to land; the fresh Active reply is still held.
    await Bun.sleep(200);
    expect(await d.until(() => true)).toContain("DONE EARLIER · search to find");
    await d.until(() => held.has("fresh"));
    held.get("fresh")!(page(14));
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("starter#356: a search is not sent for the agent that replaces the selected one", async () => {
  let dropped = false;
  const d = await draw({
    "/api/agents": () => dropped ? roster("other") : roster("shop", "other"),
    "/api/agents/shop?c=1": () => Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => page(14),
    [SHOP + "needs&q=zz"]: () => page(14),
    [SHOP + "active&q=zz"]: () => page(14),
    "/api/agents/other": () => Response.json(views.other),
    "/api/agents/other/stream": down503,
    [OTHER + "active"]: () => page(14),
  });
  try {
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    await d.search(() => d.asked.includes(SHOP + "needs&q=zz"));
    dropped = true;
    // Any Active request, with or without the search; the exact one is checked below.
    await d.until(() => d.asked.some((path) => path.startsWith(OTHER + "active")));
    await Bun.sleep(200);
    expect(d.unexpected).toEqual([]);
    expect(d.asked).toContain(OTHER + "active");
  } finally { d.stop(); }
}, 30000);

const PAST_SEARCH_DELAY_MS = 400;

async function reopening() {
  let entry: Record<string, unknown> = { generation: 1, state: "ready" };
  let gate: Promise<void> | undefined, from = 0, holding = false, revision = 1;
  const held: (() => void)[] = [];
  const shown = () => Response.json({ ...views.shop, conversations: { ...views.shop.conversations, revision } });
  const d = await draw({
    "/api/agents": async () => { await gate; return Response.json({ env: "local", agents: [{ id: "shop", ...entry }] }); },
    "/api/agents/shop?c=1": () => holding ? new Promise<Response>((resolve) => held.push(() => resolve(shown()))) : shown(),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => page(from ? 15 : 14),
    [SHOP + "needs&q=z"]: () => page(15),
    [SHOP + "active&q=z"]: () => page(15),
  });
  const active = () => d.asked.slice(from).filter((path) => path.startsWith(SHOP + "active"));
  await d.until((frame) => frame.includes("DONE EARLIER · 14"));
  expect(active()).toEqual([SHOP + "active"]);
  return {
    ...d, active,
    async reopen(throughStarting: boolean, whileRosterHeld = async () => {}) {
      let release = () => {};
      const polls = () => d.asked.filter((path) => path === "/api/agents").length, seen = polls();
      gate = new Promise((resolve) => { release = resolve; });
      await d.until(() => polls() > seen);
      await whileRosterHeld();
      from = d.asked.length;
      holding = true;
      if (throughStarting) {
        entry = { generation: 2, state: "starting", phase: "opening" };
        release();
        await d.until((frame) => frame.includes("Agent starting"));
      }
      entry = { generation: 2, state: "ready" };
      release();
      await d.until((frame) => frame.includes("Loading agent") && held.length > 0);
      await Bun.sleep(PAST_SEARCH_DELAY_MS);
    },
    async show(next: number) {
      revision = next;
      holding = false;
      for (const answer of held.splice(0)) answer();
      await d.until((frame) => frame.includes("Conversations · n new"));
      await Bun.sleep(200);
      return d.until(() => true);
    },
  };
}

for (const [through, starting] of [["ready, starting, ready", true], ["ready, ready", false]] as const)
  for (const [kind, revision] of [["the same", 1], ["another", 2]] as const)
    test(`starter#381: ${through} with ${kind} list revision asks for the Active list once, after the fresh view`, async () => {
      const d = await reopening();
      try {
        await d.reopen(starting);
        expect(d.active()).toEqual([]);
        const frame = await d.show(revision);
        expect(d.active()).toEqual([SHOP + "active"]);
        expect(frame).toContain("DONE EARLIER · 15");
        expect(frame).not.toContain("Loading…");
        expect(d.unexpected).toEqual([]);
      } finally { d.stop(); }
    }, 30000);

test("starter#381: a search typed just before a reopening is asked once, after the fresh view", async () => {
  const d = await reopening();
  try {
    await d.reopen(false, async () => {
      d.keys.pressKey("/");
      await Bun.sleep(50);
      await d.until(() => true);
      d.keys.pressKey("z");
      await Bun.sleep(20);
    });
    expect(d.active()).toEqual([]);
    await d.show(1);
    expect(d.active()).toEqual([SHOP + "active&q=z"]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("starter#381: a list revision pushed after a reopening asks for the Active list once more", async () => {
  const d = await reopening();
  try {
    await d.reopen(true);
    await d.show(1);
    await d.show(2);
    await d.until(() => d.active().length > 1);
    await Bun.sleep(400);
    expect(d.active()).toEqual([SHOP + "active", SHOP + "active"]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("gh#362 TUI: Enter pressed again after the last page loaded adds no row twice", async () => {
  const row = (id: number) => ({ id, kind: "operator", title: `Chat ${id}`, state: "idle", createdAt: "2026-01-01T00:00:00.000Z", activityAt: "2026-01-01T00:00:00.000Z" });
  const rows = (ids: number[], next?: string) => Response.json({ rows: ids.map(row), next, counts: { needs: 0, active: 3, doneToday: 0, doneEarlier: 14 }, byState: {} });
  const d = await drawHeld({
    "/api/agents": () => roster("shop"),
    "/api/agents/shop?c=1": () => Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => rows([71, 72], "n1"),
    [SHOP + "active&cursor=n1"]: () => rows([73]),
  });
  const times = (frame: string, text: string) => frame.split(text).length - 1;
  const both = [SHOP + "active", SHOP + "active&cursor=n1"];
  try {
    await d.until((frame) => frame.includes("Chat 72"));
    d.keys.pressKey("l");
    for (let n = 0; n < 3; n++) d.keys.pressKey("j");
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("Chat 73"));
    d.keys.pressEnter();
    // A third request would have left inside that key press.
    expect(d.time.sent).toEqual(both);
    const frame = await d.until(() => true);
    expect(["Chat 71", "Chat 72", "Chat 73"].map((text) => times(frame, text))).toEqual([1, 1, 1]);
    expect(d.asked.filter((path) => path.startsWith(SHOP))).toEqual(both);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// Types a search into the box. Each key is handled inside its own call, so the box takes the next one at once.
function typeSearch(d: { keys: Awaited<ReturnType<typeof draw>>["keys"] }) {
  d.keys.pressKey("/");
  for (const key of "zz") d.keys.pressKey(key);
}
// Leaves the search box. The box keeps the focus until the next render pass, so one runs before the next key.
async function leaveSearch(d: Pick<Awaited<ReturnType<typeof draw>>, "keys" | "until">) {
  d.keys.pressEnter();
  await d.until(() => true);
}
const filtered = [SHOP + "needs&q=zz", SHOP + "active&q=zz"];

test("gh#362 TUI: with one agent, > clears the search box and the search on the list", async () => {
  const d = await drawHeld({
    "/api/agents": () => roster("shop"),
    "/api/agents/shop?c=1": () => Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => page(14),
    [SHOP + "needs&q=zz"]: () => page(5),
    [SHOP + "active&q=zz"]: () => page(5),
  });
  try {
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    typeSearch(d);
    d.time.tick(250);
    await d.settled();
    await d.until((frame) => frame.includes("ACTIVE · matching"));
    await leaveSearch(d);
    d.keys.pressKey(">");
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    d.time.tick(1000);
    expect(d.time.sent).toEqual([SHOP + "active", ...filtered, SHOP + "active"]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("gh#362 TUI: a roster that comes back after a bad reply shows the whole list under the empty search box", async () => {
  let bad = false;
  const d = await drawHeld({
    "/api/agents": () => bad ? Response.json({}) : roster("shop"),
    "/api/agents/shop?c=1": () => Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => page(14),
    [SHOP + "needs&q=zz"]: () => page(5),
    [SHOP + "active&q=zz"]: () => page(5),
  });
  try {
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    typeSearch(d);
    d.time.tick(250);
    await d.settled();
    await leaveSearch(d);
    bad = true;
    d.time.poll();
    await d.until((frame) => frame.includes("Invalid agent roster"));
    bad = false;
    d.time.poll();
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    d.time.tick(1000);
    expect(d.time.sent).toEqual([SHOP + "active", ...filtered, SHOP + "active"]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// The roster's answer for shop: ready, stopped at the same generation, or no row at all.
type Target = "ready" | "stopped" | "missing";
const rosterFor = (state: Target) => Response.json({ env: "local", agents: state === "missing" ? [] : [{ id: "shop", generation: 1, ...(state === "stopped" ? { state, reason: "halted" } : { state }) }] });
// What the screen says once the client has taken that answer.
const GONE = { stopped: "halted", missing: "the host shows no agents" };
const listRow = (id: number, title: string) => ({ id, kind: "operator", title, state: "idle", createdAt: "2026-01-01T00:00:00.000Z", activityAt: "2026-01-01T00:00:00.000Z" });
const listOf = (title: string, next?: string) => Response.json({ rows: [listRow(99, title)], next, counts: { needs: 0, active: 1, doneToday: 0, doneEarlier: 14 }, byState: {} });

for (const gone of ["stopped", "missing"] as const) {
  // A stopped agent keeps the search. With no row left, the terminal has cleared its controls, as before.
  const fresh = gone === "stopped" ? filtered : [SHOP + "active"];

  test(`gh#362 TUI: a search typed just before the roster row is ${gone} is not sent, and one fresh read follows`, async () => {
    let state: Target = "ready", holding = false;
    const held: ((response: Response) => void)[] = [];
    const list = (now: () => Response) => () => holding ? new Promise<Response>((resolve) => held.push(resolve)) : now();
    const d = await drawHeld({
      "/api/agents": () => rosterFor(state),
      "/api/agents/shop?c=1": () => Response.json(views.shop),
      "/api/agents/shop/stream?c=1": down503,
      [SHOP + "active"]: list(() => listOf("OLD ROW", "n1")),
      [SHOP + "active&cursor=n1"]: () => Response.json({ error: "boom" }, { status: 500 }),
      [SHOP + "needs&q=zz"]: list(() => page(5)),
      [SHOP + "active&q=zz"]: list(() => page(5)),
    });
    const before = [SHOP + "active", SHOP + "active&cursor=n1"];
    try {
      // An old row and an old error on screen first, from a page that loaded and a next one that did not.
      await d.until((frame) => frame.includes("OLD ROW"));
      d.keys.pressKey("l");
      for (let n = 0; n < 2; n++) d.keys.pressKey("j");
      d.keys.pressEnter();
      await d.until((frame) => frame.includes("Could not load"));
      typeSearch(d);
      d.time.tick(249);
      state = gone;
      d.time.poll();
      await d.until((frame) => frame.includes(GONE[gone]));
      d.time.tick(2);
      expect(d.time.sent).toEqual(before);
      state = "ready";
      holding = true;
      d.time.poll();
      await d.until((frame) => frame.includes("DONE EARLIER"));
      d.time.tick(1000);
      expect(d.time.sent).toEqual([...before, ...fresh]);
      await d.until(() => held.length === fresh.length);
      const frame = await d.until(() => true);
      expect(frame).not.toContain("OLD ROW");
      expect(frame).not.toContain("Could not load");
      expect(frame).toContain(gone === "stopped" ? "/ zz" : "/ Search jobs");
      for (const reply of held.splice(0)) reply(page(14));
      await d.settled();
      expect(d.time.sent).toEqual([...before, ...fresh]);
      expect(d.unexpected).toEqual([]);
    } finally { d.stop(); }
  }, 30000);

  for (const late of ["reply", "error"] as const) {
    test(`gh#362 TUI: a list ${late} held across a ${gone} row changes nothing`, async () => {
      let state: Target = "ready", holding = false;
      const held: ((response: Response) => void)[] = [];
      const list = () => holding ? new Promise<Response>((resolve) => held.push(resolve)) : page(14);
      const d = await drawHeld({
        "/api/agents": () => rosterFor(state),
        "/api/agents/shop?c=1": () => Response.json(views.shop),
        "/api/agents/shop/stream?c=1": down503,
        [SHOP + "active"]: list,
        [SHOP + "needs&q=zz"]: list,
        [SHOP + "active&q=zz"]: list,
      });
      const before = [SHOP + "active", ...filtered];
      try {
        await d.until((frame) => frame.includes("DONE EARLIER · 14"));
        holding = true;
        typeSearch(d);
        d.time.tick(250);
        await d.until(() => held.length === 2);
        const old = held.splice(0);
        state = gone;
        d.time.poll();
        await d.until((frame) => frame.includes(GONE[gone]));
        for (const reply of old) reply(late === "reply" ? listOf("STALE ROW") : Response.json({ error: "boom" }, { status: 500 }));
        await d.settled();
        // The fresh reads stay held, so whatever the old ones changed is still on screen.
        state = "ready";
        d.time.poll();
        await d.until((frame) => frame.includes("DONE EARLIER"));
        d.time.tick(1000);
        expect(d.time.sent).toEqual([...before, ...fresh]);
        await d.until(() => held.length === fresh.length);
        const frame = await d.until(() => true);
        expect(frame).not.toContain("STALE ROW");
        expect(frame).not.toContain("Could not load");
        for (const reply of held.splice(0)) reply(page(14));
        await d.settled();
        expect(d.unexpected).toEqual([]);
      } finally { d.stop(); }
    }, 30000);
  }
}

// gh#362: the followed conversation. The view poll's reply is held while something ends the interest in it.
const titled = (title: string, id: "shop" | "other" = "shop") => ({ ...views[id], selected: { ...views[id].selected, title } });
const notListed = () => new Response(JSON.stringify({ error: "gone" }), { status: 404, headers: { "x-console-refusal": "no_conversation" } });
const LATE = { view: () => Response.json(titled("STALE CHAT")), error: () => Response.json({ error: "late boom" }, { status: 500 }), "no conversation": notListed };
type Late = keyof typeof LATE;
const LATES = Object.keys(LATE) as Late[];
const lists = { [SHOP + "active"]: () => page(14), [OTHER + "active"]: () => page(7) };
const sse = (title: string) => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(`event: view\ndata: ${JSON.stringify(titled(title))}\n\n`)); } }));
// Shows shop's first chat with its stream down, then holds the next poll's reply.
async function held(rows: () => Response, stream = down503) {
  let holding = false;
  const replies: ((response: Response) => void)[] = [];
  const d = await drawHeld({
    "/api/agents": rows,
    "/api/agents/shop?c=1": () => holding ? new Promise<Response>((resolve) => replies.push(resolve)) : Response.json(titled("FIRST CHAT")),
    "/api/agents/shop/stream?c=1": stream,
    "/api/agents/shop?c=2": () => Response.json(titled("SECOND CHAT")),
    "/api/agents/shop/stream?c=2": down503,
    "/api/agents/other": () => Response.json(titled("OTHER AGENT", "other")),
    "/api/agents/other/stream": down503,
    ...lists,
    [SHOP + "active"]: () => Response.json({ rows: [listRow(2, "PICK ME")], counts: { needs: 0, active: 1, doneToday: 0, doneEarlier: 14 }, byState: {} }),
  });
  await d.until((frame) => frame.includes("FIRST CHAT") && frame.includes("PICK ME") && d.asked.includes("/api/agents/shop/stream?c=1") && d.asked.filter((path) => path === "/api/agents/shop?c=1").length === 2);
  await d.settled();
  holding = true;
  d.time.tick(3000);
  await d.until(() => replies.length === 1);
  holding = false;
  // The late reply has landed once the client read it, or had given the request up, and drew one more pass.
  const land = async (late: Late) => { replies[0](LATE[late]()); await d.until(() => d.time.viewsOut() === 0); await new Promise((done) => setImmediate(done)); return d.until(() => true); };
  return { ...d, land };
}
const ready = (id: string, generation = 1) => ({ id, generation, state: "ready" });
const stopped = { id: "shop", generation: 1, state: "stopped", reason: "halted" };
const ENDS: Record<string, { then: string; rows?: unknown[]; act?: (d: Awaited<ReturnType<typeof held>>) => Promise<unknown> }> = {
  "another conversation": { then: "SECOND CHAT", act: async (d) => { d.keys.pressKey("l"); await d.until(() => true); d.keys.pressKey("j"); d.keys.pressEnter(); } },
  "another agent": { then: "OTHER AGENT", act: async (d) => d.keys.pressKey(">") },
  "a new generation": { then: "FIRST CHAT", rows: [ready("shop", 2), ready("other")] },
  "a stopped agent": { then: "halted", rows: [stopped, ready("other")] },
  "a roster row that is gone": { then: "OTHER AGENT", rows: [ready("other")] },
};
for (const [end, { then, rows: next, act }] of Object.entries(ENDS)) for (const late of LATES) {
  test(`gh#362 TUI: after ${end}, a late ${late} of the conversation left changes nothing`, async () => {
    let rows: unknown[] = [ready("shop"), ready("other")];
    const d = await held(() => Response.json({ env: "local", agents: rows }));
    try {
      if (next) rows = next;
      await act?.(d);
      // A roster poll that is still out makes the client skip the next one, so this asks until the new roster is on screen.
      await d.until((frame) => { if (next) d.time.poll(); return frame.includes(then); });
      if (end === "a new generation") await d.until(() => { d.time.poll(); return d.asked.filter((path) => path === "/api/agents/shop/stream?c=1").length === 2; });
      const frame = await d.land(late);
      expect(frame).toContain(then);
      for (const wrong of ["STALE CHAT", "late boom", "Can't reach", "is not on this agent's list"]) expect(frame).not.toContain(wrong);
      expect(d.unexpected).toEqual([]);
    } finally { d.stop(); }
  }, 30000);
}

for (const late of LATES) {
  test(`gh#362 TUI: once the stream is back, a late ${late} of an earlier poll changes nothing`, async () => {
    let live = false;
    const d = await held(() => roster("shop", "other"), () => live ? sse("LIVE CHAT") : down503());
    try {
      live = true;
      d.time.tick(2000);
      await d.until((frame) => frame.includes("LIVE CHAT"));
      const frame = await d.land(late);
      expect(frame).toContain("LIVE CHAT");
      for (const wrong of ["STALE CHAT", "late boom", "Can't reach", "is not on this agent's list"]) expect(frame).not.toContain(wrong);
      expect(d.unexpected).toEqual([]);
    } finally { d.stop(); }
  }, 30000);
}

test("gh#362 TUI: a conversation one agent does not list is not reported for the agent shown after its roster row goes", async () => {
  let gone = false;
  const d = await drawHeld({
    "/api/agents": () => gone ? roster("other") : roster("shop", "other"),
    "/api/agents/shop?c=99": notListed,
    "/api/agents/shop": () => Response.json(titled("FIRST CHAT")),
    "/api/agents/shop/stream": down503,
    "/api/agents/other": () => Response.json(titled("OTHER AGENT", "other")),
    "/api/agents/other/stream": down503,
    ...lists,
  }, 99);
  try {
    await d.until((frame) => frame.includes("Conversation 99 is not on this agent's list"));
    gone = true;
    d.time.poll();
    await d.until((frame) => frame.includes("DONE EARLIER · 7"));
    const frame = await d.until(() => true);
    expect(frame).toContain("OTHER AGENT");
    expect(frame).not.toContain("is not on this agent's list");
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// The terminal drops its view with a failed read, so a host that starts on a fresh store is shown.
test("gh#362 TUI: after a failed read, a view with a lower order revision is shown", async () => {
  const at = (title: string, orderRevision: number) => Response.json({ ...titled(title), operator: { ...views.shop.operator, orderRevision } });
  let reply = () => at("FIRST CHAT", 5);
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => reply(),
    "/api/agents/shop/stream?c=1": down503,
    ...lists,
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && d.asked.filter((path) => path === "/api/agents/shop?c=1").length === 2);
    await d.settled();
    reply = () => Response.json({ error: "boom" }, { status: 500 });
    d.time.tick(3000);
    await d.until((frame) => frame.includes("Can't reach"));
    reply = () => at("NEW STORE", 0);
    await d.until((frame) => { d.time.tick(3000); return frame.includes("NEW STORE"); });
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// Enter on the conversation already shown reads it again, as a retry the operator can reach from the list.
test("gh#362 TUI: Enter on the shown conversation reads it again", async () => {
  let title = "FIRST CHAT";
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => Response.json(titled(title)),
    "/api/agents/shop/stream?c=1": down503,
    ...lists,
    [SHOP + "active"]: () => Response.json({ rows: [listRow(1, "OPEN ROW")], counts: { needs: 0, active: 1, doneToday: 0, doneEarlier: 14 }, byState: {} }),
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && frame.includes("OPEN ROW") && d.asked.filter((path) => path === "/api/agents/shop?c=1").length === 2);
    await d.settled();
    title = "READ AGAIN";
    d.keys.pressKey("l");
    await d.until(() => true);
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("READ AGAIN"));
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// Enter on the shown row, then another row before that read lands: the terminal must not keep the old conversation up.
test("gh#362 TUI: after Enter reads again, a switch before the reply shows no conversation to send to", async () => {
  let holding = false;
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => holding ? never() : Response.json(titled("FIRST CHAT")),
    "/api/agents/shop/stream?c=1": down503,
    "/api/agents/shop?c=2": never,
    ...lists,
    [SHOP + "active"]: () => Response.json({ rows: [listRow(1, "OPEN ROW"), listRow(2, "PICK ME")], counts: { needs: 0, active: 2, doneToday: 0, doneEarlier: 14 }, byState: {} }),
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && frame.includes("PICK ME") && d.asked.filter((path) => path === "/api/agents/shop?c=1").length === 2);
    await d.settled();
    holding = true;
    d.keys.pressKey("l");
    await d.until(() => true);
    d.keys.pressEnter();
    await d.until(() => d.asked.filter((path) => path === "/api/agents/shop?c=1").length === 3);
    d.keys.pressKey("]");
    await d.until(() => d.asked.includes("/api/agents/shop?c=2"));
    expect(await d.until(() => true)).not.toContain("FIRST CHAT");
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("gh#362 TUI: an older pushed view leaves the read on its way to bring the newer one", async () => {
  const at = (title: string, orderRevision: number) => ({ ...titled(title), operator: { ...views.shop.operator, orderRevision } });
  let holding = false, stale = false;
  const replies: ((response: Response) => void)[] = [];
  const asked = (d: { asked: string[] }) => d.asked.filter((path) => path === "/api/agents/shop?c=1").length;
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => !holding ? Response.json(at("FIRST CHAT", 5)) : replies.length ? never() : new Promise<Response>((resolve) => replies.push(resolve)),
    // The old view, and then the stream ends. The poll that follows shows that the client has taken the push.
    "/api/agents/shop/stream?c=1": () => stale ? new Response(`event: view\ndata: ${JSON.stringify(at("OLD CHAT", 4))}\n\n`) : down503(),
    ...lists,
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && asked(d) === 2);
    await d.settled();
    holding = true;
    d.time.tick(3000);
    await d.until(() => replies.length === 1);
    stale = true;
    d.time.tick(2000);
    await d.until(() => asked(d) === 4);
    replies[0](Response.json(at("NEW CHAT", 6)));
    const frame = await d.until((frame) => frame.includes("NEW CHAT"));
    expect(frame).not.toContain("OLD CHAT");
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// Reads that wait for the test, in the order the client asked.
function heldReads() {
  const replies: ((response: Response) => void)[] = [];
  return { replies, route: () => new Promise<Response>((resolve) => replies.push(resolve)) };
}
const revision = (title: string, orderRevision: number) => Response.json({ ...titled(title), operator: { ...views.shop.operator, orderRevision } });
const firstChat = (d: { asked: string[] }) => d.asked.filter((path) => path === "/api/agents/shop?c=1").length;

test("gh#362 TUI: an older reply to a poll asks nothing at once and leaves the newer view", async () => {
  let holding = false;
  const held = heldReads();
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => holding ? held.route() : revision("FIRST CHAT", 5),
    "/api/agents/shop/stream?c=1": down503,
    ...lists,
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && firstChat(d) === 2);
    await d.settled();
    holding = true;
    d.time.tick(3000);
    d.time.tick(3000);
    await d.until(() => held.replies.length === 2);
    held.replies[0](revision("SIX CHAT", 6));
    await d.until((frame) => frame.includes("SIX CHAT"));
    held.replies[1](revision("STALE CHAT", 5));
    // Both held replies are read. A third read, if the client started one, is still out.
    await d.until(() => d.time.viewsOut() === held.replies.length - 2);
    await new Promise((done) => setImmediate(done));
    const frame = await d.until(() => true);
    expect(firstChat(d)).toBe(4);
    expect(frame).toContain("SIX CHAT");
    d.time.tick(3000);
    await d.until(() => held.replies.length === 3);
    expect(firstChat(d)).toBe(5);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("gh#362 TUI: a switch leaves the read that is out to finish, as before", async () => {
  let holding = false;
  const held = heldReads();
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => holding ? held.route() : Response.json(titled("FIRST CHAT")),
    "/api/agents/shop/stream?c=1": down503,
    "/api/agents/other": () => Response.json(titled("OTHER AGENT", "other")),
    "/api/agents/other/stream": down503,
    ...lists,
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && firstChat(d) === 2);
    await d.settled();
    holding = true;
    d.time.tick(3000);
    await d.until(() => held.replies.length === 1);
    d.keys.pressKey(">");
    await d.until((frame) => frame.includes("OTHER AGENT"));
    expect(d.time.signals.filter((signal) => signal?.aborted)).toEqual([]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("gh#362 TUI: a conversation that a poll finds unlisted stays on screen until the default's view arrives", async () => {
  let gone = false;
  const held = heldReads();
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => gone ? notListed() : Response.json(titled("FIRST CHAT")),
    "/api/agents/shop/stream?c=1": down503,
    "/api/agents/shop": held.route,
    "/api/agents/shop/stream": down503,
    ...lists,
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && firstChat(d) === 2);
    await d.settled();
    gone = true;
    d.time.tick(3000);
    await d.until(() => held.replies.length === 1);
    expect(await d.until(() => true)).toContain("FIRST CHAT");
    held.replies[0](Response.json(titled("DEFAULT CHAT")));
    const frame = await d.until((frame) => frame.includes("is not on this agent's list"));
    expect(frame).not.toContain("FIRST CHAT");
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// An earlier reply that lands after a later one is dropped, even with newer orders. The next poll, 3 s on, draws them.
test("gh#362 TUI: the next poll draws the newer orders that a dropped earlier reply carried", async () => {
  const at = (orderRevision: number, order: string) => Response.json({ ...titled("FIRST CHAT"), operator: { ...views.shop.operator, orderRevision, orders: [order] } });
  let holding = false, current = () => at(5, "ORDER FIVE");
  const held = heldReads();
  const d = await drawHeld({
    "/api/agents": () => roster("shop", "other"),
    "/api/agents/shop?c=1": () => holding ? held.route() : current(),
    "/api/agents/shop/stream?c=1": down503,
    ...lists,
  });
  try {
    await d.until((frame) => frame.includes("FIRST CHAT") && firstChat(d) === 2);
    await d.settled();
    d.keys.pressKey("2");
    await d.until((frame) => frame.includes("1. ORDER FIVE"));
    holding = true;
    d.time.tick(3000);
    d.time.tick(3000);
    await d.until(() => held.replies.length === 2);
    held.replies[1](at(6, "ORDER SIX"));
    await d.until((frame) => frame.includes("1. ORDER SIX"));
    held.replies[0](at(7, "ORDER SEVEN"));
    await d.until(() => d.time.viewsOut() === 0);
    await new Promise((done) => setImmediate(done));
    expect(await d.until(() => true)).toContain("1. ORDER SIX");
    holding = false;
    current = () => at(7, "ORDER SEVEN");
    d.time.tick(3000);
    await d.until((frame) => frame.includes("1. ORDER SEVEN"));
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

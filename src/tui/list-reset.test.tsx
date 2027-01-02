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
async function draw(routes: Routes) {
  const asked: string[] = [], unexpected: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch(req) {
    const url = new URL(req.url), path = url.pathname + url.search;
    asked.push(path);
    if (req.method === "GET" && req.body === null && req.headers.get("authorization") === "Bearer test" && req.headers.get("content-type") === null && Object.hasOwn(routes, path)) return routes[path]();
    unexpected.push(`${req.method} ${path}`);
    return Response.json({ error: "unexpected request" }, { status: 500 });
  } });
  const setup = await testRender(() => <App origin={server.url.origin} token="test" start={1} open={() => {}} quit={() => {}} />, { width: 130, height: 40 });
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
  const d = await draw({
    "/api/agents": () => roster("shop"),
    "/api/agents/shop?c=1": () => Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => rows([71, 72], "n1"),
    [SHOP + "active&cursor=n1"]: () => rows([73]),
  });
  const times = (frame: string, text: string) => frame.split(text).length - 1;
  try {
    await d.until((frame) => frame.includes("Chat 72"));
    d.keys.pressKey("l");
    for (let n = 0; n < 3; n++) d.keys.pressKey("j");
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("Chat 73"));
    d.keys.pressEnter();
    await Bun.sleep(300);
    const frame = await d.until(() => true);
    expect(["Chat 71", "Chat 72", "Chat 73"].map((text) => times(frame, text))).toEqual([1, 1, 1]);
    expect(d.asked.filter((path) => path.startsWith(SHOP))).toEqual([SHOP + "active", SHOP + "active&cursor=n1"]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("gh#362 TUI: with one agent, > clears the search box and the search on the list", async () => {
  const d = await draw({
    "/api/agents": () => roster("shop"),
    "/api/agents/shop?c=1": () => Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => page(14),
    [SHOP + "needs&q=zz"]: () => page(5),
    [SHOP + "active&q=zz"]: () => page(5),
  });
  const lists = () => d.asked.filter((path) => path.startsWith(SHOP));
  try {
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    await d.search(() => lists().length === 3);
    await d.until((frame) => frame.includes("ACTIVE · matching"));
    d.keys.pressKey(">");
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    expect(lists().slice(3)).toEqual([SHOP + "active"]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

test("gh#362 TUI: a roster that comes back after a bad reply shows the whole list under the empty search box", async () => {
  let bad = false;
  const d = await draw({
    "/api/agents": () => bad ? Response.json({}) : roster("shop"),
    "/api/agents/shop?c=1": () => Response.json(views.shop),
    "/api/agents/shop/stream?c=1": down503,
    [SHOP + "active"]: () => page(14),
    [SHOP + "needs&q=zz"]: () => page(5),
    [SHOP + "active&q=zz"]: () => page(5),
  });
  const lists = () => d.asked.filter((path) => path.startsWith(SHOP));
  try {
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    await d.search(() => lists().length === 3);
    bad = true;
    await d.until((frame) => frame.includes("Invalid agent roster"));
    bad = false;
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    expect(lists().slice(3)).toEqual([SHOP + "active"]);
    expect(d.unexpected).toEqual([]);
  } finally { d.stop(); }
}, 30000);

// The roster's answer for shop: ready, stopped at the same generation, or no row at all. `hold` holds the next poll, so
// a test lands the change inside the 250 ms of a search.
function rosterGate() {
  let state: "ready" | "stopped" | "missing" = "ready", waiting: (() => void) | undefined, hold = false;
  const answer = () => Response.json({ env: "local", agents: state === "missing" ? [] : [{ id: "shop", generation: 1, ...(state === "stopped" ? { state, reason: "halted" } : { state }) }] });
  return {
    route: () => hold ? new Promise<Response>((resolve) => { waiting = () => { hold = false; resolve(answer()); }; }) : answer(),
    hold: () => { hold = true; },
    held: () => !!waiting,
    release: (next: typeof state) => { state = next; waiting!(); waiting = undefined; },
    set: (next: typeof state) => { state = next; },
  };
}
// What the screen says once the roster's answer has arrived.
const GONE = { stopped: "halted", missing: "the host shows no agents" };
async function typeSearch(d: Awaited<ReturnType<typeof draw>>) {
  d.keys.pressKey("/");
  await Bun.sleep(50);
  await d.until(() => true);
  for (const key of "zz") d.keys.pressKey(key);
}

for (const gone of ["stopped", "missing"] as const) {
  test(`gh#362 TUI: a search typed just before the roster row is ${gone} is not sent, and one fresh read follows`, async () => {
    const roster = rosterGate();
    const d = await draw({
      "/api/agents": roster.route,
      "/api/agents/shop?c=1": () => Response.json(views.shop),
      "/api/agents/shop/stream?c=1": down503,
      [SHOP + "active"]: () => page(14),
      [SHOP + "needs&q=zz"]: () => page(5),
      [SHOP + "active&q=zz"]: () => page(5),
    });
    const lists = () => d.asked.filter((path) => path.startsWith(SHOP));
    try {
      await d.until((frame) => frame.includes("DONE EARLIER · 14"));
      roster.hold();
      await d.until(() => roster.held());
      await typeSearch(d);
      roster.release(gone);
      await d.until((frame) => frame.includes(GONE[gone]));
      await Bun.sleep(600);
      expect(lists()).toEqual([SHOP + "active"]);
      roster.set("ready");
      await d.until((frame) => frame.includes("DONE EARLIER"));
      await Bun.sleep(1200);
      // A stopped agent keeps the search. With no row left, the terminal has cleared its controls, as before.
      expect(lists().slice(1)).toEqual(gone === "stopped" ? [SHOP + "needs&q=zz", SHOP + "active&q=zz"] : [SHOP + "active"]);
      expect(await d.until(() => true)).toContain(gone === "stopped" ? "/ zz" : "/ Search jobs");
      expect(d.unexpected).toEqual([]);
    } finally { d.stop(); }
  }, 30000);

  for (const late of ["reply", "error"] as const) {
    test(`gh#362 TUI: a list ${late} held across a ${gone} row changes nothing`, async () => {
      const roster = rosterGate(), held: ((response: Response) => void)[] = [];
      let holding = false;
      const list = () => holding ? new Promise<Response>((resolve) => held.push(resolve)) : page(14);
      const d = await draw({
        "/api/agents": roster.route,
        "/api/agents/shop?c=1": () => Response.json(views.shop),
        "/api/agents/shop/stream?c=1": down503,
        [SHOP + "active"]: list,
        [SHOP + "needs&q=zz"]: list,
        [SHOP + "active&q=zz"]: list,
      });
      try {
        await d.until((frame) => frame.includes("DONE EARLIER · 14"));
        holding = true;
        await typeSearch(d);
        await d.until(() => held.length === 2);
        const old = held.splice(0);
        roster.set(gone);
        await d.until((frame) => frame.includes(GONE[gone]));
        const stale = { id: 99, kind: "operator", title: "STALE ROW", state: "idle", createdAt: "2026-01-01T00:00:00.000Z", activityAt: "2026-01-01T00:00:00.000Z" };
        for (const reply of old) reply(late === "reply" ? Response.json({ rows: [stale], counts: { needs: 0, active: 1, doneToday: 0, doneEarlier: 14 }, byState: {} }) : Response.json({ error: "boom" }, { status: 500 }));
        await Bun.sleep(200);
        // The fresh reads stay held, so whatever the old ones changed is still on screen.
        roster.set("ready");
        await d.until((seen) => seen.includes("DONE EARLIER"));
        await Bun.sleep(1200);
        const frame = await d.until(() => true);
        expect(frame).not.toContain("STALE ROW");
        expect(frame).not.toContain("Could not load");
        // One fresh set: needs and active with the kept search, or active alone once the controls were cleared.
        expect(held.length).toBe(gone === "stopped" ? 2 : 1);
        for (const reply of held.splice(0)) reply(page(14));
        expect(d.unexpected).toEqual([]);
      } finally { d.stop(); }
    }, 30000);
  }
}

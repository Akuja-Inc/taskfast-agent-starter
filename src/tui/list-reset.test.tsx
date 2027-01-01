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

// Two agents. `answer` may take any request; the rest read the agent's one conversation. A 503 stream makes the TUI poll.
async function draw(answer: (url: URL) => Response | Promise<Response> | undefined) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch(req) {
    const url = new URL(req.url);
    const taken = answer(url);
    if (taken) return taken;
    if (url.pathname === "/api/agents") return Response.json({ env: "local", agents: ["shop", "other"].map((id) => ({ id, generation: 1, state: "ready" })) });
    if (url.pathname.endsWith("/stream")) return new Response(null, { status: 503 });
    if (url.pathname.endsWith("/conversations")) return page(14);
    return Response.json(url.pathname.endsWith("/other") ? views.other : views.shop);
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
  return { until, search, keys: setup.mockInput, stop: () => { setup.renderer.destroy(); server.stop(true); } };
}

test("starter#356: a switch with no view on screen keeps no filtered list", async () => {
  const held = new Map<string, (response: Response) => void>();
  let down = false, holdFresh = false;
  const d = await draw((url) => {
    if (url.pathname === "/api/agents/other") return new Promise<Response>(() => {});
    if (url.pathname === "/api/agents/shop" && down) return Response.json({ error: "down" }, { status: 500 });
    if (url.pathname !== "/api/agents/shop/conversations") return undefined;
    const name = url.searchParams.has("q") ? url.searchParams.get("section")! : holdFresh ? "fresh" : undefined;
    return name === undefined ? undefined : new Promise<Response>((resolve) => held.set(name, resolve));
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
  } finally { d.stop(); }
}, 30000);

test("starter#356: a search is not sent for the agent that replaces the selected one", async () => {
  let dropped = false;
  const asked: Record<string, string[]> = { shop: [], other: [] };
  const d = await draw((url) => {
    if (url.pathname === "/api/agents" && dropped) return Response.json({ env: "local", agents: [{ id: "other", generation: 1, state: "ready" }] });
    const listed = /^\/api\/agents\/(shop|other)\/conversations$/.exec(url.pathname);
    if (listed) asked[listed[1]].push(url.search);
    return undefined;
  });
  try {
    await d.until((frame) => frame.includes("DONE EARLIER · 14"));
    await d.search(() => asked.shop.some((query) => query.includes("q=zz")));
    dropped = true;
    await d.until(() => asked.other.some((query) => query.includes("section=active")));
    await Bun.sleep(200);
    expect(asked.other).toEqual(["?section=active"]);
  } finally { d.stop(); }
}, 30000);

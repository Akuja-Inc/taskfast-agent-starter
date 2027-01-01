// The terminal UI decides by a refusal's name, against a host whose sentences are its own. Run with `bun run tui:test`.
import { expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { stubAgent } from "../../test/agent-stub.js";
import { example } from "../../test/example.js";
import { view } from "../console.js";
import { parseAgentSpec } from "../core/spec.js";
import { App } from "./app.js";

const spec = parseAgentSpec({ ...example("brisk-poster"), limits: { dailyUsd: 50 } });
const base = await view("local", { id: "shop", spec, agent: stubAgent() });
const refusal = (status: number, error: string, name?: string) => Response.json({ error }, { status, headers: name === undefined ? {} : { "x-console-refusal": name } });

// A host for one agent. `answer` takes the requests a test refuses; the rest read the agent's one conversation.
async function draw(answer: (method: string, path: string) => Response | undefined, start: number) {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    const url = new URL(req.url), path = url.pathname + url.search;
    const refused = answer(req.method, path);
    if (refused) return refused;
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", generation: 1, state: "ready" }] });
    if (url.pathname.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    if (url.pathname.endsWith("/conversations")) return Response.json({ rows: [], counts: {}, byState: {} });
    return Response.json(base);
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
  return { setup, until, keys: setup.mockInput, stop: () => { setup.renderer.destroy(); server.stop(true); } };
}

for (const [label, status, error, name] of [
  ["a named 500", 500, "reworded", "no_conversation"],
  ["an older host's nameless 404", 404, "no conversation 7", undefined],
] as const) {
  test(`${label} for a conversation leads back to the default one`, async () => {
    const d = await draw((_method, path) => path === "/api/agents/shop?c=7" ? refusal(status, error, name) : undefined, 7);
    try { await d.until((frame) => frame.includes("is not on this agent's list")); } finally { d.stop(); }
  }, 30_000);
}

test("a nameless 500 with the same words shows the error and recovers nothing", async () => {
  const d = await draw((_method, path) => path === "/api/agents/shop?c=7" ? refusal(500, "no conversation 7") : undefined, 7);
  try {
    await d.until((frame) => frame.includes("no conversation 7"));
    await Bun.sleep(300);
    await d.setup.renderOnce();
    expect(d.setup.captureCharFrame()).not.toContain("is not on this agent's list");
  } finally { d.stop(); }
}, 30_000);

test("a reworded limits refusal keeps the settings draft and says the limits changed", async () => {
  const d = await draw((method) => method === "PUT" ? refusal(409, "reworded", "limits_changed") : undefined, 1);
  try {
    await d.until((frame) => frame.includes("Timeline"));
    d.keys.pressKey("2");
    d.keys.pressTab();
    await d.until((frame) => frame.includes("agent.json"));
    d.keys.pressEnter();
    await d.until(() => d.setup.renderer.currentFocusedEditor !== null);
    await d.keys.typeText("x");
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("Unsaved changes") && d.setup.renderer.currentFocusedEditor === null);
    d.keys.pressKey("s", { ctrl: true });
    await d.until((frame) => frame.includes("Save agent.json and reopen only this agent?"));
    d.keys.pressKey("y");
    const frame = await d.until((shown) => shown.includes("Limits changed elsewhere"));
    expect(frame).toContain("Unsaved changes");
  } finally { d.stop(); }
}, 30_000);

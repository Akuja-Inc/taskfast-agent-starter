// The terminal UI against a throwaway host (test/fixtures/tui-host.mjs: temporary agent
// folders, real stores, scripted model, fake CLI). Run with `pnpm tui:test`.
import { afterAll, expect, spyOn, test } from "bun:test";
import type { AgentRosterEntry } from "../console-lifecycle.js";
import type { ConsoleView } from "../console.js";
import { spawn } from "node:child_process";
import { testRender } from "@opentui/solid";
import { App } from "./app.js";

const ROOT = new URL("../../", import.meta.url);
const hosts: ReturnType<typeof spawn>[] = [];
afterAll(() => { for (const host of hosts) host.kill("SIGTERM"); });
// Starts one throwaway host; resolves with it and the console link it printed.
async function startHost() {
  const host = spawn("node", [new URL("test/fixtures/tui-host.mjs", ROOT).pathname], { stdio: ["ignore", "pipe", "inherit"] });
  hosts.push(host);
  const link = await new Promise<URL>((resolve, reject) => {
    let out = "";
    host.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const printed = /console: (\S+)/.exec(out);
      if (printed) resolve(new URL(printed[1]));
    });
    host.once("exit", (code) => reject(new Error(`tui-host exited with ${code}`)));
  });
  return { host, link };
}
const { link } = await startHost();
const token = link.hash.slice("#token=".length);

async function draw(width: number, height: number, origin = link.origin, key = token) {
  const opened: string[] = [];
  let quits = 0;
  const setup = await testRender(() => <App origin={origin} token={key} open={(url) => opened.push(url)} quit={() => { quits++; }} />, { width, height });
  // Renders until `seen` holds for the frame; network replies arrive between passes.
  async function until(seen: (frame: string) => boolean): Promise<string> {
    for (let tries = 0; tries < 200; tries++) {
      await setup.renderOnce();
      const frame = setup.captureCharFrame();
      expect(frame).not.toContain(key);
      if (seen(frame)) return frame;
      await Bun.sleep(25);
    }
    throw new Error(`never drew it:\n${setup.captureCharFrame()}`);
  }
  return { setup, until, opened, quits: () => quits, keys: setup.mockInput };
}

test("keeps startup independent, switches without a view, and ignores a late view from another generation", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  let slow: AgentRosterEntry = { id: "slow", role: "worker", generation: 1, state: "starting", phase: "opening" };
  const healthy: AgentRosterEntry = { id: "healthy", role: "worker", generation: 1, state: "ready" };
  const calls: { path: string; body: unknown }[] = [];
  let releaseCancel = () => {}, releaseView = () => {};
  const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
  const viewGate = new Promise<void>((resolve) => { releaseView = resolve; });
  let slowReads = 0, reversed = false;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/agents") return Response.json({ env: "local", agents: reversed ? [healthy, slow] : [slow, healthy] });
    if (path.includes("/startup/")) {
      calls.push({ path, body: await req.json() });
      if (path.endsWith("/cancel")) {
        await cancelGate;
        slow = { id: "slow", generation: 1, state: "stopped", reason: "MCP handshake failed. Fix the server and retry." };
      } else slow = { id: "slow", generation: 2, state: "ready" };
      return Response.json({}, { status: 202 });
    }
    if (path === "/api/agents/slow") { slowReads++; await viewGate; return Response.json({ ...base, id: "OLD VIEW MUST NOT APPEAR" }); }
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    if (path === "/api/agents/healthy") return Response.json({ ...base, id: "healthy" });
    return Response.json({ error: "Not ready" }, { status: 409 });
  } });
  const { setup, until, keys } = await draw(90, 32, server.url.origin);
  try {
    await until((frame) => frame.includes("Agent starting") && frame.includes("x cancel startup"));
    expect(slowReads).toBe(0);
    keys.pressKey("m");
    await until((frame) => frame.includes("Not queued"));
    keys.pressKey("x");
    await until((frame) => frame.includes("Sending startup request"));
    keys.pressKey("x");
    keys.pressKey(">");
    await until((frame) => frame.includes("healthy") && frame.includes("Timeline"));
    expect(calls).toEqual([{ path: "/api/agents/slow/startup/cancel", body: { generation: 1 } }]);
    releaseCancel();
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this local draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("<");
    await until((frame) => frame.includes("Agent stopped") && frame.includes("MCP handshake failed"));
    keys.pressKey("?");
    await until((frame) => frame.includes("Stopped: R retries startup"));
    keys.pressKey("?");
    keys.pressKey("R");
    await until(() => slowReads === 1);
    keys.pressKey(">");
    await until((frame) => frame.includes("healthy") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Keep this local draft."));
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    // An old HTTP completion must not install its follower or redraw the other agent.
    slow = { id: "slow", generation: 3, state: "stopped", reason: "New generation stopped" };
    releaseView();
    reversed = true;
    await Bun.sleep(1200);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("healthy");
    expect(setup.captureCharFrame()).not.toContain("OLD VIEW MUST NOT APPEAR");
    keys.pressKey(">");
    await until((frame) => frame.includes("New generation stopped"));
    expect(calls[1]).toEqual({ path: "/api/agents/slow/startup/retry", body: { generation: 1 } });
  } finally { releaseCancel(); releaseView(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);

test("clears only the accepted agent draft on a late send ACK and keeps newer text", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  await fetch(path + "/paused", { method: "POST", headers, body: JSON.stringify({ value: true }) });
  const fetchReal = globalThis.fetch;
  const sent: { requestId: string }[] = [];
  let release = () => {};
  let admitted = 0, returned = 0;
  const requests = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input) !== path + "/messages" || init?.method !== "POST") return fetchReal(input, init);
    sent.push(JSON.parse(String(init.body)));
    const response = await fetchReal(input, init);
    expect(response.ok).toBe(true);
    const gate = new Promise<void>((resolve) => { release = resolve; });
    admitted++;
    await gate;
    returned++;
    return response;
  }, { preconnect: fetchReal.preconnect }));
  const { setup, until, keys } = await draw(130, 48, other.link.origin, key);
  try {
    await until((frame) => frame.includes("shop") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Accepted text.");
    keys.pressEnter();
    await until(() => admitted === 1);
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey(">");
    await until((frame) => frame.includes("worker") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Other agent draft.");
    release();
    await until(() => returned === 1);
    expect(setup.captureCharFrame()).toContain("Other agent draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("<");
    await until((frame) => frame.includes("shop") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent")); // Accepted draft is gone.
    await keys.typeText("Accepted text.");
    keys.pressEnter();
    await until(() => admitted === 2);
    expect(sent[1].requestId).not.toBe(sent[0].requestId); // The acknowledged attempt is gone too.
    await keys.typeText(" Newer unsent text.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey(">");
    await until((frame) => frame.includes("worker") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Other agent draft."));
    release();
    await until(() => returned === 2);
    expect(setup.captureCharFrame()).toContain("Other agent draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("<");
    await until((frame) => frame.includes("shop") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Accepted text. Newer unsent text."));
  } finally { release(); requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 30_000);

test("draws a live agent and steers it through the console API", async () => {
  // Tall enough that the whole timeline, markdown reply included, stays in view.
  const { setup, until, keys, opened, quits } = await draw(130, 64);
  const timeline = await until((frame) => frame.includes("A new bid arrived"));
  expect(timeline).toContain("DEVELOPMENT · local TaskFast server · no real money");
  expect(timeline).toContain("Needs attention · 2");
  expect(timeline).toContain("UNCERTAIN accept:44444444-4444-4444-8444-444444444444");
  expect(timeline).toContain("DEAD-LETTERED event has no name");
  expect(timeline).toContain("[▸ 4 tool calls · 1 failed · 1 uncertain]");
  expect(timeline).toContain("Edit 12 product photos");
  expect(timeline).toContain("http://localhost:4000/tasks/11111111-1111-4111-8111-111111111111");
  expect(timeline).toContain("Ready to work? yes");
  // The markdown reply draws without its markers; raw HTML and a javascript: link stay text.
  expect(timeline).toContain("A new bid arrived on the copywriting job. I will wait for your check on the");
  expect(timeline).toContain("• The acceptance of bid 44444444 is uncertain and counted as spent");
  expect(timeline).toContain("  • read the task on the task page (https://example.com/tasks/22222222)");
  expect(timeline).toContain("1. Check the bid");
  expect(timeline).toContain("<script>alert(1)</script>");
  expect(timeline).toContain("[x](javascript:alert(1))");
  for (const marker of ["**", "```", "###", "`44444444`"]) expect(timeline).not.toContain(marker);
  // The table draws as padded columns; its pipes and delimiter row never show.
  expect(timeline).toContain("Field");
  expect(timeline).toContain("0.25 USDC");
  for (const pipe of ["| Field |", "| fee |", "| ----- |"]) expect(timeline).not.toContain(pipe);

  // The first reply holds the tool calls: show them, then open its task.
  keys.pressKey("g");
  keys.pressEnter();
  const calls = await until((frame) => frame.includes("[▾ 4 tool calls"));
  expect(calls).toContain("message refused: you are not a party to this task");
  expect(calls).toContain("timed out waiting for the server");
  keys.pressKey("o");
  await until(() => opened.length > 0);
  expect(opened).toEqual(["http://localhost:4000/tasks/11111111-1111-4111-8111-111111111111"]);

  // Pause takes effect at once; freezing asks first.
  keys.pressKey("p");
  await until((frame) => frame.includes("● paused"));
  keys.pressKey("f");
  await until((frame) => frame.includes("Freeze spending?"));
  keys.pressKey("y");
  await until((frame) => frame.includes("SPENDING FROZEN") && frame.includes("● paused"));

  // A message waits while paused, then arrives as a YOU turn once resumed.
  keys.pressKey("m");
  await until((frame) => frame.includes("Your message to the agent"));
  await keys.typeText("Keep every job under $15.");
  keys.pressEnter();
  await until((frame) => frame.includes("Follow-up queued") && frame.includes("1 waiting"));
  keys.pressKey("p");
  await until((frame) => frame.includes("YOU") && frame.includes("Keep every job under $15.") && frame.includes("Understood."));

  // Mark the uncertain acceptance checked: one alert remains.
  keys.pressKey("c");
  await until((frame) => frame.includes("Needs attention · 1"));

  keys.pressKey("2");
  await until((frame) => frame.includes("What the agent reads every turn"));
  keys.pressKey("?");
  await until((frame) => frame.includes("quit the TUI; the agents keep running"));
  keys.pressKey("?");

  // q closes only the TUI: the renderer goes, the host keeps answering.
  keys.pressKey("q");
  for (let tries = 0; quits() === 0 && tries < 100; tries++) await Bun.sleep(20);
  expect(quits()).toBe(1);
  expect(setup.renderer.isDestroyed).toBe(true);
  expect((await fetch(new URL("/api/agents", link), { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
}, 60_000);

test("the focused composer sends steers, queue focus promotes by ID, and Settings still confirms saving", async () => {
  const other = await startHost();
  const headers = { authorization: `Bearer ${other.link.hash.slice("#token=".length)}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  const api = async (action: string, body?: unknown): Promise<ConsoleView> => {
    const response = await fetch(path + action, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? undefined : JSON.stringify(body) });
    expect(response.ok).toBe(true);
    return response.status === 204 ? api("") : await response.json() as ConsoleView;
  };
  const { setup, until, keys } = await draw(130, 48, other.link.origin, other.link.hash.slice("#token=".length));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    keys.pressKey("p");
    await until((frame) => frame.includes("● paused"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Steer from the focused input.");
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Steer queued") && frame.includes("Queued messages · 1"));
    let current = await api("");
    expect(current.queuedMessages).toHaveLength(1);
    expect(current.queuedMessages[0]).toMatchObject({ text: "Steer from the focused input.", mode: "steer" }); // No typed Ctrl+S.

    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("A follow-up to promote.");
    keys.pressEnter();
    await until((frame) => frame.includes("Follow-up queued") && frame.includes("Queued messages · 2"));
    current = await api("");
    const original = current.queuedMessages.find((row) => row.mode === "followUp");
    expect(original).toBeDefined();
    keys.pressTab();
    keys.pressTab();
    keys.pressKey("j");
    keys.pressKey("s");
    await until((frame) => frame.includes("Message set to Steer."));
    current = await api("");
    expect(current.queuedMessages).toHaveLength(2);
    expect(current.queuedMessages.find((row) => row.requestId === original?.requestId)?.mode).toBe("steer");

    // Direct API steering uses the same live queue, even while paused.
    await api("/messages", { requestId: "smoke-direct", text: "Direct API steer.", steer: true });
    await until((frame) => frame.includes("Queued messages · 3"));
    keys.pressKey("p");
    await until((frame) => frame.includes("Queued messages · 0") && frame.includes("Direct API steer."));
    current = await api("");
    expect(current.timeline.filter((turn) => turn.kind === "operator").map((turn) => turn.text)).toEqual([
      "Steer from the focused input.", "A follow-up to promote.", "Direct API steer.",
    ]);

    // Editing the spending limit and Ctrl+S must still be a Settings save, never a message.
    keys.pressKey("2");
    keys.pressTab();
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressKey("a", { ctrl: true }); // Start of the input, not select-all.
    keys.pressKey("k", { ctrl: true }); // Delete to its end.
    await keys.typeText("25");
    keys.pressEnter();
    await until((frame) => frame.includes("Unsaved changes") && setup.renderer.currentFocusedEditor === null);
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Confirm spending change: Per job limit $20.00 → $25.00"));
    keys.pressKey("n");
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Save agent.json and reopen only this agent?"));
    keys.pressKey("y");
    await until((frame) => frame.includes("Saved. Only this agent reopened."));
    current = await api("");
    expect(current.spec.limits?.perJobUsd).toBe(25);
    expect(current.queuedMessages).toHaveLength(0);
  } finally { setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);

test("retries an admitted steer without changing ID or mode, and reports a real late-promotion 404", async () => {
  const other = await startHost();
  const headers = { authorization: `Bearer ${other.link.hash.slice("#token=".length)}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  const { setup, until, keys } = await draw(90, 44, other.link.origin, other.link.hash.slice("#token=".length));
  const fetchReal = globalThis.fetch;
  const sent: unknown[] = [];
  let promotions = 0;
  const requests = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    if (url === path + "/messages" && init?.method === "POST") {
      sent.push(JSON.parse(String(init.body)));
      const response = await fetchReal(input, init);
      if (sent.length === 1) throw new Error("Test dropped admission reply."); // Real admission, lost acknowledgement.
      return response;
    }
    if (url.startsWith(path + "/steer/")) {
      promotions++;
      // The UI selected a visible row, but Pi places it before the handler begins.
      await fetchReal(path + "/paused", { method: "POST", headers, body: JSON.stringify({ value: false }) });
      for (let i = 0; i < 200; i++) {
        const current = await (await fetchReal(path, { headers })).json() as ConsoleView;
        if (!current.queuedMessages.length) break;
        await Bun.sleep(10);
      }
      const response = await fetchReal(input, init);
      expect(response.status).toBe(404);
      return response;
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    keys.pressKey("p");
    await until((frame) => frame.includes("● paused"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this steer and its identity.");
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Test dropped admission reply."));
    // The failed acknowledgement must leave the actual focused input and text intact.
    expect(setup.captureCharFrame()).toContain("Keep this steer and its identity.");
    keys.pressEnter(); // Retry with the other shortcut. It must still be a steer.
    await until((frame) => frame.includes("Steer queued"));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[1]).toMatchObject({ text: "Keep this steer and its identity.", steer: true });
    let current = await (await fetchReal(path, { headers })).json() as ConsoleView;
    expect(current.queuedMessages).toHaveLength(1);

    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("A late selected follow-up.");
    keys.pressEnter();
    await until((frame) => frame.includes("Follow-up queued"));
    expect(sent[2]).not.toHaveProperty("steer");
    expect(setup.captureCharFrame()).not.toContain("Queued messages");
    keys.pressTab();
    keys.pressTab(); // Queue focus opens the sidebar even without pressing i.
    await until((frame) => frame.includes("Queued messages · 2"));
    keys.pressKey("G"); // Select the last row even if the queue loaded after focus.
    await until((frame) => frame.includes("▶ Follow-up"));
    keys.pressKey("s");
    await until((frame) => frame.includes("The agent already has this message."));
    expect(promotions).toBe(1);
    await until((frame) => frame.includes("Queued messages · 0"));
    keys.pressKey("s"); // Stale ID never falls through to a different row or a send.
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("The agent already has this message.");
    expect(promotions).toBe(1);
    current = await (await fetchReal(path, { headers })).json() as ConsoleView;
    expect(current.timeline.filter((turn) => turn.kind === "operator").map((turn) => turn.text)).toEqual([
      "Keep this steer and its identity.", "A late selected follow-up.",
    ]);
  } finally { requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);

test("withdraws queued follow-ups and steers while paused, restores visible focus, and never delivers them on resume", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  const current = async () => await (await fetch(path, { headers })).json() as ConsoleView;
  const post = async (action: string, body: unknown) => {
    expect((await fetch(path + action, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(204);
  };
  const { setup, until, keys } = await draw(130, 48, other.link.origin, key);
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    await post("/paused", { value: true });
    await post("/messages", { requestId: "withdraw-followup", text: "Withdraw this follow-up." });
    await post("/messages", { requestId: "withdraw-steer", text: "Withdraw this steer.", steer: true });
    const queued = await until((frame) => frame.includes("Queued messages · 2") && frame.includes("● paused"));
    expect(queued).toContain("Follow-up · s steer · w withdraw");
    expect(queued).toContain("Steer · w withdraw");
    expect(queued).toContain("Tab queue · s steer · w withdraw");
    keys.pressKey("?");
    await until((frame) => frame.includes("withdraw the selected queued follow-up or steer"));
    keys.pressKey("?");
    keys.pressTab();
    keys.pressTab();
    await until((frame) => frame.includes("▶ Follow-up"));
    keys.pressKey("w");
    const afterFirst = await until((frame) => frame.includes("Message withdrawn.") && frame.includes("Queued messages · 1"));
    expect((await current()).queuedMessages.map((row) => row.requestId)).toEqual(["withdraw-steer"]);
    // If the stream beat the ACK, focus safely returned to Timeline instead.
    if (!afterFirst.includes("▶ Steer")) {
      expect(afterFirst).not.toContain("Selected message left the queue.");
      keys.pressTab(); keys.pressTab();
      await until((frame) => frame.includes("▶ Steer"));
    }
    keys.pressKey("w");
    await until((frame) => frame.includes("Message withdrawn.") && frame.includes("Queued messages · 0"));
    expect((await current()).queuedMessages).toHaveLength(0);

    // Empty-queue success moves focus to the timeline, not a future replacement row.
    await post("/messages", { requestId: "kept-followup", text: "Keep this later follow-up." });
    await until((frame) => frame.includes("Queued messages · 1"));
    keys.pressKey("w");
    await setup.renderOnce();
    expect((await current()).queuedMessages.map((row) => row.requestId)).toEqual(["kept-followup"]);
    expect(setup.captureCharFrame()).not.toContain("▶ Follow-up");
    keys.pressKey("p");
    await until((frame) => frame.includes("Queued messages · 0") && frame.includes("Keep this later follow-up."));
    expect((await current()).timeline.filter((turn) => turn.kind === "operator").map((turn) => turn.text)).toEqual(["Keep this later follow-up."]);
  } finally { setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);

test("keeps narrow queue withdrawal ID-bound through row shifts, pending repeats, and a lost acknowledgement", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  const fetchReal = globalThis.fetch;
  const current = async () => await (await fetchReal(path, { headers })).json() as ConsoleView;
  const post = async (action: string, body: unknown) => {
    expect((await fetchReal(path + action, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(204);
  };
  const { setup, until, keys } = await draw(90, 48, other.link.origin, key);
  let release = () => {};
  const dispatch = new Promise<void>((resolve) => { release = resolve; });
  const deletions: string[] = [];
  const requests = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = String(input);
    if (url.startsWith(path + "/messages/") && init?.method === "DELETE") {
      deletions.push(url);
      expect(init.body).toBeUndefined();
      expect(new Headers(init.headers).has("content-type")).toBe(false);
      await dispatch;
      const response = await fetchReal(input, init);
      expect(response.status).toBe(204);
      throw new Error("Test dropped withdrawal reply.");
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    await post("/paused", { value: true });
    await post("/messages", { requestId: "earlier-row", text: "Earlier row to remove." });
    await post("/messages", { requestId: "chosen-steer", text: "Chosen steer to withdraw.", steer: true });
    await post("/messages", { requestId: "untouched", text: "Do not withdraw the replacement row." });
    await until((frame) => frame.includes("● paused"));
    keys.pressTab();
    keys.pressTab();
    await until((frame) => frame.includes("Queued messages · 3"));
    keys.pressKey("j");
    await until((frame) => frame.includes("▶ Steer"));
    expect((await fetchReal(path + "/messages/earlier-row", { method: "DELETE", headers: { authorization: headers.authorization } })).status).toBe(204);
    await until((frame) => frame.includes("Queued messages · 2") && frame.includes("▶ Steer"));
    keys.pressKey("w");
    await until(() => deletions.length === 1);
    keys.pressKey("w");
    keys.pressKey("w");
    await setup.renderOnce();
    expect(deletions).toEqual([path + "/messages/chosen-steer"]); // Pending guard, not a row-index delete.
    release();
    await until((frame) => frame.includes("Test dropped withdrawal reply.") && frame.includes("Queued messages · 1"));
    expect((await current()).queuedMessages.map((row) => row.requestId)).toEqual(["untouched"]);
    // Even without an ACK, the stream moved focus to the visible timeline.
    expect(setup.captureCharFrame()).not.toContain("Selected message left the queue.");
    keys.pressKey("w");
    await setup.renderOnce();
    expect(deletions).toHaveLength(1); // Never deletes the replacement row.
    expect(setup.captureCharFrame()).toContain("Test dropped withdrawal reply.");
    keys.pressKey("p");
    await until((frame) => frame.includes("Queued messages · 0"));
    const delivered = (await current()).timeline.filter((turn) => turn.kind === "operator").map((turn) => turn.text);
    expect(delivered).toEqual(["Do not withdraw the replacement row."]);
  } finally { release(); requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);

test("a live update that removes the withdrawn row before the reply leaves the next row alone", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  const fetchReal = globalThis.fetch;
  const current = async () => await (await fetchReal(path, { headers })).json() as ConsoleView;
  const post = async (action: string, body: unknown) => { expect((await fetchReal(path + action, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(204); };
  const { setup, until, keys } = await draw(130, 48, other.link.origin, key);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const deletions: string[] = [];
  const requests = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input).startsWith(path + "/messages/") && init?.method === "DELETE") {
      deletions.push(String(input));
      // The host removes the row at once, so the stream shows it gone before this reply returns.
      const response = await fetchReal(input, init);
      await held;
      return response;
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    await post("/paused", { value: true });
    await post("/messages", { requestId: "first-row", text: "First row to withdraw." });
    await post("/messages", { requestId: "second-row", text: "Second row to keep." });
    await until((frame) => frame.includes("● paused"));
    keys.pressTab();
    keys.pressTab();
    await until((frame) => frame.includes("Queued messages · 2"));
    keys.pressKey("w");
    await until((frame) => frame.includes("Queued messages · 1"));
    release();
    await until((frame) => frame.includes("Message withdrawn."));
    keys.pressKey("w");
    await setup.renderOnce();
    expect(deletions).toEqual([path + "/messages/first-row"]);
    expect((await current()).queuedMessages.map((row) => row.requestId)).toEqual(["second-row"]);
  } finally { release(); requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);
test("the last queue notice clears when the next withdrawal starts", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  const fetchReal = globalThis.fetch;
  const current = async () => await (await fetchReal(path, { headers })).json() as ConsoleView;
  const post = async (action: string, body: unknown) => { expect((await fetchReal(path + action, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(204); };
  const { setup, until, keys } = await draw(130, 48, other.link.origin, key);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const deletions: string[] = [];
  const requests = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input).startsWith(path + "/messages/") && init?.method === "DELETE") {
      deletions.push(String(input));
      if (deletions.length > 1) await held;
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    await post("/paused", { value: true });
    await post("/messages", { requestId: "first-row", text: "First row to withdraw." });
    await post("/messages", { requestId: "second-row", text: "Second row to keep." });
    await until((frame) => frame.includes("● paused"));
    keys.pressTab();
    keys.pressTab();
    await until((frame) => frame.includes("Queued messages · 2"));
    keys.pressKey("w");
    await until((frame) => frame.includes("Message withdrawn."));
    await until((frame) => frame.includes("Queued messages \u00b7 1"));
    if (!setup.captureCharFrame().includes("\u25b6 Follow-up")) {
      keys.pressTab();
      keys.pressTab();
      await until((frame) => frame.includes("\u25b6 Follow-up"));
    }
    keys.pressKey("w");
    await until(() => deletions.length === 2);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Message withdrawn.");
    release();
    await until((frame) => frame.includes("Message withdrawn."));
  } finally { release(); requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);
test("an invalid agent list stops actions and discards the unsent draft", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  const bad = { env: "local", agents: [{ id: "shop", role: "poster", generation: 2, state: "stopped", reason: "held" }, { id: "x", state: "ready" }] };
  let roster: unknown = good;
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "POST") { posts.push(path); return new Response(null, { status: 204 }); }
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    roster = bad;
    await until((frame) => frame.includes("Invalid agent"));
    expect(setup.captureCharFrame()).not.toContain("A new bid arrived");
    keys.pressKey("m");
    await until((frame) => frame.includes("Not queued"));
    expect(posts).toEqual([]);
    roster = good;
    await until((frame) => frame.includes("A new bid arrived"));
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    expect(setup.captureCharFrame()).not.toContain("Keep this draft.");
    await keys.typeText("Fresh text.");
    keys.pressEnter();
    await until(() => posts.length === 1);
    expect(posts).toEqual(["/api/agents/shop/messages"]);
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a message confirmed while the agent list is invalid does not return as a draft", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  const bad = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
  let roster: unknown = good, release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") { posts.push(req.method + " " + path); await held; return new Response(null, { status: 204 }); }
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Already queued text");
    keys.pressEnter();
    await until(() => posts.length === 1);
    roster = bad;
    await until((frame) => frame.includes("Invalid agent"));
    release();
    await until((frame) => frame.includes("Invalid agent"));
    await Bun.sleep(300);
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent") || setup.renderer.currentFocusedEditor !== null);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Already queued text");
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a draft dropped while the agent starts gets a discard notice", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const entry = { id: "shop", role: "poster", generation: 1, state: "ready" };
  let roster: unknown = { env: "local", agents: [entry] };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    roster = { env: "local", agents: [{ ...entry, generation: 2, state: "starting", phase: "opening" }] };
    await until((frame) => frame.includes("Agent starting"));
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Unsaved changes were discarded"));
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test.each([[204, "Follow-up queued"], [400, "Reason from the host."]])("a message answered %i after the list turned invalid still shows its result", async (status, shown) => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  let roster: unknown = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] }, release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") { posts.push(path); await held; return status === 204 ? new Response(null, { status }) : Response.json({ error: "Reason from the host." }, { status }); }
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Already queued text");
    keys.pressEnter();
    await until(() => posts.length === 1);
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    release();
    await until((frame) => frame.includes(shown));
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("an invalid list at first launch does not claim a draft was discarded", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch() { return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] }); } });
  const { setup, until } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Invalid agent"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Unsaved changes were discarded");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("the discard notice survives the next valid list", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  let roster: unknown = good;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("A new bid arrived"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Unsaved changes were discarded");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a refusal of an earlier message shows with its own label while a newer one is pending", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const gates: (() => void)[] = [];
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") {
      const index = posts.push(path) - 1;
      await new Promise<void>((resolve) => { gates[index] = resolve; });
      return index === 0 ? Response.json({ error: "Old refusal." }, { status: 400 }) : new Response(null, { status: 204 });
    }
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] });
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Alpha text");
    keys.pressEnter();
    await until(() => posts.length === 1);
    keys.pressKey("a", { ctrl: true });
    keys.pressKey("k", { ctrl: true });
    await keys.typeText("Bravo text");
    keys.pressEnter();
    await until(() => posts.length === 2);
    gates[0]();
    await until((frame) => frame.includes("Old refusal."));
    expect(setup.captureCharFrame()).toContain("Alpha text");
    gates[1]();
    await until((frame) => frame.includes("Follow-up queued") && frame.includes("Bravo text"));
  } finally { gates.forEach((gate) => gate()); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a refusal that arrives after switching away and back does not replace a newer confirmation", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const gates: (() => void)[] = [];
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") {
      const index = posts.push(path) - 1;
      await new Promise<void>((resolve) => { gates[index] = resolve; });
      return index === 0 ? Response.json({ error: "Old refusal." }, { status: 400 }) : new Response(null, { status: 204 });
    }
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }, { id: "other", role: "poster", generation: 1, state: "ready" }] });
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Same prefix one");
    keys.pressEnter();
    await until(() => posts.length === 1);
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey(">");
    await until((frame) => frame.includes("other (poster)"));
    keys.pressKey("<");
    await until((frame) => frame.includes("shop (poster)") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressKey("a", { ctrl: true });
    keys.pressKey("k", { ctrl: true });
    await keys.typeText("Same prefix two");
    keys.pressEnter();
    await until(() => posts.length === 2);
    gates[1]();
    await until((frame) => frame.includes("Follow-up queued"));
    gates[0]();
    await Bun.sleep(500);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Follow-up queued");
    expect(setup.captureCharFrame()).not.toContain("Old refusal.");
  } finally { gates.forEach((gate) => gate()); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a refusal of an earlier send stays visible and distinct beside a newer confirmation with the same prefix", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  let roster: unknown = good;
  const gates: (() => void)[] = [];
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") {
      const index = posts.push(path) - 1;
      await new Promise<void>((resolve) => { gates[index] = resolve; });
      return index === 0 ? Response.json({ error: "Old refusal." }, { status: 400 }) : new Response(null, { status: 204 });
    }
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Use version A only");
    keys.pressEnter();
    await until(() => posts.length === 1);
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Timeline") && frame.includes("running"));
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Use version B only");
    keys.pressEnter();
    await until(() => posts.length === 2);
    gates[1]();
    await until((frame) => frame.includes("Follow-up queued"));
    gates[0]();
    await until((frame) => frame.includes("Old refusal."));
    const frame = setup.captureCharFrame().replace(/\s+/g, " ");
    expect(frame).toContain("Follow-up queued for #2 \"Use version …\"");
    expect(frame).toContain("#1 \"Use version …\": Old refusal.");
  } finally { gates.forEach((gate) => gate()); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a send result that arrived while the list was invalid does not appear under another agent after recovery", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  let roster: unknown = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] }, release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") { posts.push(path); await held; return new Response(null, { status: 204 }); }
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("For shop only");
    keys.pressEnter();
    await until(() => posts.length === 1);
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    release();
    await until((frame) => frame.includes("Follow-up queued"));
    roster = { env: "local", agents: [{ id: "other", role: "poster", generation: 1, state: "ready" }] };
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("other (poster)"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Follow-up queued");
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("an empty focused composer is not reported as discarded work", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  let roster: unknown = good;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Timeline") && frame.includes("running"));
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Fresh");
    keys.pressEnter();
    await until((frame) => frame.includes("Follow-up queued"));
    expect(setup.captureCharFrame()).not.toContain("Unsaved changes were discarded");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80 columns a steer result with a full preview shows its whole outcome", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] });
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(80, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Check the bids please");
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Steer queued"));
    await Bun.sleep(300);
    await setup.renderOnce();
    const frame = setup.captureCharFrame().replace(/\s+/g, " ");
    expect(frame).toContain("Steer queued for #1 \"Check the bi…\"; read after the current tool round, or on resume.");
    expect(frame).toContain("i sidebar");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80 columns the discard warning and a full send result are both readable", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  let roster: unknown = good;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(80, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Fresh");
    keys.pressEnter();
    await until((frame) => frame.includes("Follow-up"));
    await Bun.sleep(300);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Unsaved changes were discarded");
    expect(frame).toContain("read on the next run, or on resume.");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
const stream = () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
for (const status of [204, 500]) test(`a send reply (${status}) that arrives after its message was withdrawn leaves Message withdrawn`, async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  let roster: unknown = good, queued: ConsoleView["queuedMessages"] = [];
  const ids: string[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path.endsWith("/messages")) { const body = await req.json() as { requestId: string; text: string }; ids.push(body.requestId); queued = [{ requestId: body.requestId, text: body.text, mode: "followUp" }]; await held; return new Response(status === 204 ? null : JSON.stringify({ error: "Could not queue." }), { status }); }
    if (req.method === "DELETE") { queued = []; return new Response(null, { status: 204 }); }
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return stream();
    return Response.json({ ...base, queuedMessages: queued });
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Withdraw me");
    keys.pressEnter();
    await until(() => queued.length === 1);
    keys.pressEscape();
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Withdraw me"));
    for (let i = 0; i < 4 && !setup.captureCharFrame().includes("▶ Follow-up"); i++) { keys.pressTab(); await setup.renderOnce(); }
    keys.pressKey("w");
    await until((frame) => frame.includes("Message withdrawn"));
    release();
    await Bun.sleep(300);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).not.toContain("Follow-up queued");
    expect(frame).not.toContain("Could not queue");
    expect(frame).toContain("Message withdrawn");
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Withdraw me");
    keys.pressEnter();
    await until(() => ids.length === 2);
    expect(ids[1]).not.toBe(ids[0]);
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80x24, paused and frozen, the discard warning, the wrapped send result and the key hints use separate rows", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const view = { ...base, operator: { ...base.operator, paused: true, frozen: true } };
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  let roster: unknown = good;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return stream();
    return Response.json(view);
  } });
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("SPENDING FROZEN"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent"));
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Check the bids please");
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Steer queued"));
    await Bun.sleep(300);
    await setup.renderOnce();
    const raw = setup.captureCharFrame();
    const frame = raw.replace(/\s+/g, " ");
    expect(frame).toContain("Unsaved changes were discarded");
    expect(frame).toContain("Steer queued for #1 \"Check the bi…\"; read after the current tool round, or on resume.");
    expect(frame).toContain("i sidebar");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a later send of the same text shows its own error after the earlier message was withdrawn", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const roster = (generation: number) => ({ env: "local", agents: [{ id: "shop", role: "poster", generation, state: "ready" }] });
  let generation = 1, queued: ConsoleView["queuedMessages"] = [];
  const ids: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "POST" && path.endsWith("/messages")) {
      const body = await req.json() as { requestId: string; text: string };
      ids.push(body.requestId);
      if (ids.length === 1) queued = [{ requestId: body.requestId, text: body.text, mode: "followUp" }];
      return new Response(JSON.stringify({ error: ids.length === 1 ? "Reply lost." : "Still disconnected." }), { status: 500 });
    }
    if (req.method === "DELETE") { queued = []; return new Response(null, { status: 204 }); }
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster(generation));
    if (path.endsWith("/stream")) return stream();
    return Response.json({ ...base, queuedMessages: queued });
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Same text");
    keys.pressEnter();
    await until((frame) => frame.includes("Reply lost."));
    generation = 2;
    await until((frame) => frame.includes("Queued messages · 1"));
    for (let i = 0; i < 4 && !setup.captureCharFrame().includes("▶ Follow-up"); i++) { keys.pressTab(); await setup.renderOnce(); }
    keys.pressKey("w");
    await until((frame) => frame.includes("Message withdrawn"));
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressEnter();
    await until(() => ids.length === 2);
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(ids[1]).not.toBe(ids[0]);
    expect(setup.captureCharFrame()).toContain("Still disconnected.");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80x24, paused and frozen, Settings keeps its key hints and send result with five orders", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const view = { ...base, operator: { ...base.operator, paused: true, frozen: true, orders: ["Order one.", "Order two.", "Order three.", "Order four.", "Order five."] } };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] });
    if (path.endsWith("/stream")) return stream();
    return Response.json(view);
  } });
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Check the bids please");
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Steer queued"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    await Bun.sleep(300);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("Order five.");
    expect(frame.replace(/\s+/g, " ")).toContain("read after the current tool round, or on resume.");
    expect(frame).toContain("tab orders/fields");
    keys.pressTab();
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("7");
    await until((frame) => /Per job limit \(\$\)\s+207/.test(frame));
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80x24 with ten orders, the new-order editor and its typed text are on screen at once and after a roster refresh", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const orders = Array.from({ length: 10 }, (_, at) => `Order ${at + 1}.`);
  const view = { ...base, operator: { ...base.operator, paused: true, frozen: true, orders } };
  let listings = 0, hold: Promise<void> | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") { listings++; await hold; return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] }); }
    if (path.endsWith("/stream")) return stream();
    return Response.json(view);
  } });
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  let release = () => {};
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    hold = new Promise<void>((resolve) => { release = resolve; });
    await Bun.sleep(1200);
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    release();
    const seen = listings;
    await until(() => listings >= seen + 2);
    await until((frame) => frame.includes("Visible words"));
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80x24 a live update that wraps the first order keeps the new-order draft on screen", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const orders = Array.from({ length: 10 }, (_, at) => `Order ${at + 1}.`);
  const view = { ...base, operator: { ...base.operator, paused: true, frozen: true, orders } };
  let push = (_: unknown) => {}, release = () => {}, hold: Promise<void> | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") { await hold; return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] }); }
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { push = (next) => controller.enqueue(new TextEncoder().encode(`event: view\ndata: ${JSON.stringify(next)}\n\n`)); controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(view);
  } });
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    hold = new Promise<void>((resolve) => { release = resolve; });
    await Bun.sleep(1200);
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    push({ ...view, operator: { ...view.operator, orders: ["Long words ".repeat(12), ...orders.slice(1, 9), "Marker ten."] } });
    await until((frame) => frame.includes("Marker ten.") && frame.includes("Visible words"));
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80x24 an unchanged roster refresh leaves a mouse scroll up to the first order alone", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const orders = Array.from({ length: 10 }, (_, at) => `Order ${at + 1}.`);
  const view = { ...base, operator: { ...base.operator, paused: true, frozen: true, orders } };
  let listings = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") { listings++; return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] }); }
    if (path.endsWith("/stream")) return stream();
    return Response.json(view);
  } });
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    for (let tries = 0; tries < 20; tries++) await setup.mockMouse.scroll(10, 12, "up");
    await until((frame) => frame.includes("1. Order 1."));
    const seen = listings;
    await until(() => listings >= seen + 2);
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("1. Order 1.");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
const tenOrders = Array.from({ length: 10 }, (_, at) => `Order ${at + 1}.`);
async function editorServer(tight: boolean, extra: (req: Request, path: string) => Response | undefined = () => undefined) {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const view = { ...base, operator: { ...base.operator, paused: tight, frozen: tight, orders: tenOrders } };
  let push = (_: unknown) => {}, listings = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    const own = extra(req, path);
    if (own) return own;
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") { listings++; return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] }); }
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { push = (next) => controller.enqueue(new TextEncoder().encode(`event: view\ndata: ${JSON.stringify(next)}\n\n`)); controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(view);
  } });
  return { server, view, push: (next: unknown) => push(next), listings: () => listings };
}
test("at 80x24 a freeze banner that appears under an open new-order editor keeps the draft on screen", async () => {
  const { server, view, push } = await editorServer(false);
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    push({ ...view, operator: { ...view.operator, paused: true, frozen: true } });
    await until((frame) => frame.includes("SPENDING FROZEN"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Visible words");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80x24 a notice that appears under an open new-order editor keeps the draft on screen", async () => {
  const { server } = await editorServer(true, (req) => req.method === "POST" && new URL(req.url).pathname.endsWith("/orders") ? Response.json({ error: "The order is too long for the agent to carry out, so it was not added. Shorten it to one clear instruction, then press enter to add it again." }, { status: 400 }) : undefined);
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    keys.pressEnter();
    await until((frame) => frame.includes("press enter to add it again"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Visible words");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("at 80x24 an unchanged live view leaves a mouse scroll up to the first order alone", async () => {
  const { server, view, push } = await editorServer(true);
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    for (let tries = 0; tries < 20; tries++) await setup.mockMouse.scroll(10, 12, "up");
    await until((frame) => frame.includes("1. Order 1."));
    push({ ...view });
    await Bun.sleep(400);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("1. Order 1.");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("on Settings at 80 columns a long notice wraps on its own row and the key hints stay", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "PUT") return Response.json({ error: "Temperament must be one of: brisk, careful, relaxed, thorough, anxious, bold, patient, curious." }, { status: 400 });
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] });
    if (path.endsWith("/stream")) return stream();
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(80, 24, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("2");
    keys.pressTab();
    await until((frame) => frame.includes("agent.json"));
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("zzz");
    keys.pressEnter();
    await until((frame) => frame.includes("briskzzz") && setup.renderer.currentFocusedEditor === null);
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Confirm"));
    keys.pressKey("y");
    await until((frame) => frame.includes("must be one of"));
    await Bun.sleep(300);
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame.replace(/\s+/g, " ")).toContain("careful, relaxed, thorough, anxious, bold, patient, curious.");
    expect(frame).toContain("tab orders/fields");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("pressing Enter twice while a message is pending makes one request and still shows its result", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") { posts.push(path); await held; return new Response(null, { status: 204 }); }
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] });
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Only once");
    keys.pressEnter();
    await until(() => posts.length === 1);
    keys.pressEnter();
    await Bun.sleep(300);
    release();
    await until((frame) => frame.includes("Follow-up queued"));
    expect(posts).toEqual(["/api/agents/shop/messages"]);
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("a message result does not erase the warning that a later draft was discarded", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  let roster: unknown = good, release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const posts: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "GET") { posts.push(path); await held; return new Response(null, { status: 204 }); }
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("First text");
    keys.pressEnter();
    await until(() => posts.length === 1);
    await keys.typeText(" and a different draft");
    roster = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
    await until((frame) => frame.includes("Invalid agent") && frame.includes("Unsaved changes were discarded"));
    release();
    await until((frame) => frame.includes("Follow-up queued"));
    expect(setup.captureCharFrame()).toContain("Unsaved changes were discarded");
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("A new bid arrived"));
    expect(setup.captureCharFrame()).toContain("Unsaved changes were discarded");
  } finally { release(); setup.renderer.destroy(); server.stop(true); }
}, 30_000);
test("an invalid agent list closes a limit edit and discards it, so a later save keeps the saved cap", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const good = { env: "local", agents: [{ id: "shop", role: "poster", generation: 1, state: "ready" }] };
  const bad = { env: "local", agents: [{ id: "shop", role: "poster", state: "ready" }] };
  let roster: unknown = good;
  const puts: { limits?: { perJobUsd?: number; dailyUsd?: number } }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method === "PUT") { puts.push(await req.json() as never); return new Response(null, { status: 204 }); }
    if (req.method !== "GET") return new Response(null, { status: 204 });
    if (path === "/api/agents") return Response.json(roster);
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    return Response.json(base);
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders · a add"));
    keys.pressTab();
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressKey("a", { ctrl: true });
    keys.pressKey("k", { ctrl: true });
    roster = bad;
    await until((frame) => frame.includes("Invalid agent") && frame.includes("Unsaved changes were discarded"));
    roster = good;
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("A new bid arrived"));
    expect(setup.renderer.currentFocusedEditor).toBeNull();
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders · a add"));
    keys.pressTab();
    keys.pressKey("g");
    keys.pressKey("j");
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressKey("a", { ctrl: true });
    keys.pressKey("k", { ctrl: true });
    await keys.typeText("60");
    keys.pressEnter();
    await until((frame) => frame.includes("Unsaved changes") && setup.renderer.currentFocusedEditor === null);
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Confirm"));
    keys.pressKey("y");
    await until(() => puts.length === 1);
    expect(puts[0].limits?.perJobUsd).toBe(base.spec.limits?.perJobUsd);
    expect(puts[0].limits?.dailyUsd).toBe(60);
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 40_000);
test("a late reply for one agent leaves the notice of the agent now selected", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const base = other.link.origin + "/api/agents";
  const fetchReal = globalThis.fetch;
  const post = async (agent: string, action: string, body: unknown) => { expect((await fetchReal(`${base}/${agent}${action}`, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(204); };
  const { setup, until, keys } = await draw(130, 48, other.link.origin, key);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  let deletions = 0;
  const requests = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input).startsWith(base + "/shop/messages/") && init?.method === "DELETE") {
      deletions++;
      const response = await fetchReal(input, init);
      await held;
      return response;
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    for (const agent of ["shop", "worker"]) {
      await post(agent, "/paused", { value: true });
      await post(agent, "/messages", { requestId: `${agent}-row`, text: `Row of ${agent}.` });
    }
    await until((frame) => frame.includes("\u25cf paused"));
    keys.pressTab();
    keys.pressTab();
    await until((frame) => frame.includes("Queued messages \u00b7 1"));
    keys.pressKey("w");
    await until(() => deletions === 1);
    keys.pressTab();
    keys.pressKey(">");
    await until((frame) => frame.includes("worker") && frame.includes("Timeline"));
    await until((frame) => frame.includes("Queued messages \u00b7 1"));
    keys.pressTab();
    keys.pressTab();
    keys.pressKey("w");
    await until((frame) => frame.includes("Message withdrawn."));
    release();
    await Bun.sleep(400);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Message withdrawn.");
  } finally { release(); requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);
test("reports a real withdrawal placement race as a notice without touching another queued message", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };
  const path = other.link.origin + "/api/agents/shop";
  const fetchReal = globalThis.fetch;
  const current = async () => await (await fetchReal(path, { headers })).json() as ConsoleView;
  const { setup, until, keys } = await draw(130, 48, other.link.origin, key);
  const statuses: number[] = [];
  const requests = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (String(input) === path + "/messages/too-late" && init?.method === "DELETE") {
      // The row was visible at the keypress. Resume and let placement win at the host.
      await fetchReal(path + "/paused", { method: "POST", headers, body: JSON.stringify({ value: false }) });
      for (let tries = 0; tries < 200 && (await current()).queuedMessages.length; tries++) await Bun.sleep(10);
      const response = await fetchReal(input, init);
      statuses.push(response.status);
      return response;
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    expect((await fetchReal(path + "/paused", { method: "POST", headers, body: JSON.stringify({ value: true }) })).status).toBe(204);
    expect((await fetchReal(path + "/messages", { method: "POST", headers, body: JSON.stringify({ requestId: "too-late", text: "Placement wins this withdrawal." }) })).status).toBe(204);
    await until((frame) => frame.includes("Queued messages · 1"));
    keys.pressTab();
    keys.pressTab();
    await until((frame) => frame.includes("▶ Follow-up"));
    keys.pressKey("w");
    await until((frame) => frame.includes("The agent already has this message."));
    expect(statuses).toEqual([409]);
    expect((await current()).timeline.filter((turn) => turn.kind === "operator").map((turn) => turn.text)).toEqual(["Placement wins this withdrawal."]);
    await fetchReal(path + "/paused", { method: "POST", headers, body: JSON.stringify({ value: true }) });
    await fetchReal(path + "/messages", { method: "POST", headers, body: JSON.stringify({ requestId: "next-message", text: "Keep the next message queued." }) });
    await until((frame) => frame.includes("Queued messages · 1") && frame.includes("Keep the next message queued."));
    keys.pressKey("w");
    await setup.renderOnce();
    expect(statuses).toEqual([409]);
    expect((await current()).queuedMessages.map((row) => row.requestId)).toEqual(["next-message"]);
  } finally { requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);

test("folds the sidebar away below 100 columns", async () => {
  const { setup, until, keys } = await draw(90, 40);
  const narrow = await until((frame) => frame.includes("i sidebar"));
  expect(narrow).not.toContain("Ready to work?");
  expect(narrow).not.toContain("Needs attention");
  keys.pressKey("i");
  await until((frame) => frame.includes("Ready to work?"));
  keys.pressKey("a");
  await until((frame) => frame.includes("Needs attention"));
  setup.renderer.destroy();
}, 30_000);

// gh#120: orders guide the agent; a dollar amount in a new order says so.
test("says orders are not enforced, and hints at limits while a new order names a dollar amount", async () => {
  const { setup, until, keys } = await draw(130, 48);
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Nothing enforces them."));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Skip phone jobs");
    expect(await until((frame) => frame.includes("Skip phone jobs"))).not.toContain("The cap that holds");
    await keys.typeText(" over $5");
    await until((frame) => frame.includes("The cap that holds"));
  } finally { setup.renderer.destroy(); }
}, 30_000);

// gh#121: an order change reports on the notice line; removal pins the shown text.
test("reports an added and a removed order on the notice line", async () => {
  const other = await startHost();
  const { setup, until, keys } = await draw(130, 48, other.link.origin, other.link.hash.slice("#token=".length));
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    keys.pressKey("2");
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Skip phone jobs");
    keys.pressEnter();
    await until((frame) => frame.includes("Order added.") && frame.includes("1. Skip phone jobs"));
    keys.pressKey("j");
    await until((frame) => frame.includes("▶ 1. Skip phone jobs"));
    // gh#123: enter edits the selected order in place.
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressKey("e", { ctrl: true }); // End of the line.
    await keys.typeText(" today");
    keys.pressEnter();
    await until((frame) => frame.includes("Order saved.") && frame.includes("1. Skip phone jobs today"));
    keys.pressKey("d");
    await until((frame) => frame.includes("Order removed.") && !frame.includes("1. Skip phone jobs"));
  } finally { setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 30_000);

test("drops a stale view for the can't-reach screen when the host stops", async () => {
  const other = await startHost();
  const { setup, until, keys } = await draw(120, 30, other.link.origin, other.link.hash.slice("#token=".length));
  // The sidebar, not the timeline: at 30 rows the long markdown reply scrolls past.
  await until((frame) => frame.includes("Ready to work? yes"));
  other.host.kill("SIGTERM");
  const down = await until((frame) => frame.includes("Can't reach the console"));
  expect(down).not.toContain("Ready to work? yes");
  keys.pressKey("r");
  await until((frame) => frame.includes("Can't reach the console"));
  setup.renderer.destroy();
}, 30_000);

test("says it can't reach the console, and retries", async () => {
  const { setup, until, keys } = await draw(100, 20, "http://127.0.0.1:9");
  const down = await until((frame) => frame.includes("Can't reach the console"));
  expect(down).toContain("r retry · q quit");
  keys.pressKey("r");
  await until((frame) => frame.includes("Can't reach the console"));
  setup.renderer.destroy();
}, 30_000);

test("names every money tool in the freeze confirm and the frozen bar", async () => {
  const other = await startHost();
  const key = other.link.hash.slice("#token=".length);
  const { setup, until, keys } = await draw(130, 40, other.link.origin, key);
  try {
    await until((frame) => frame.includes("A new bid arrived"));
    keys.pressKey("f");
    await until((frame) => frame.includes("Confirm") && frame.includes("bond posting"));
    keys.pressKey("y");
    const frozen = await until((frame) => frame.includes("SPENDING FROZEN") && frame.includes("bond posting"));
    expect(frozen).toContain("submission-fee retries");
  } finally { setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 60_000);

test("keeps a settings draft and says so when its save is refused because the limits changed", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const puts: { limits: unknown; expectLimits: unknown }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", generation: 1, state: "ready" }] });
    if (path === "/api/agents/shop/spec" && req.method === "PUT") {
      const body = await req.json() as { limits: unknown; expectLimits: unknown };
      puts.push({ limits: body.limits, expectLimits: body.expectLimits });
      return Response.json({ error: "limits changed; refresh" }, { status: 409 });
    }
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    if (path === "/api/agents/shop") return Response.json(base);
    return Response.json({ error: "not found" }, { status: 404 });
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("2");
    keys.pressTab();
    await until((frame) => frame.includes("agent.json"));
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("x");
    keys.pressEnter();
    await until((frame) => frame.includes("Unsaved changes") && setup.renderer.currentFocusedEditor === null);
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Save agent.json and reopen only this agent?"));
    keys.pressKey("y");
    await until((frame) => frame.includes("Limits changed elsewhere"));
    await Bun.sleep(300);
    expect(puts).toEqual([{ limits: base.spec.limits, expectLimits: base.spec.limits ?? {} }]);
    expect(setup.captureCharFrame()).toContain("Unsaved changes");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);

test("clears the sent settings draft when the reopen arrives before the save is acknowledged", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  let generation = 1, limits = base.spec.limits, sawReopen = false;
  const puts: { limits: unknown; expectLimits: unknown }[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/agents") { if (generation === 2) sawReopen = true; return Response.json({ env: "local", agents: [{ id: "shop", generation, state: "ready" }] }); }
    if (path === "/api/agents/shop/spec" && req.method === "PUT") {
      const body = await req.json() as { limits: typeof limits; expectLimits: unknown };
      puts.push({ limits: body.limits, expectLimits: body.expectLimits });
      limits = body.limits;
      generation = 2;
      for (let tries = 0; tries < 100 && !sawReopen; tries++) await Bun.sleep(50);
      await Bun.sleep(2000);
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    if (path === "/api/agents/shop") return Response.json({ ...base, spec: { ...base.spec, limits } });
    return Response.json({ error: "not found" }, { status: 404 });
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("2");
    keys.pressTab();
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressKey("a", { ctrl: true });
    keys.pressKey("k", { ctrl: true });
    await keys.typeText("25");
    keys.pressEnter();
    await until((frame) => frame.includes("Unsaved changes") && setup.renderer.currentFocusedEditor === null);
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Confirm spending change: Per job limit $20.00 → $25.00"));
    keys.pressKey("y");
    await until(() => generation === 2);
    await until((frame) => frame.includes("Saved. Only this agent reopened."));
    expect(setup.captureCharFrame()).not.toContain("Unsaved changes");
    expect(puts).toEqual([{ limits: { ...base.spec.limits, perJobUsd: 25 }, expectLimits: base.spec.limits ?? {} }]);
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 60_000);

// A fake host serving one agent's orders from memory. The next write waits on hold() after it is applied; push() sends a live view.
async function ordersHost(rows: string[], revision = 5) {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const state = { rows, revision, gate: null as Promise<void> | null, fail: null as { status: number; error: string } | null, lose: false, down: false, writes: [] as { method: string; path: string; body: { text?: string; expect?: string; revision?: number } }[] };
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", generation: 1, state: "ready" }] });
    if (path.endsWith("/stream")) return new Response(new ReadableStream({ start(controller) { stream = controller; controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    if (path === "/api/agents/shop" && state.down) return Response.json({ error: "host down" }, { status: 503 });
    if (path === "/api/agents/shop") return Response.json({ ...base, operator: { ...base.operator, orders: [...state.rows], orderRevision: state.revision } });
    const write = /^\/api\/agents\/shop\/orders(?:\/(\d+))?$/.exec(path);
    if (write && req.method !== "GET") {
      const body = await req.json() as { text?: string; expect?: string; revision?: number };
      state.writes.push({ method: req.method, path, body });
      const gate = state.gate;
      state.gate = null;
      if (state.fail) return Response.json({ error: state.fail.error }, { status: state.fail.status });
      if ((body.revision !== undefined && body.revision !== state.revision) || (body.expect !== undefined && body.expect !== state.rows[Number(write[1])])) return Response.json({ error: "orders changed; refresh" }, { status: 409 });
      const at = Number(write[1]);
      if (req.method === "POST") state.rows.push(body.text!);
      else if (req.method === "PUT") state.rows[at] = body.text!;
      else state.rows.splice(at, 1);
      state.revision += 1;
      await gate;
      if (state.lose) return new Response("bad gateway", { status: 502 });
      return Response.json({});
    }
    return Response.json({ error: "not found" }, { status: 404 });
  } });
  return {
    server, state,
    writes: state.writes,
    streaming: () => stream !== undefined,
    drop() { stream!.close(); stream = undefined; },
    hold() { let release = () => {}; state.gate = new Promise<void>((resolve) => { release = resolve; }); return release; },
    push(shown = state.rows, shownRevision = state.revision) {
      const view = { ...base, operator: { ...base.operator, orders: [...shown], orderRevision: shownRevision } };
      stream!.enqueue(new TextEncoder().encode(`event: view\ndata: ${JSON.stringify(view)}\n\n`));
    },
  };
}
async function openOrders(host: Awaited<ReturnType<typeof ordersHost>>, rowText?: string) {
  const drawn = await draw(130, 40, host.server.url.origin);
  await drawn.until((frame) => frame.includes("Timeline"));
  await drawn.until(() => host.streaming());
  drawn.keys.pressKey("2");
  if (rowText) await drawn.until((frame) => frame.includes(rowText));
  return drawn;
}
const focused = (setup: Awaited<ReturnType<typeof draw>>["setup"]) => setup.renderer.currentFocusedEditor !== null;

test("two Enter presses while the first order POST is held send one request and keep the line focused", async () => {
  const host = await ordersHost([]);
  const { setup, until, keys } = await openOrders(host);
  try {
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Skip phone jobs");
    const release = host.hold();
    keys.pressEnter();
    keys.pressEnter();
    await until(() => host.writes.length >= 1);
    await Bun.sleep(300);
    expect(host.writes).toHaveLength(1);
    expect(focused(setup)).toBe(true);
    release();
    await until((frame) => frame.includes("Order added.") && !focused(setup));
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a rejected add keeps the typed text in the open line", async () => {
  const host = await ordersHost([]);
  host.state.fail = { status: 400, error: "order refused" };
  const { setup, until, keys } = await openOrders(host);
  try {
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Skip phone jobs");
    keys.pressEnter();
    const frame = await until((shown) => shown.includes("order refused"));
    expect(frame).toContain("Skip phone jobs");
    expect(focused(setup)).toBe(true);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a held PUT ack with more typing keeps the editor and the next save sends the rebased expect and revision", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    await keys.typeText("C");
    release();
    await until((frame) => frame.includes("Order saved."));
    host.push();
    await Bun.sleep(200);
    expect(focused(setup)).toBe(true);
    keys.pressEnter();
    await until(() => host.writes.length === 2);
    expect(host.writes.map((write) => write.body)).toEqual([{ expect: "A", text: "AB", revision: 5 }, { expect: "AB", text: "ABC", revision: 6 }]);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("the row editor stays open while its PUT is held and closes once on the ack, even after a live view with the save", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    host.push();
    await Bun.sleep(300);
    expect(focused(setup)).toBe(true);
    release();
    await until((frame) => frame.includes("Order saved.") && !focused(setup) && frame.includes("1. AB"));
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a held delete above an open edit moves the edit to the conflict box and sends no PUT", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "2. B");
  try {
    const release = host.hold();
    keys.pressKey("d");
    await until(() => host.writes.length === 1);
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    release();
    await until((shown) => shown.includes("Order removed.") && shown.includes("Bx") && !focused(setup));
    host.push();
    const frame = await until((shown) => shown.includes("e use on selected row"));
    expect(frame).toContain("Order removed.");
    keys.pressEnter();
    await Bun.sleep(300);
    expect(host.writes).toHaveLength(1);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a 409 keeps the order draft in a conflict box, refuses e until a newer list arrives, then carries it with that list's revision", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    host.state.fail = { status: 409, error: "orders changed; refresh" };
    keys.pressEnter();
    await until((frame) => frame.includes("list refreshing") && frame.includes("AB") && !focused(setup));
    keys.pressKey("e");
    await Bun.sleep(300);
    expect(host.writes).toHaveLength(1);
    expect(focused(setup)).toBe(false);
    host.state.fail = null;
    host.state.rows = ["A2"];
    host.state.revision = 6;
    host.push();
    await until((frame) => frame.includes("1. A2") && frame.includes("e use on selected row"));
    keys.pressKey("j");
    keys.pressKey("e");
    await until(() => focused(setup));
    keys.pressEnter();
    await until(() => host.writes.length === 2);
    expect(host.writes[1].body).toEqual({ expect: "A2", text: "AB", revision: 6 });
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a second live list keeps the conflict box for an edit whose row was removed", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "2. B");
  try {
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.push(["A"], 6);
    await until((frame) => frame.includes("e use on selected row") && frame.includes("Bx"));
    host.push(["A", "C"], 7);
    await until((frame) => frame.includes("2. C"));
    const frame = await until((shown) => shown.includes("Bx"));
    expect(frame).toContain("e use on selected row");
    expect(host.writes).toHaveLength(0);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a view older than the shown orders revision is ignored", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until } = await openOrders(host, "1. A");
  try {
    host.push(["A", "N"], 7);
    await until((frame) => frame.includes("2. N"));
    host.push(["A"], 6);
    await Bun.sleep(400);
    await until((frame) => frame.includes("2. N"));
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a delete reply before its live list leaves the next delete on the revision of the rows shown", async () => {
  const host = await ordersHost(["X", "X"]);
  const { setup, until, keys } = await openOrders(host, "2. X");
  try {
    const release = host.hold();
    keys.pressKey("d");
    await until(() => host.writes.length === 1);
    release();
    await until((frame) => frame.includes("Order removed."));
    keys.pressKey("g");
    keys.pressKey("d");
    await Bun.sleep(400);
    expect(host.state.rows).toEqual(["X"]);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a live deletion of the saved row before the save reply moves the text typed meanwhile to the conflict box", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    await keys.typeText("C");
    host.state.rows = [];
    host.state.revision = 7;
    host.push();
    await until((frame) => frame.includes("None yet"));
    release();
    const frame = await until((shown) => shown.includes("ABC") && shown.includes("e use on selected row") && !focused(setup));
    expect(frame).toContain("esc discard");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a rejection of a request sent at an older revision records that revision, so the newer list already shown can be carried onto", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    host.state.rows = ["A", "N"];
    host.state.revision = 6;
    host.push();
    await until((frame) => frame.includes("2. N") || focused(setup) && frame.includes("N"));
    await Bun.sleep(200);
    keys.pressEnter();
    const frame = await until((shown) => shown.includes("Orders changed.") && shown.includes("AB"));
    expect(frame).toContain("e use on selected row");
    expect(frame).not.toContain("list refreshing");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a late refusal from the agent left behind does not block recovery on the agent now selected", async () => {
  const base = await (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).json() as ConsoleView;
  const streams: Record<string, ReadableStreamDefaultController<Uint8Array>> = {};
  let release = () => {}, puts = 0;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const viewOf = (id: string, orders: string[], orderRevision: number) => ({ ...base, id, operator: { ...base.operator, orders, orderRevision } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/api/agents") return Response.json({ env: "local", agents: [{ id: "shop", generation: 1, state: "ready" }, { id: "other", generation: 1, state: "ready" }] });
    const match = /^\/api\/agents\/(shop|other)(\/stream|\/orders\/\d+)?$/.exec(path);
    if (!match) return Response.json({ error: "not found" }, { status: 404 });
    if (match[2] === "/stream") return new Response(new ReadableStream({ start(controller) { streams[match[1]] = controller; controller.enqueue(new TextEncoder().encode(": connected\n\n")); } }), { headers: { "content-type": "text/event-stream" } });
    if (match[2] && req.method === "PUT") { puts++; await req.json(); await gate; return Response.json({ error: "orders changed; refresh" }, { status: 409 }); }
    return Response.json(match[1] === "shop" ? viewOf("shop", ["A"], 5) : viewOf("other", ["B1", "B2"], 2));
  } });
  const { setup, until, keys } = await draw(130, 40, server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    await until(() => streams.shop !== undefined);
    keys.pressKey("2");
    await until((frame) => frame.includes("1. A"));
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    keys.pressEnter();
    await until(() => puts === 1);
    keys.pressEscape();
    await until(() => !focused(setup));
    keys.pressKey(">");
    await until(() => streams.other !== undefined);
    keys.pressKey("2");
    await until((frame) => frame.includes("2. B2"));
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    release();
    await Bun.sleep(400);
    streams.other.enqueue(new TextEncoder().encode(`event: view\ndata: ${JSON.stringify(viewOf("other", ["B1"], 3))}\n\n`));
    const frame = await until((shown) => shown.includes("B2x") && !focused(setup));
    expect(frame).toContain("e use on selected row");
  } finally { setup.renderer.destroy(); server.stop(true); }
}, 30_000);

test("an old save reply does not advance a newer draft of the same row, so its refusal can be carried onto the current list", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    keys.pressEscape();
    await until(() => !focused(setup));
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("C");
    release();
    await until((frame) => frame.includes("Order saved."));
    host.push();
    await Bun.sleep(300);
    keys.pressEnter();
    await until((frame) => frame.includes("Orders changed.") && frame.includes("AC"));
    const frame = await until((shown) => shown.includes("e use on selected row"));
    expect(frame).not.toContain("list refreshing");
    keys.pressKey("j");
    keys.pressKey("e");
    await until(() => focused(setup));
    keys.pressEnter();
    await until(() => host.writes.length === 3);
    expect(host.writes[2].body).toEqual({ expect: "AB", text: "AC", revision: 6 });
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("an out-of-range selection is no selection: no marker, and e, enter and d refuse instead of using the last row", async () => {
  const host = await ordersHost(["A", "B", "C"]);
  const { setup, until, keys } = await openOrders(host, "3. C");
  try {
    keys.pressKey("j");
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.state.rows = ["A", "B"];
    host.state.revision = 6;
    host.push();
    await until((frame) => frame.includes("e use on selected row") && frame.includes("Cx") && !focused(setup));
    keys.pressKey("2");
    keys.pressKey("e");
    const frame = await until((shown) => shown.includes("Select an order first."));
    expect(frame).not.toContain("▶");
    await Bun.sleep(300);
    expect(focused(setup)).toBe(false);
    keys.pressKey("d");
    await Bun.sleep(300);
    expect(host.writes).toHaveLength(0);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a lost add reply keeps the text, says it may have been saved and needs ctrl+r before the add is sent again", async () => {
  const host = await ordersHost([]);
  host.state.lose = true;
  const { setup, until, keys } = await openOrders(host);
  try {
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Skip phone jobs");
    keys.pressEnter();
    const frame = await until((shown) => shown.includes("may have been saved, check the list"));
    expect(frame).toContain("Skip phone jobs");
    host.state.lose = false;
    keys.pressEnter();
    await Bun.sleep(400);
    expect(host.writes).toHaveLength(1);
    keys.pressKey("r", { ctrl: true });
    await until(() => host.writes.length === 2);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a live deletion of the saving row keeps the pending input visible and focused and keeps keystrokes typed after it", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    host.state.rows = [];
    host.state.revision = 7;
    host.push();
    const shown = await until((frame) => frame.includes("None yet"));
    expect(shown).toContain("AB");
    expect(focused(setup)).toBe(true);
    await keys.typeText("C");
    release();
    await until((frame) => frame.includes("ABC") && frame.includes("e use on selected row") && !focused(setup));
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a delete reply that displaced an edit offers e only after a list newer than that reply arrives", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "2. B");
  try {
    const release = host.hold();
    keys.pressKey("d");
    await until(() => host.writes.length === 1);
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    release();
    const frame = await until((shown) => shown.includes("Order removed.") && shown.includes("Bx") && !focused(setup));
    expect(frame).toContain("list refreshing");
    expect(frame).not.toContain("e use on selected row");
    host.push();
    await until((shown) => shown.includes("e use on selected row"));
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a kept add draft survives a dropped stream and a failed poll", async () => {
  const host = await ordersHost([]);
  const { setup, until, keys } = await openOrders(host);
  try {
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Skip phone jobs");
    host.state.down = true;
    host.drop();
    await until((frame) => frame.includes("Can't reach the console"));
    host.state.down = false;
    const frame = await until((shown) => shown.includes("Standing orders") && focused(setup));
    expect(frame).toContain("Skip phone jobs");
    await keys.typeText(" today");
    await until((shown) => shown.includes("Skip phone jobs today"));
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("a live update during a pending edit keeps the cursor and the typed text", async () => {
  const host = await ordersHost(["ABCDE"]);
  const { setup, until, keys } = await openOrders(host, "1. ABCDE");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    keys.pressKey("a", { ctrl: true });
    host.push([...host.state.rows, "second"]);
    await until((frame) => frame.includes("2. second") && frame.includes("ABCDEx") && focused(setup));
    await keys.typeText("Z");
    release();
    await until((frame) => frame.includes("Order saved."));
    expect(host.writes.at(-1)!.body.text).toBe("ABCDEx");
    await until((frame) => frame.includes("ZABCDEx") || frame.includes("e use on selected row"));
    expect(setup.captureCharFrame()).toContain("ZABCDEx");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("e, j and Enter sent together open the kept edit and leave its draft alone", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.state.rows = ["A2", "B"];
    host.state.revision = 6;
    keys.pressEnter();
    await until((frame) => frame.includes("Orders changed.") && !focused(setup));
    host.push();
    await until((frame) => frame.includes("e use on selected row") && frame.includes("Ax"));
    keys.pressKey("j");
    keys.pressKey("k");
    keys.pressKey("e");
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => host.writes.length === 2);
    expect(host.writes[1].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[1].body.text).toBe("Axj");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("an add reply leaves the selected row alone when a delete view arrived first", async () => {
  const host = await ordersHost(["A", "B", "C"]);
  const { setup, until, keys } = await openOrders(host, "3. C");
  try {
    keys.pressKey("j");
    await until((frame) => frame.includes("▶ 2. B"));
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("D");
    host.state.rows = ["B", "C"];
    host.state.revision = 6;
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    host.push(["B", "C"], 6);
    await until((frame) => frame.includes("1. B") && !frame.includes("3. C"));
    release();
    const frame = await until((shown) => shown.includes("Order added."));
    expect(frame).not.toContain("▶ 2. C");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("the kept edit box shows on an 80x24 screen with 18 orders", async () => {
  const rows = Array.from({ length: 18 }, (_, at) => `o${at + 1}`);
  const host = await ordersHost(rows);
  const { setup, until, keys } = await draw(80, 24, host.server.url.origin);
  try {
    await until((frame) => frame.includes("Timeline"));
    await until(() => host.streaming());
    keys.pressKey("2");
    await until((frame) => frame.includes("1. o1"));
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.state.rows = ["p1", ...rows.slice(1)];
    host.state.revision = 6;
    keys.pressEnter();
    await until(() => host.writes.length === 1 && !focused(setup));
    host.push();
    const frame = await until((shown) => shown.includes("list refreshing") || shown.includes("e use on selected row"));
    expect(frame).toContain("o1x");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

for (const [label, typed, overflow, leak] of [
  ["a long kept edit shows one preview line and leaves the selected row and prompt panel intact at 80x24", "x".repeat(1000), "x".repeat(80), "xxxxxxxx"],
  ["a kept edit of double-width characters stays on one preview line at 80x24", "界".repeat(60), "界".repeat(60), "界"],
] as const) {
  test(label, async () => {
    const host = await ordersHost(["A", "B"]);
    const { setup, until, keys } = await draw(80, 24, host.server.url.origin);
    try {
      await until((frame) => frame.includes("Timeline"));
      await until(() => host.streaming());
      keys.pressKey("2");
      await until((frame) => frame.includes("1. A"));
      keys.pressEnter();
      await until(() => focused(setup));
      keys.pressKey("e", { ctrl: true });
      await keys.typeText(typed);
      host.state.rows = ["A2", "B"];
      host.state.revision = 6;
      keys.pressEnter();
      await until(() => host.writes.length === 1 && !focused(setup));
      host.push();
      await until((frame) => frame.includes("e use on selected row"));
      keys.pressKey("j");
      const frame = await until((shown) => shown.includes("▶ 2. B"));
      expect(frame).toContain("...");
      expect(frame).not.toContain(overflow);
      const lines = frame.split("\n");
      const top = lines.findIndex((line) => line.includes("e use on selected row"));
      expect(lines[top + 2]).toMatch(/^└/);
      const prompt = lines.findIndex((line) => line.includes("What the agent reads every turn"));
      expect(lines.slice(prompt + 1).join("\n")).not.toContain(leak);
    } finally { setup.renderer.destroy(); host.server.stop(true); }
  }, 30_000);
}

test("enter on a field, tab and e in one burst leave the kept order edit open and focused", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.state.rows = ["A2", "B"];
    host.state.revision = 6;
    keys.pressEnter();
    await until((frame) => frame.includes("Orders changed.") && !focused(setup));
    host.push();
    await until((frame) => frame.includes("e use on selected row") && frame.includes("Ax"));
    keys.pressKey("j");
    keys.pressKey("k");
    keys.pressTab();
    await until((frame) => frame.includes("▶ Temperament"));
    keys.pressEnter();
    keys.pressEnter();
    keys.pressTab();
    keys.pressKey("e");
    await until(() => focused(setup));
    await Bun.sleep(300);
    await keys.typeText("z");
    keys.pressEnter();
    await until(() => host.writes.length === 2);
    expect(host.writes[1].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[1].body.text).toBe("Axz");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("enter on an order followed immediately by d types d instead of deleting the order", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    keys.pressKey("d");
    await Bun.sleep(100);
    await setup.renderOnce();
    expect(host.writes).toHaveLength(0);
    expect(focused(setup)).toBe(true);
    keys.pressEnter();
    await until(() => host.writes.length === 1);
    expect(host.writes[0].method).toBe("PUT");
    expect(host.writes[0].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[0].body.text).toBe("Ad");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("enter, enter, tab and e with no kept edit leave no field editor open", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressTab();
    await until((frame) => frame.includes("▶ Temperament"));
    keys.pressEnter();
    keys.pressEnter();
    keys.pressTab();
    keys.pressKey("e");
    await until((frame) => frame.includes("There is no kept edit to use."));
    await Bun.sleep(150);
    await setup.renderOnce();
    expect(focused(setup)).toBe(false);
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

test("finishing a focused settings field with enter, tab and e keeps the kept order edit open and saveable", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.state.rows = ["A2", "B"];
    host.state.revision = 6;
    keys.pressEnter();
    await until((frame) => frame.includes("Orders changed.") && !focused(setup));
    host.push();
    await until((frame) => frame.includes("e use on selected row") && frame.includes("Ax"));
    keys.pressKey("j");
    keys.pressKey("k");
    keys.pressTab();
    await until((frame) => frame.includes("▶ Temperament"));
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressEnter();
    keys.pressTab();
    keys.pressKey("e");
    await until(() => focused(setup));
    await Bun.sleep(300);
    await keys.typeText("z");
    keys.pressEnter();
    await until(() => host.writes.length === 2);
    expect(host.writes[1].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[1].body.text).toBe("Axz");
  } finally { setup.renderer.destroy(); host.server.stop(true); }
}, 30_000);

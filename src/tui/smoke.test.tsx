// The terminal UI against a throwaway host (test/fixtures/tui-host.mjs: temporary agent
// folders, real stores, scripted model, fake CLI). Run with `bun run tui:test`.
import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import type { AgentHandle } from "../agent-slot.js";
import type { AgentRosterEntry, StartupAction } from "../console-lifecycle.js";
import type { MessageBody } from "../console-protocol.js";
import type { ConsoleView } from "../console.js";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { testRender } from "@opentui/solid";
import { stubAgent, stubConversations } from "../../test/agent-stub.js";
import { realConsoleWith, token as stubToken } from "../../test/console-real-host.js";
import { example } from "../../test/example.js";
import { NoConversation, type ListRow, type Selected } from "../core/conversations.js";
import type { Action } from "../core/money.js";
import { initialOperator, MESSAGE_PREFIX } from "../core/operator.js";
import { parseAgentSpec } from "../core/spec.js";
import type { AgentSpec } from "../core/types.js";
import { App } from "./app.js";

const ROOT = new URL("../../", import.meta.url);
const folder = mkdtempSync(join(tmpdir(), "tui-smoke-"));
const started: { host: ReturnType<typeof spawn>; log: string }[] = [];
afterEach(async () => {
  const hosts = started.splice(0);
  await Promise.all(hosts.map(({ host }) => {
    if (host.exitCode !== null || host.signalCode !== null) return;
    const closed = new Promise((resolve) => host.once("close", resolve));
    if (!host.killed) host.kill("SIGTERM");
    return closed;
  }));
  expect(hosts.flatMap(({ log }) => readFileSync(log, "utf8").split("\n").filter(Boolean))).toEqual([]);
}, 30_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));
// Starts one throwaway host; resolves with it and the console link it printed.
async function startHost() {
  const log = join(mkdtempSync(join(folder, "host-")), "unexpected.log");
  const host = spawn("node", [new URL("test/fixtures/tui-host.mjs", ROOT).pathname], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, TUI_HOST_UNEXPECTED: log } });
  started.push({ host, log });
  const link = await new Promise<URL>((resolve, reject) => {
    let out = "";
    host.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const printed = /console: (\S+)/.exec(out);
      if (printed) resolve(new URL(printed[1]));
    });
    host.once("exit", (code) => reject(new Error(`tui-host exited with ${code}`)));
  });
  const signal = AbortSignal.timeout(10_000);
  const ready = async () => (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${link.hash.slice("#token=".length)}` }, signal })).ok;
  try {
    while (!(await ready())) await Bun.sleep(25);
  } catch (error) {
    host.kill("SIGTERM");
    throw new Error("tui-host never had a ready agent", { cause: error });
  }
  return { host, link };
}
async function seededHost() {
  const { link } = await startHost(), token = link.hash.slice("#token=".length);
  const view = async () => (await fetch(link.origin + "/api/agents/shop", { headers: { authorization: `Bearer ${token}` } })).text();
  for (let tries = 0; !(await view()).includes("Marketplace text stays text"); tries++) {
    if (tries === 400) throw new Error("tui-host never finished its seeded work");
    await Bun.sleep(25);
  }
  return { link, token };
}

// Most tests read the root conversation, as the first TUI did: `start` opens it by ID, as a link's `c` would. A test that
// wants the default the view names passes `start: undefined`.
const ROOT_CONVERSATION = 1;
async function draw(width: number, height: number, origin: string, key: string, start: number | undefined = ROOT_CONVERSATION) {
  const opened: string[] = [];
  let quits = 0;
  const setup = await testRender(() => <App origin={origin} token={key} start={start} open={(url) => opened.push(url)} quit={() => { quits++; }} />, { width, height });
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

async function settled(d: { until: (seen: (frame: string) => boolean) => Promise<string> }) {
  let last = "";
  let same = 0;
  await d.until((frame) => {
    same = frame === last ? same + 1 : 0;
    last = frame;
    return same >= 3;
  });
}
async function openRoot(d: { until: (seen: (frame: string) => boolean) => Promise<string>; keys: { pressKey: (key: string) => void; pressEnter: () => void } }) {
  await d.until((frame) => frame.includes("Earlier conversation") && frame.includes("Background") && !frame.includes("Loading conversation"));
  await settled(d);
  const shown = await d.until(() => true);
  if (shown.includes("┐┌─ Earlier conversation") || shown.includes("┌─ Earlier conversation")) return shown;
  d.keys.pressKey("l");
  d.keys.pressKey("g");
  for (let step = 0; step < 12; step++) {
    const frame = await d.until(() => true);
    if (frame.split("\n").some((line) => line.includes("▶") && line.includes("Earlier conversation"))) break;
    d.keys.pressKey("j");
  }
  d.keys.pressEnter();
  return d.until((frame) => frame.includes("┌─ Earlier conversation"));
}

const STUB_SPEC: AgentSpec = { role: "poster", model: "faux:test", instructions: "You are Demo.", dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: "patient" } };
const SHOP_SPEC = parseAgentSpec(example("brisk-poster"));
const SAVE = { method: "PUT", url: "/api/agents/shop/spec" };
const READY: AgentRosterEntry = { id: "shop", role: "poster", generation: 1, state: "ready" };
const STARTING: AgentRosterEntry = { ...READY, state: "starting", phase: "opening" };
const INVALID = { id: "shop", role: "poster", state: "ready" } as AgentRosterEntry;
const MESSAGES = { method: "POST", url: "/api/agents/shop/messages", status: 204 };
const messaged = (text: string, steer?: true) => ({ requestId: expect.any(String), text, conversation: ROOT_CONVERSATION, ...(steer ? { steer } : {}) });
const closing: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closing.splice(0)) await close().catch(() => {}); });
async function messageHost(spec = STUB_SPEC, over: Partial<AgentHandle> = {}, coalesceMs?: number) {
  const agent = stubAgent({ transcript: async () => [{ role: "user", content: "A new bid arrived.", timestamp: 1 }], ...over }), sent: MessageBody[] = [], saved: AgentSpec[] = [], holds: (() => void)[] = [], listeners = { operator: new Set<() => void>(), other: new Set<() => void>() };
  const state = { roster: [READY], spec, held: Promise.resolve(), queued: [] as Awaited<ReturnType<AgentHandle["operator"]["queued"]>>, operator: initialOperator(), other: initialOperator(), down: undefined as Error | undefined, failed: 0, received: 0 };
  const write = async (at: "operator" | "other", edit: (orders: string[]) => void, index?: number, expected?: string, revision?: number) => {
    const now = state[at], stale = index !== undefined && (now.orders[index] !== expected || now.orderRevision !== revision);
    if (!stale) { const orders = [...now.orders]; edit(orders); state[at] = { ...now, orders, orderRevision: now.orderRevision + 1 }; }
    state.received++;
    await state.held;
    return stale ? "changed" as const : "done" as const;
  };
  const entry = (id: string, at: "operator" | "other") => ({
    id, get spec() { return state.spec; },
    saveSpec: async (next: AgentSpec) => { saved.push(next); await state.held; },
    agent: {
      ...agent,
      changes: (listener: () => void) => { listeners[at].add(listener); return () => { listeners[at].delete(listener); }; },
      operator: {
        ...agent.operator,
        state: async () => { if (state.down) { state.failed++; throw state.down; } return state[at]; },
        addOrder: async (text: string) => { await write(at, (orders) => { orders.push(text); }); },
        replaceOrder: async (index: number, expected: string, text: string, { revision }: { revision: number }) => write(at, (orders) => { orders[index] = text; }, index, expected, revision),
        removeOrder: async (index: number, expected: string, { revision }: { revision: number }) => write(at, (orders) => { orders.splice(index, 1); }, index, expected, revision),
        queued: async () => state.queued,
        withdraw: async (requestId: string) => {
          const kept = state.queued.filter((row) => row.requestId !== requestId), found = kept.length < state.queued.length;
          state.queued = kept;
          return found ? "withdrawn" as const : "not_found" as const;
        },
        message: async (input: MessageBody) => { sent.push(input); await state.held; },
      },
    },
  });
  const reads = new Set(["/api/agents", ...["", "/stream"].map((path) => `/api/agents/shop${path}?c=1`), "/api/agents/shop/conversations?section=active"]);
  const host = await realConsoleWith({ reads, coalesceMs, roster: () => state.roster }, entry("shop", "operator"), entry("other", "other"));
  const close = () => { for (const release of holds) release(); return host.close(); };
  closing.push(close);
  return {
    ...host, close, state, sent, saved, reads,
    changed() { for (const listener of [...listeners.operator, ...listeners.other]) listener(); },
    streaming: (at: "operator" | "other" = "operator") => listeners[at].size > 0,
    hold(refusal?: Error) {
      let release = () => {};
      state.held = new Promise<void>((resolve, reject) => { release = () => refusal ? reject(refusal) : resolve(); });
      state.held.catch(() => {});
      holds.push(release);
      return release;
    },
  };
}
async function reopen(host: Awaited<ReturnType<typeof messageHost>>, until: Awaited<ReturnType<typeof draw>>["until"], change: () => void) {
  host.state.roster = [{ ...READY, generation: 2, role: "worker" }];
  await until((frame) => frame.includes("shop (worker)"));
  change();
  host.changed();
}

test("keeps startup independent, switches without a view, and ignores a late view from another generation", async () => {
  let slow: AgentRosterEntry = { id: "slow", role: "worker", generation: 1, state: "starting", phase: "opening" };
  const healthy: AgentRosterEntry = { id: "healthy", role: "worker", generation: 1, state: "ready" };
  const calls: StartupAction[] = [];
  let releaseCancel = () => {}, releaseView = () => {};
  const cancelGate = new Promise<void>((resolve) => { releaseCancel = resolve; });
  const viewGate = new Promise<void>((resolve) => { releaseView = resolve; });
  let slowReads = 0, reversed = false;
  const reads = new Set(["/api/agents", "/api/agents/slow", ...["?c=1", "/stream?c=1", "/conversations?section=active"].map((path) => `/api/agents/healthy${path}`)]);
  const old = stubAgent({ transcript: async () => { slowReads++; await viewGate; return [{ role: "user", content: "OLD VIEW MUST NOT APPEAR", timestamp: 1 }]; } });
  const host = await realConsoleWith({
    reads, roster: () => reversed ? [healthy, slow] : [slow, healthy],
    startup: (request) => {
      calls.push(request);
      if (request.action === "cancel") void cancelGate.then(() => { slow = { id: "slow", generation: 1, state: "stopped", reason: "MCP handshake failed. Fix the server and retry." }; });
      else slow = { id: "slow", generation: 2, state: "ready" };
      return true;
    },
  }, { id: "slow", spec: STUB_SPEC, agent: old }, { id: "healthy", spec: STUB_SPEC, agent: stubAgent() });
  const requests = spyFetch();
  closing.push(async () => { releaseView(); requests.restore(); await host.close(); });
  requests.net.late = async (sent, reply) => { if (sent.url.endsWith("/cancel")) await cancelGate; return reply; };
  const { setup, until, keys } = await draw(90, 32, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Agent starting") && frame.includes("x cancel startup"));
    expect(slowReads).toBe(0);
    expect(requests.sent.filter((sent) => sent.url.includes("/api/agents/slow"))).toEqual([]);
    keys.pressKey("m");
    await until((frame) => frame.includes("Not queued"));
    keys.pressKey("x");
    await until((frame) => frame.includes("Sending startup request"));
    keys.pressKey("x");
    keys.pressKey(">");
    await until((frame) => frame.includes("healthy") && frame.includes("Timeline"));
    expect(calls).toEqual([{ id: "slow", generation: 1, action: "cancel" }]);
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
    expect(calls[1]).toEqual({ id: "slow", generation: 1, action: "retry" });
  } finally { releaseCancel(); releaseView(); setup.renderer.destroy(); requests.restore(); }
  expect(requests.sent.filter((sent) => sent.method !== "GET").map((sent) => sent.body)).toEqual([{ generation: 1 }, { generation: 1 }]);
  await host.expectRequests(...["cancel", "retry"].map((action) => ({ method: "POST", url: `/api/agents/slow/startup/${action}`, status: 202 })));
  await host.close();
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
  const { setup, until, keys } = await draw(130, 48, other.link.origin, key, undefined);
  try {
    await until((frame) => frame.includes("┌─ Earlier conversation") && !frame.includes("Loading conversation"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Accepted text.");
    keys.pressEnter();
    await until(() => admitted === 1);
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey(">");
    await until((frame) => frame.includes("worker") && frame.includes("Timeline"));
    await until((frame) => frame.includes("worker") && frame.includes("ACTIVE ·") && !frame.includes("Loading conversation"));
    await until((frame) => frame.includes("Background") && frame.includes("Task 22222222") && !frame.includes("Loading conversation"));
    await settled({ until });
    keys.pressKey("l");
    keys.pressKey("g");
    await moveTo({ until, keys, setup } as Awaited<ReturnType<typeof draw>>, "Background");
    keys.pressEnter();
    await until((frame) => frame.includes("┌─ Background") && !frame.includes("Loading conversation"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Other agent draft.");
    release();
    await until(() => returned === 1);
    expect(setup.captureCharFrame()).toContain("Other agent draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("<");
    await until((frame) => frame.includes("┌─ Earlier conversation") && !frame.includes("Loading conversation"));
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
    await until((frame) => frame.includes("worker") && frame.includes("ACTIVE ·") && !frame.includes("Loading conversation"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Other agent draft."));
    release();
    await until(() => returned === 2);
    expect(setup.captureCharFrame()).toContain("Other agent draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("<");
    await until((frame) => frame.includes("┌─ Earlier conversation") && !frame.includes("Loading conversation"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Accepted text. Newer unsent text."));
  } finally { release(); requests.mockRestore(); setup.renderer.destroy(); other.host.kill("SIGTERM"); }
}, 30_000);

test("draws a live agent and steers it through the console API", async () => {
  // Tall enough that the whole timeline, markdown reply included, stays in view.
  const { link, token } = await seededHost();
  const { setup, until, keys, opened, quits } = await draw(130, 64, link.origin, token);
  const timeline = await until((frame) => frame.includes("A new bid arrived"));
  expect(timeline).toContain("DEVELOPMENT · local TaskFast server · no real money");
  expect(timeline).toContain("Needs attention · 2");
  expect(timeline).toContain("UNCERTAIN accept:44444444-4444-4444-8444-444444444444");
  expect(timeline).toContain("DEAD-LETTERED event has no name");
  expect(timeline).toContain("[▸ 4 tool calls · 1 failed · 1 uncertain]");
  expect(timeline).toContain("Edit 12 product photos");
  expect(timeline).toContain("http://localhost:4000/tasks/11111111-1111-4111-8111-111111111111");
  keys.pressKey("i");
  expect(await until((frame) => frame.includes("Ready to work? yes"))).toContain("Queued messages");
  keys.pressKey("i");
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
    keys.pressKey("i"); // The agent panel (queue, readiness, tasks) is behind i.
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
    await until((frame) => frame.includes("Queued messages · 0"));
    keys.pressKey("1"); // Back to the timeline, then its last turn: the three YOU turns are long below the markdown reply.
    keys.pressKey("G");
    await until((frame) => frame.includes("Direct API steer."));
    current = await api("");
    expect(current.timeline.filter((turn) => turn.kind === "operator" && !turn.text.includes("[seed:")).map((turn) => turn.text)).toEqual([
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
    expect(current.timeline.filter((turn) => turn.kind === "operator" && !turn.text.includes("[seed:")).map((turn) => turn.text)).toEqual([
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
    keys.pressKey("i"); // The agent panel (queue, readiness, tasks) is behind i.
    await post("/paused", { value: true });
    await post("/messages", { requestId: "withdraw-followup", text: "Withdraw this follow-up." });
    await post("/messages", { requestId: "withdraw-steer", text: "Withdraw this steer.", steer: true });
    const queued = await until((frame) => frame.includes("Queued messages · 2") && frame.includes("● paused"));
    expect(queued).toContain("Follow-up · s steer · w withdraw");
    expect(queued).toContain("Steer · w withdraw");
    expect(queued).toContain("Tab focus · j/k select · w withdraw");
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
    await until((frame) => frame.includes("Queued messages · 0"));
    keys.pressKey("1"); // The narrow timeline sits above its newest turn: select the last one.
    keys.pressKey("G");
    await until((frame) => frame.includes("Keep this later follow-up."));
    expect((await current()).timeline.filter((turn) => turn.kind === "operator" && !turn.text.includes("[seed:")).map((turn) => turn.text)).toEqual(["Keep this later follow-up."]);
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
    const delivered = (await current()).timeline.filter((turn) => turn.kind === "operator" && !turn.text.includes("[seed:")).map((turn) => turn.text);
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
  const host = await messageHost();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    host.state.roster = [{ ...READY, generation: 2, state: "stopped", reason: "held" }, { id: "x", state: "ready" } as AgentRosterEntry];
    await until((frame) => frame.includes("Invalid agent"));
    expect(setup.captureCharFrame()).not.toContain("A new bid arrived");
    keys.pressKey("m");
    await until((frame) => frame.includes("Not queued"));
    expect(host.sent).toEqual([]);
    host.state.roster = [READY];
    await until((frame) => frame.includes("A new bid arrived"));
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    expect(setup.captureCharFrame()).not.toContain("Keep this draft.");
    await keys.typeText("Fresh text.");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    expect(host.sent).toEqual([messaged("Fresh text.")]);
    await host.expectRequests(MESSAGES);
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a message confirmed while the agent list is invalid does not return as a draft", async () => {
  const host = await messageHost();
  const release = host.hold();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Already queued text");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    release();
    await until((frame) => frame.includes("Invalid agent"));
    await Bun.sleep(300);
    host.state.roster = [READY];
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent") || setup.renderer.currentFocusedEditor !== null);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Already queued text");
    expect(host.sent).toEqual([messaged("Already queued text")]);
    await host.expectRequests(MESSAGES);
  } finally { release(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a draft dropped while the agent starts gets a discard notice", async () => {
  const host = await messageHost();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    host.state.roster = [{ ...READY, generation: 2, state: "starting", phase: "opening" }];
    await until((frame) => frame.includes("Agent starting"));
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Unsaved changes were discarded"));
    expect(host.sent).toEqual([]);
    await host.expectRequests();
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test.each([[204, "Follow-up queued", undefined], [400, "no conversation 1", new NoConversation(ROOT_CONVERSATION as never)]] as const)("a message answered %i after the list turned invalid still shows its result", async (status, shown, refusal) => {
  const host = await messageHost();
  const release = host.hold(refusal);
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Already queued text");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    release();
    await until((frame) => frame.includes(shown));
    expect(host.sent).toEqual([messaged("Already queued text")]);
    await host.expectRequests({ ...MESSAGES, status });
  } finally { release(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("an invalid list at first launch does not claim a draft was discarded", async () => {
  const host = await messageHost();
  host.state.roster = [INVALID];
  const { setup, until } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Invalid agent"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Unsaved changes were discarded");
    await host.expectRequests();
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("the discard notice survives the next valid list", async () => {
  const host = await messageHost();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    host.state.roster = [READY];
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("A new bid arrived"));
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Unsaved changes were discarded");
    expect(host.sent).toEqual([]);
    await host.expectRequests();
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a refusal of an earlier message shows with its own label while a newer one is pending", async () => {
  const host = await messageHost();
  const refuseFirst = host.hold(new Error("Old refusal."));
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Alpha text");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    const acceptSecond = host.hold();
    keys.pressKey("a", { ctrl: true });
    keys.pressKey("k", { ctrl: true });
    await keys.typeText("Bravo text");
    keys.pressEnter();
    await until(() => host.sent.length === 2);
    refuseFirst();
    await until((frame) => frame.includes("Old refusal."));
    expect(setup.captureCharFrame()).toContain("Alpha text");
    acceptSecond();
    await until((frame) => frame.includes("Follow-up queued") && frame.includes("Bravo text"));
    expect(host.sent).toEqual([messaged("Alpha text"), messaged("Bravo text")]);
    await host.expectRequests({ ...MESSAGES, status: 500 }, MESSAGES);
  } finally { refuseFirst(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a refusal that arrives after switching away and back does not replace a newer confirmation", async () => {
  const host = await messageHost();
  host.state.roster = [READY, { ...READY, id: "other" }];
  for (const path of ["", "/stream", "/conversations?section=active"]) host.reads.add(`/api/agents/other${path}`);
  const refuseFirst = host.hold(new Error("Old refusal."));
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Same prefix one");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    const acceptSecond = host.hold();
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
    await until(() => host.sent.length === 2);
    acceptSecond();
    await until((frame) => frame.includes("Follow-up queued"));
    refuseFirst();
    await Bun.sleep(500);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Follow-up queued");
    expect(setup.captureCharFrame()).not.toContain("Old refusal.");
    expect(host.sent).toEqual([messaged("Same prefix one"), messaged("Same prefix two")]);
    await host.expectRequests({ ...MESSAGES, status: 500 }, MESSAGES);
  } finally { refuseFirst(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a refusal of an earlier send stays visible and distinct beside a newer confirmation with the same prefix", async () => {
  const host = await messageHost();
  const refuseFirst = host.hold(new Error("Old refusal."));
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Use version A only");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    const acceptSecond = host.hold();
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    host.state.roster = [READY];
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Timeline") && frame.includes("running"));
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Use version B only");
    keys.pressEnter();
    await until(() => host.sent.length === 2);
    acceptSecond();
    await until((frame) => frame.includes("Follow-up queued"));
    refuseFirst();
    await until((frame) => frame.includes("Old refusal."));
    const frame = setup.captureCharFrame().replace(/\s+/g, " ");
    expect(frame).toContain("Follow-up queued for #2 \"Use version …\"");
    expect(frame).toContain("#1 \"Use version …\": Old refusal.");
    expect(host.sent).toEqual([messaged("Use version A only"), messaged("Use version B only")]);
    await host.expectRequests({ ...MESSAGES, status: 500 }, MESSAGES);
  } finally { refuseFirst(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a send result that arrived while the list was invalid does not appear under another agent after recovery", async () => {
  const host = await messageHost();
  const release = host.hold();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("For shop only");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    release();
    await until((frame) => frame.includes("Follow-up queued"));
    for (const path of ["", "/stream", "/conversations?section=active"]) host.reads.add(`/api/agents/other${path}`);
    host.state.roster = [{ ...READY, id: "other" }];
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("other (poster)"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).not.toContain("Follow-up queued");
    expect(host.sent).toEqual([messaged("For shop only")]);
    await host.expectRequests(MESSAGES);
  } finally { release(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("an empty focused composer is not reported as discarded work", async () => {
  const host = await messageHost();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    host.state.roster = [READY];
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Timeline") && frame.includes("running"));
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Fresh");
    keys.pressEnter();
    await until((frame) => frame.includes("Follow-up queued"));
    expect(setup.captureCharFrame()).not.toContain("Unsaved changes were discarded");
    expect(host.sent).toEqual([messaged("Fresh")]);
    await host.expectRequests(MESSAGES);
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("at 80 columns a steer result with a full preview shows its whole outcome", async () => {
  const host = await messageHost();
  const { setup, until, keys } = await draw(80, 40, host.url, stubToken);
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
    expect(frame).toContain("i list/agent");
    expect(host.sent).toEqual([messaged("Check the bids please", true)]);
    await host.expectRequests(MESSAGES);
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("at 80 columns the discard warning and a full send result are both readable", async () => {
  const host = await messageHost();
  const { setup, until, keys } = await draw(80, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    host.state.roster = [READY];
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
    expect(host.sent).toEqual([messaged("Fresh")]);
    await host.expectRequests(MESSAGES);
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
for (const status of [204, 500]) test(`a send reply (${status}) that arrives after its message was withdrawn leaves Message withdrawn`, async () => {
  const host = await messageHost();
  const release = host.hold(status === 500 ? new Error("Could not queue.") : undefined);
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Withdraw me");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    host.state.queued = [{ requestId: host.sent[0].requestId, text: "Withdraw me", mode: "followUp" }];
    keys.pressEscape();
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    host.state.roster = [READY];
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("Earlier conversation"));
    keys.pressKey("i"); // Recovery starts the UI over with the agent panel closed.
    await until((frame) => frame.includes("Withdraw me"));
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
    await until(() => host.sent.length === 2);
    expect(host.sent[1].requestId).not.toBe(host.sent[0].requestId);
    expect(host.sent).toEqual([messaged("Withdraw me"), messaged("Withdraw me")]);
    await host.expectRequests({ ...MESSAGES, status }, { ...MESSAGES, method: "DELETE", url: `${MESSAGES.url}/${host.sent[0].requestId}` }, { ...MESSAGES, status });
  } finally { release(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("at 80x24, paused and frozen, the discard warning, the wrapped send result and the key hints use separate rows", async () => {
  const host = await messageHost();
  host.state.operator = { ...host.state.operator, paused: true, frozen: true };
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("SPENDING FROZEN"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Keep this draft.");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent"));
    host.state.roster = [READY];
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
    expect(frame).toContain("i list/agent");
    expect(host.sent).toEqual([messaged("Check the bids please", true)]);
    await host.expectRequests(MESSAGES);
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a later send of the same text shows its own error after the earlier message was withdrawn", async () => {
  const host = await messageHost();
  host.hold(new Error("Reply lost."))();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("i"); // The agent panel (queue, readiness, tasks) is behind i.
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Same text");
    keys.pressEnter();
    await until((frame) => frame.includes("Reply lost."));
    host.hold(new Error("Still disconnected."))();
    await reopen(host, until, () => { host.state.queued = [{ requestId: host.sent[0].requestId, text: "Same text", mode: "followUp" }]; });
    await until((frame) => frame.includes("Queued messages · 1"));
    for (let i = 0; i < 4 && !setup.captureCharFrame().includes("▶ Follow-up"); i++) { keys.pressTab(); await setup.renderOnce(); }
    keys.pressKey("w");
    await until((frame) => frame.includes("Message withdrawn"));
    keys.pressKey("m");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressEnter();
    await until(() => host.sent.length === 2);
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(host.sent[1].requestId).not.toBe(host.sent[0].requestId);
    expect(setup.captureCharFrame()).toContain("Still disconnected.");
    expect(host.sent).toEqual([messaged("Same text"), messaged("Same text")]);
    await host.expectRequests({ ...MESSAGES, status: 500 }, { ...MESSAGES, method: "DELETE", url: `${MESSAGES.url}/${host.sent[0].requestId}` }, { ...MESSAGES, status: 500 });
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("at 80x24, paused and frozen, Settings keeps its key hints and send result with five orders", async () => {
  const host = await messageHost(SHOP_SPEC);
  host.state.operator = { ...host.state.operator, paused: true, frozen: true, orders: ["Order one.", "Order two.", "Order three.", "Order four.", "Order five."] };
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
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
    expect(host.sent).toEqual([messaged("Check the bids please", true)]);
    await host.expectRequests(MESSAGES);
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("at 80x24 a much longer prompt leaves all five standing orders, the key hints and the send result on screen", async () => {
  const host = await messageHost({ ...STUB_SPEC, instructions: Array.from({ length: 400 }, (_, at) => `Prompt line ${at + 1}.`).join("\n") });
  const orders = ["Order one.", "Order two.", "Order three.", "Order four.", "Order five."];
  host.state.operator = { ...host.state.operator, paused: true, frozen: true, orders };
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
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
    expect(orders.filter((order) => frame.includes(order))).toEqual(orders);
    expect(frame.replace(/\s+/g, " ")).toContain("read after the current tool round, or on resume.");
    expect(frame).toContain("tab orders/fields");
    expect(frame).toMatch(/^│Prompt line 1\. /m);
    await host.expectRequests(MESSAGES);
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
const tenOrders = Array.from({ length: 10 }, (_, at) => `Order ${at + 1}.`);
test("at 80x24 with ten orders, the new-order editor and its typed text are on screen at once and after a roster refresh", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  let release = () => {};
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    const roster = host.holdRoster();
    release = roster.release;
    await until(roster.held);
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    release();
    const seen = host.listings();
    await until(() => host.listings() >= seen + 2);
    await until((frame) => frame.includes("Visible words"));
  } finally { release(); setup.renderer.destroy(); }
  await host.done();
}, 30_000);
test("at 80x24 a live update that wraps the first order keeps the new-order draft on screen", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  let release = () => {};
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    const roster = host.holdRoster();
    release = roster.release;
    await until(roster.held);
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    await until(() => host.streaming());
    host.push(["Long words ".repeat(12), ...tenOrders.slice(1, 9), "Marker ten."]);
    await until((frame) => frame.includes("Marker ten.") && frame.includes("Visible words"));
  } finally { release(); setup.renderer.destroy(); }
  await host.done();
}, 30_000);
test("at 80x24 an unchanged roster refresh leaves a mouse scroll up to the first order alone", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    await until((frame) => !frame.includes(" Standing orders · a add"));
    for (let tries = 0; tries < 20; tries++) await setup.mockMouse.scroll(10, 12, "up");
    await until((frame) => frame.includes("1. Order 1."));
    const seen = host.listings();
    await until(() => host.listings() >= seen + 2);
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("1. Order 1.");
    expect(setup.captureCharFrame()).toContain(" Standing orders · a add");
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);
test("at 80x24 a live update that edits the first order without wrapping leaves a mouse scroll up to it alone, and a reopened editor still scrolls into view", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    await until((frame) => !frame.includes(" Standing orders · a add"));
    for (let tries = 0; tries < 20; tries++) await setup.mockMouse.scroll(10, 12, "up");
    await until((frame) => frame.includes("1. Order 1."));
    await until(() => host.streaming());
    host.push(["Edited 1.", ...tenOrders.slice(1)]);
    await until((frame) => frame.includes("1. Edited 1."));
    await Bun.sleep(400);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("1. Edited 1.");
    expect(setup.captureCharFrame()).toContain(" Standing orders · a add");
    keys.pressEscape();
    await until(() => setup.renderer.currentFocusedEditor === null);
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await Bun.sleep(400);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("New standing order; enter adds it");
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);
test("at 80x24 a freeze banner that appears under an open new-order editor keeps the draft on screen", async () => {
  const host = await ordersHost(tenOrders);
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    await until(() => host.streaming());
    host.push(tenOrders, 5, { paused: true, frozen: true });
    await until((frame) => frame.includes("SPENDING FROZEN"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Visible words");
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);
test("at 80x24 a notice that appears under an open new-order editor keeps the draft on screen", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    const release = host.hold(new Error("The order is too long for the agent to carry out, so it was not added. Shorten it to one clear instruction, then press enter to add it again."));
    keys.pressKey("d");
    await until(() => host.state.received === 1);
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    release();
    await until((frame) => frame.includes("press enter to add it again"));
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Visible words");
  } finally { setup.renderer.destroy(); }
  await host.done(["DELETE", 0, { expect: "Order 1.", revision: 5 }, 500]);
}, 30_000);
test("at 80x24 with ten orders, a refused add keeps its own submitted text on screen and focused", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    const roster = host.holdRoster();
    await until(roster.held);
    host.state.roster = [STARTING];
    keys.pressEnter();
    await until((frame) => frame.includes("agent is not ready") && !frame.includes("Not sent:"));
    host.state.roster = [READY];
    await Bun.sleep(300);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Visible words");
    expect(focused(setup)).toBe(true);
    roster.release();
  } finally { setup.renderer.destroy(); }
  await host.done(["POST", undefined, { text: "Visible words" }, 409]);
}, 30_000);
test("at 80x24 an unchanged live view leaves a mouse scroll up to the first order alone", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => setup.renderer.currentFocusedEditor !== null);
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    await until((frame) => !frame.includes(" Standing orders · a add"));
    for (let tries = 0; tries < 20; tries++) await setup.mockMouse.scroll(10, 12, "up");
    await until((frame) => frame.includes("1. Order 1."));
    await until(() => host.streaming());
    await until(host.repush());
    await Bun.sleep(400);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("1. Order 1.");
    expect(setup.captureCharFrame()).toContain(" Standing orders · a add");
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);
test("on Settings at 80 columns a long notice wraps on its own row and the key hints stay", async () => {
  const host = await messageHost(SHOP_SPEC);
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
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
    expect(frame.replace(/\s+/g, " ")).toContain("must be one of patient, brisk, exacting, easygoing, curt");
    expect(frame).toContain("tab orders/fields");
    expect(host.saved).toEqual([]);
    await host.expectRequests({ ...SAVE, status: 400 });
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("pressing Enter twice while a message is pending makes one request and still shows its result", async () => {
  const host = await messageHost();
  const release = host.hold();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("Only once");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    keys.pressEnter();
    await Bun.sleep(300);
    release();
    await until((frame) => frame.includes("Follow-up queued"));
    expect(host.sent).toEqual([messaged("Only once")]);
    await host.expectRequests(MESSAGES);
  } finally { release(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("a message result does not erase the warning that a later draft was discarded", async () => {
  const host = await messageHost();
  const release = host.hold();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline") && frame.includes("A new bid arrived"));
    keys.pressKey("m");
    await until((frame) => frame.includes("Your message to the agent"));
    await keys.typeText("First text");
    keys.pressEnter();
    await until(() => host.sent.length === 1);
    await keys.typeText(" and a different draft");
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent") && frame.includes("Unsaved changes were discarded"));
    release();
    await until((frame) => frame.includes("Follow-up queued"));
    expect(setup.captureCharFrame()).toContain("Unsaved changes were discarded");
    host.state.roster = [READY];
    await until((frame) => !frame.includes("Invalid agent") && frame.includes("A new bid arrived"));
    expect(setup.captureCharFrame()).toContain("Unsaved changes were discarded");
    expect(host.sent).toEqual([messaged("First text")]);
    await host.expectRequests(MESSAGES);
  } finally { release(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);
test("an invalid agent list closes a limit edit and discards it, so a later save keeps the saved cap", async () => {
  const host = await messageHost(SHOP_SPEC);
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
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
    host.state.roster = [INVALID];
    await until((frame) => frame.includes("Invalid agent") && frame.includes("Unsaved changes were discarded"));
    host.state.roster = [READY];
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
    await until(() => host.saved.length === 1);
    expect(host.saved).toEqual([{ ...SHOP_SPEC, limits: { ...SHOP_SPEC.limits, dailyUsd: 60 } }]);
    await host.expectRequests({ ...SAVE, status: 204 });
  } finally { setup.renderer.destroy(); }
  await host.close();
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
    await openRoot({ until, keys });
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
    await openRoot({ until, keys });
    keys.pressKey("i"); // The agent panel (queue, readiness, tasks) is behind i.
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
    keys.pressKey("i"); // The agent panel (queue, readiness, tasks) is behind i.
    await until((frame) => frame.includes("Queued messages · 1"));
    keys.pressTab();
    keys.pressTab();
    await until((frame) => frame.includes("▶ Follow-up"));
    keys.pressKey("w");
    await until((frame) => frame.includes("The agent already has this message."));
    expect(statuses).toEqual([409]);
    expect((await current()).timeline.filter((turn) => turn.kind === "operator" && !turn.text.includes("[seed:")).map((turn) => turn.text)).toEqual(["Placement wins this withdrawal."]);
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
  const { link, token } = await seededHost();
  const { setup, until, keys } = await draw(90, 40, link.origin, token);
  const narrow = await until((frame) => frame.includes("i list/agent"));
  expect(narrow).not.toContain("Ready to work?");
  expect(narrow).not.toContain("Needs attention");
  keys.pressKey("i");
  await until((frame) => frame.includes("Conversations · n new") && !frame.includes("Ready to work?"));
  keys.pressKey("i");
  await until((frame) => frame.includes("Ready to work?"));
  keys.pressKey("a");
  await until((frame) => frame.includes("Needs attention"));
  setup.renderer.destroy();
}, 30_000);

// gh#120: orders guide the agent; a dollar amount in a new order says so.
test("says orders are not enforced, and hints at limits while a new order names a dollar amount", async () => {
  const { link, token } = await seededHost();
  const { setup, until, keys } = await draw(130, 48, link.origin, token);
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
  await until((frame) => frame.includes("Earlier conversation"));
  keys.pressKey("i");
  await until((frame) => frame.includes("Ready to work? yes"));
  other.host.kill("SIGTERM");
  const down = await until((frame) => frame.includes("Can't reach the console"));
  expect(down).not.toContain("Ready to work? yes");
  keys.pressKey("r");
  await until((frame) => frame.includes("Can't reach the console"));
  setup.renderer.destroy();
}, 30_000);

test("says it can't reach the console, and retries", async () => {
  const { setup, until, keys } = await draw(100, 20, "http://127.0.0.1:9", stubToken);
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
  const host = await messageHost(SHOP_SPEC);
  const requests = spyFetch();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    keys.pressKey("2");
    keys.pressTab();
    await until((frame) => frame.includes("agent.json"));
    keys.pressEnter();
    await until(() => setup.renderer.currentFocusedEditor !== null);
    keys.pressKey("a", { ctrl: true });
    keys.pressKey("k", { ctrl: true });
    await keys.typeText("curt");
    keys.pressEnter();
    await until((frame) => frame.includes("Unsaved changes") && setup.renderer.currentFocusedEditor === null);
    keys.pressKey("s", { ctrl: true });
    await until((frame) => frame.includes("Save agent.json and reopen only this agent?"));
    host.state.spec = { ...SHOP_SPEC, limits: { ...SHOP_SPEC.limits, dailyUsd: 40 } };
    keys.pressKey("y");
    await until((frame) => frame.includes("Limits changed elsewhere"));
    await Bun.sleep(300);
    expect(host.saved).toEqual([]);
    expect(requests.sent.filter((sent) => sent.method === "PUT").map((sent) => sent.body)).toEqual([{ ...SHOP_SPEC, dials: { ...SHOP_SPEC.dials, temperament: "curt" }, expectLimits: SHOP_SPEC.limits }]);
    expect(setup.captureCharFrame()).toContain("Unsaved changes");
    await host.expectRequests({ ...SAVE, status: 409 });
  } finally { requests.restore(); setup.renderer.destroy(); }
  await host.close();
}, 30_000);

test("clears the sent settings draft when the reopen arrives before the save is acknowledged", async () => {
  const host = await messageHost(SHOP_SPEC);
  const release = host.hold();
  const requests = spyFetch();
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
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
    await until(() => host.saved.length === 1);
    host.state.spec = host.saved[0];
    await reopen(host, until, () => { host.state.operator = { ...host.state.operator, orders: ["Reopened."] }; });
    await until((frame) => frame.includes("Reopened."));
    release();
    await until((frame) => frame.includes("Saved. Only this agent reopened."));
    expect(setup.captureCharFrame()).not.toContain("Unsaved changes");
    expect(host.saved).toEqual([{ ...SHOP_SPEC, limits: { ...SHOP_SPEC.limits, perJobUsd: 25 } }]);
    expect(requests.sent.filter((sent) => sent.method === "PUT").map((sent) => sent.body)).toEqual([{ ...SHOP_SPEC, limits: { ...SHOP_SPEC.limits, perJobUsd: 25 }, expectLimits: SHOP_SPEC.limits }]);
    await host.expectRequests({ ...SAVE, status: 204 });
  } finally { release(); requests.restore(); setup.renderer.destroy(); }
  await host.close();
}, 60_000);

async function ordersHost(rows: string[], revision = 5, operator: Partial<ConsoleView["operator"]> = {}) {
  const host = await messageHost(SHOP_SPEC, {}, 5), requests = spyFetch(), { state } = host;
  closing.push(async () => requests.restore());
  const show = (orders = state.operator.orders, orderRevision = state.operator.orderRevision, next: Partial<ConsoleView["operator"]> = {}) => { state.operator = { ...state.operator, ...next, orders, orderRevision }; };
  show(rows, revision, operator);
  const listings = () => requests.sent.filter((sent) => sent.url.endsWith("/api/agents") && sent.status === 200).length;
  return {
    ...host, requests, show, listings,
    get writes() { return requests.sent.filter((sent) => sent.url.includes("/orders")).map(({ method, url, body }) => ({ method, path: new URL(url).pathname, body })); },
    push(...next: Parameters<typeof show>) { show(...next); host.changed(); },
    repush() {
      state.queued = [...state.queued, { requestId: `waiting-${state.queued.length + 1}`, text: "Later.", mode: "followUp" }];
      show(undefined, undefined, { paused: true });
      host.changed();
      return (frame: string) => frame.includes(`paused · ${state.queued.length} waiting`);
    },
    holdRoster() {
      let release = () => {}, held = false;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      closing.push(async () => release());
      requests.net.late = async (sent, reply) => { if (!held && sent.url.endsWith("/api/agents")) { held = true; await gate; } return reply; };
      return { release, held: () => held };
    },
    async done(...expected: [method: string, at: number | undefined, body: object, status: number][]) {
      if (!state.failed) {
        const views = requests.sent.filter((sent) => sent.method === "GET" && /\/api\/agents\/[^/?]+(\?c=\d+)?$/.test(sent.url)).map((sent) => sent.url);
        expect(views).toEqual([...new Set(views)]);
      }
      const path = (at?: number) => `/api/agents/shop/orders${at === undefined ? "" : `/${at}`}`;
      expect(this.writes).toEqual(expected.map(([method, at, body]) => ({ method, path: path(at), body })));
      await host.expectRequests(...expected.map(([method, at, , status]) => ({ method, url: path(at), status })));
      requests.restore();
      await host.close();
    },
  };
}
async function openOrders(host: Awaited<ReturnType<typeof ordersHost>>, rowText?: string) {
  const drawn = await draw(130, 40, host.url, stubToken);
  try {
    await drawn.until((frame) => frame.includes("Timeline"));
    await drawn.until(() => host.streaming());
    drawn.keys.pressKey("2");
    if (rowText) await drawn.until((frame) => frame.includes(rowText));
  } catch (error) { drawn.setup.renderer.destroy(); throw error; }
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
    await until(() => host.state.received >= 1);
    await Bun.sleep(300);
    expect(host.writes).toHaveLength(1);
    expect(focused(setup)).toBe(true);
    release();
    await until((frame) => frame.includes("Order added.") && !focused(setup));
  } finally { setup.renderer.destroy(); }
  await host.done(["POST", undefined, { text: "Skip phone jobs" }, 204]);
}, 30_000);

test("a rejected add keeps the typed text in the open line", async () => {
  const host = await ordersHost([]);
  const { setup, until, keys } = await openOrders(host);
  try {
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Skip phone jobs");
    const roster = host.holdRoster();
    await until(roster.held);
    host.state.roster = [STARTING];
    keys.pressEnter();
    const frame = await until((shown) => shown.includes("agent is not ready") && !shown.includes("Not sent:"));
    expect(frame).toContain("Skip phone jobs");
    expect(focused(setup)).toBe(true);
    host.state.roster = [READY];
    roster.release();
  } finally { setup.renderer.destroy(); }
  await host.done(["POST", undefined, { text: "Skip phone jobs" }, 409]);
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
    await until(() => host.state.received === 1);
    await keys.typeText("C");
    release();
    await until((frame) => frame.includes("Order saved."));
    await until(host.repush());
    await Bun.sleep(200);
    expect(focused(setup)).toBe(true);
    keys.pressEnter();
    await until(() => host.state.received === 2);
    expect(host.writes.map((write) => write.body)).toEqual([{ expect: "A", text: "AB", revision: 5 }, { expect: "AB", text: "ABC", revision: 6 }]);
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 204], ["PUT", 0, { expect: "AB", text: "ABC", revision: 6 }, 204]);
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
    await until(() => host.state.received === 1);
    await until(host.repush());
    await Bun.sleep(300);
    expect(focused(setup)).toBe(true);
    release();
    await until((frame) => frame.includes("Order saved.") && !focused(setup) && frame.includes("1. AB"));
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 204]);
}, 30_000);

test("a held delete above an open edit moves the edit to the conflict box and sends no PUT", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "2. B");
  try {
    const release = host.hold();
    keys.pressKey("d");
    await until(() => host.state.received === 1);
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
  } finally { setup.renderer.destroy(); }
  await host.done(["DELETE", 0, { expect: "A", revision: 5 }, 204]);
}, 30_000);

test("a 409 keeps the order draft in a conflict box, refuses e until a newer list arrives, then carries it with that list's revision", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    host.show(["A2"], 6);
    keys.pressEnter();
    await until((frame) => frame.includes("list refreshing") && frame.includes("AB") && !focused(setup));
    keys.pressKey("e");
    await Bun.sleep(300);
    expect(host.writes).toHaveLength(1);
    expect(focused(setup)).toBe(false);
    host.push();
    await until((frame) => frame.includes("1. A2") && frame.includes("e use on selected row"));
    keys.pressKey("j");
    keys.pressKey("e");
    await until(() => focused(setup));
    keys.pressEnter();
    await until(() => host.state.received === 2);
    expect(host.writes[1].body).toEqual({ expect: "A2", text: "AB", revision: 6 });
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 409], ["PUT", 0, { expect: "A2", text: "AB", revision: 6 }, 204]);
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
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);

test("a view older than the shown orders revision is ignored", async () => {
  const host = await ordersHost(["A"]);
  let streamed = "";
  host.requests.net.late = async (sent, reply) => {
    if (!sent.url.includes("/stream")) return reply;
    const [shown, seen] = reply.body!.tee(), decoder = new TextDecoder();
    void seen.pipeTo(new WritableStream({ write(chunk) { streamed += decoder.decode(chunk, { stream: true }); } })).catch(() => {});
    return new Response(shown, reply);
  };
  const drawn = await openOrders(host, "1. A"), { setup, until } = drawn;
  try {
    host.push(["A", "N"], 7);
    await until((frame) => frame.includes("2. N"));
    host.push(["A"], 6);
    await until(() => /"orderRevision":6\b.*\n\n/.test(streamed));
    await settled(drawn);
    expect(setup.captureCharFrame()).toContain("2. N");
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);

test("a delete reply before its live list leaves the next delete on the revision of the rows shown", async () => {
  const host = await ordersHost(["X", "X"]);
  const { setup, until, keys } = await openOrders(host, "2. X");
  try {
    const release = host.hold();
    keys.pressKey("d");
    await until(() => host.state.received === 1);
    release();
    await until((frame) => frame.includes("Order removed."));
    keys.pressKey("g");
    keys.pressKey("d");
    await Bun.sleep(400);
    expect(host.state.operator.orders).toEqual(["X"]);
  } finally { setup.renderer.destroy(); }
  await host.done(["DELETE", 0, { expect: "X", revision: 5 }, 204], ["DELETE", 0, { expect: "X", revision: 5 }, 409]);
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
    await until(() => host.state.received === 1);
    await keys.typeText("C");
    host.show([], 7);
    host.push();
    await until((frame) => frame.includes("None yet"));
    release();
    const frame = await until((shown) => shown.includes("ABC") && shown.includes("e use on selected row") && !focused(setup));
    expect(frame).toContain("esc discard");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 204]);
}, 30_000);

test("a rejection of a request sent at an older revision records that revision, so the newer list already shown can be carried onto", async () => {
  const host = await ordersHost(["A"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    host.show(["A", "N"], 6);
    host.push();
    await until((frame) => frame.includes("2. N") || focused(setup) && frame.includes("N"));
    await Bun.sleep(200);
    keys.pressEnter();
    const frame = await until((shown) => shown.includes("Orders changed.") && shown.includes("AB"));
    expect(frame).toContain("e use on selected row");
    expect(frame).not.toContain("list refreshing");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 409]);
}, 30_000);

test("a late refusal from the agent left behind does not block recovery on the agent now selected", async () => {
  const host = await ordersHost(["A"]), other = "/api/agents/other";
  const release = host.hold();
  host.state.roster = [READY, { ...READY, id: "other" }];
  host.state.other = { ...host.state.other, orders: ["B1", "B2"], orderRevision: 2 };
  for (const read of [other, `${other}/stream`, `${other}/conversations?section=active`]) host.reads.add(read);
  const { setup, until, keys } = await draw(130, 40, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    await until(() => host.streaming());
    keys.pressKey("2");
    await until((frame) => frame.includes("1. A"));
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("B");
    host.show(["N"], 6);
    keys.pressEnter();
    await until(() => host.state.received === 1);
    keys.pressEscape();
    await until(() => !focused(setup));
    keys.pressKey(">");
    await until((frame) => frame.includes("m to write to other"));
    await until(() => host.streaming("other"));
    keys.pressKey("2");
    await until((frame) => frame.includes("2. B2"));
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    release();
    await Bun.sleep(400);
    host.state.other = { ...host.state.other, orders: ["B1"], orderRevision: 3 };
    host.changed();
    const frame = await until((shown) => shown.includes("B2x") && !focused(setup));
    expect(frame).toContain("e use on selected row");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 409]);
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
    await until(() => host.state.received === 1);
    keys.pressEscape();
    await until(() => !focused(setup));
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("C");
    release();
    await until((frame) => frame.includes("Order saved."));
    await until(host.repush());
    await Bun.sleep(300);
    keys.pressEnter();
    await until((frame) => frame.includes("Orders changed.") && frame.includes("AC"));
    const frame = await until((shown) => shown.includes("e use on selected row"));
    expect(frame).not.toContain("list refreshing");
    keys.pressKey("j");
    keys.pressKey("e");
    await until(() => focused(setup));
    keys.pressEnter();
    await until(() => host.state.received === 3);
    expect(host.writes[2].body).toEqual({ expect: "AB", text: "AC", revision: 6 });
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 204], ["PUT", 0, { expect: "A", text: "AC", revision: 5 }, 409], ["PUT", 0, { expect: "AB", text: "AC", revision: 6 }, 204]);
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
    host.show(["A", "B"], 6);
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
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);

test("a lost add reply keeps the text, says it may have been saved and needs ctrl+r before the add is sent again", async () => {
  const host = await ordersHost([]);
  host.requests.net.late = async (sent, reply) => sent.method === "POST" ? new Response("bad gateway", { status: 502 }) : reply;
  const { setup, until, keys } = await openOrders(host);
  try {
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Skip phone jobs");
    keys.pressEnter();
    const frame = await until((shown) => shown.includes("may have been saved, check the list"));
    expect(frame).toContain("Skip phone jobs");
    host.requests.net.late = async (_sent, reply) => reply;
    keys.pressEnter();
    await Bun.sleep(400);
    expect(host.writes).toHaveLength(1);
    keys.pressKey("r", { ctrl: true });
    await until(() => host.state.received === 2);
  } finally { setup.renderer.destroy(); }
  await host.done(["POST", undefined, { text: "Skip phone jobs" }, 204], ["POST", undefined, { text: "Skip phone jobs" }, 204]);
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
    await until(() => host.state.received === 1);
    host.show([], 7);
    host.push();
    const shown = await until((frame) => frame.includes("None yet"));
    expect(shown).toContain("AB");
    expect(focused(setup)).toBe(true);
    await keys.typeText("C");
    release();
    await until((frame) => frame.includes("ABC") && frame.includes("e use on selected row") && !focused(setup));
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "AB", revision: 5 }, 204]);
}, 30_000);

test("a delete reply that displaced an edit offers e only after a list newer than that reply arrives", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "2. B");
  try {
    const release = host.hold();
    keys.pressKey("d");
    await until(() => host.state.received === 1);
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
  } finally { setup.renderer.destroy(); }
  await host.done(["DELETE", 0, { expect: "A", revision: 5 }, 204]);
}, 30_000);

test("a kept add draft survives a dropped stream and a failed poll", async () => {
  const host = await ordersHost([]);
  const { setup, until, keys } = await openOrders(host);
  try {
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Skip phone jobs");
    host.state.down = new Error("host down");
    host.changed();
    await until((frame) => frame.includes("Can't reach the console"));
    host.state.down = undefined;
    const frame = await until((shown) => shown.includes("Standing orders") && focused(setup));
    expect(frame).toContain("Skip phone jobs");
    await keys.typeText(" today");
    await until((shown) => shown.includes("Skip phone jobs today"));
  } finally { setup.renderer.destroy(); }
  await host.expectRequests({ method: "GET", url: "/api/agents/shop?c=1", status: 500 });
  await host.done();
}, 30_000);

test("at 80x24 with ten orders, a kept add draft is on screen after a dropped stream and a failed poll", async () => {
  const host = await ordersHost(tenOrders, 5, { paused: true, frozen: true });
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("SPENDING FROZEN"));
    await until(() => host.streaming());
    keys.pressKey("2");
    await until((frame) => frame.includes("Standing orders"));
    keys.pressKey("a");
    await until(() => focused(setup));
    await keys.typeText("Visible words");
    await until((frame) => frame.includes("Visible words"));
    host.state.down = new Error("host down");
    host.changed();
    await until((frame) => frame.includes("Can't reach the console"));
    host.state.down = undefined;
    await until((frame) => !frame.includes("Can't reach the console") && focused(setup));
    await Bun.sleep(400);
    await setup.renderOnce();
    expect(setup.captureCharFrame()).toContain("Visible words");
  } finally { setup.renderer.destroy(); }
  await host.expectRequests({ method: "GET", url: "/api/agents/shop?c=1", status: 500 });
  await host.done();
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
    await until(() => host.state.received === 1);
    keys.pressKey("a", { ctrl: true });
    host.push([...host.state.operator.orders, "second"]);
    await until((frame) => frame.includes("2. second") && frame.includes("ABCDEx") && focused(setup));
    await keys.typeText("Z");
    release();
    await until((frame) => frame.includes("Order saved."));
    expect(host.writes.at(-1)!.body.text).toBe("ABCDEx");
    await until((frame) => frame.includes("ZABCDEx") || frame.includes("e use on selected row"));
    expect(setup.captureCharFrame()).toContain("ZABCDEx");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "ABCDE", text: "ABCDEx", revision: 5 }, 204]);
}, 30_000);

test("e, j and Enter sent together open the kept edit and leave its draft alone", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.show(["A2", "B"], 6);
    keys.pressEnter();
    await until((frame) => frame.includes("Orders changed.") && !focused(setup));
    host.push();
    await until((frame) => frame.includes("e use on selected row") && frame.includes("Ax"));
    keys.pressKey("j");
    keys.pressKey("k");
    keys.pressKey("e");
    keys.pressKey("j");
    keys.pressEnter();
    await until(() => host.state.received === 2);
    expect(host.writes[1].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[1].body.text).toBe("Axj");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "Ax", revision: 5 }, 409], ["PUT", 0, { expect: "A2", text: "Axj", revision: 6 }, 204]);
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
    host.show(["B", "C"], 6);
    const release = host.hold();
    keys.pressEnter();
    await until(() => host.state.received === 1);
    host.push(["B", "C"], 6);
    await until((frame) => frame.includes("1. B") && !frame.includes("3. C"));
    release();
    const frame = await until((shown) => shown.includes("Order added."));
    expect(frame).not.toContain("▶ 2. C");
  } finally { setup.renderer.destroy(); }
  await host.done(["POST", undefined, { text: "D" }, 204]);
}, 30_000);

test("the kept edit box shows on an 80x24 screen with 18 orders", async () => {
  const rows = Array.from({ length: 18 }, (_, at) => `o${at + 1}`);
  const host = await ordersHost(rows);
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  try {
    await until((frame) => frame.includes("Timeline"));
    await until(() => host.streaming());
    keys.pressKey("2");
    await until((frame) => frame.includes("1. o1"));
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.show(["p1", ...rows.slice(1)], 6);
    keys.pressEnter();
    await until(() => host.state.received === 1 && !focused(setup));
    host.push();
    const frame = await until((shown) => shown.includes("list refreshing") || shown.includes("e use on selected row"));
    expect(frame).toContain("o1x");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "o1", text: "o1x", revision: 5 }, 409]);
}, 30_000);

for (const [label, typed, overflow, leak] of [
  ["a long kept edit shows one preview line and leaves the selected row and prompt panel intact at 80x24", "x".repeat(1000), "x".repeat(80), "xxxxxxxx"],
  ["a kept edit of double-width characters stays on one preview line at 80x24", "界".repeat(60), "界".repeat(60), "界"],
] as const) {
  test(label, async () => {
    const host = await ordersHost(["A", "B"]);
    const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
    try {
      await until((frame) => frame.includes("Timeline"));
      await until(() => host.streaming());
      keys.pressKey("2");
      await until((frame) => frame.includes("1. A"));
      keys.pressEnter();
      await until(() => focused(setup));
      keys.pressKey("e", { ctrl: true });
      await keys.typeText(typed);
      host.show(["A2", "B"], 6);
      keys.pressEnter();
      await until(() => host.state.received === 1 && !focused(setup));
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
    } finally { setup.renderer.destroy(); }
    await host.done(["PUT", 0, { expect: "A", text: `A${typed}`.slice(0, 1000), revision: 5 }, 409]);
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
    host.show(["A2", "B"], 6);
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
    await until(() => host.state.received === 2);
    expect(host.writes[1].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[1].body.text).toBe("Axz");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "Ax", revision: 5 }, 409], ["PUT", 0, { expect: "A2", text: "Axz", revision: 6 }, 204]);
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
    await until(() => host.state.received === 1);
    expect(host.writes[0].method).toBe("PUT");
    expect(host.writes[0].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[0].body.text).toBe("Ad");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "Ad", revision: 5 }, 204]);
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
  } finally { setup.renderer.destroy(); }
  await host.done();
}, 30_000);

test("finishing a focused settings field with enter, tab and e keeps the kept order edit open and saveable", async () => {
  const host = await ordersHost(["A", "B"]);
  const { setup, until, keys } = await openOrders(host, "1. A");
  try {
    keys.pressEnter();
    await until(() => focused(setup));
    keys.pressKey("e", { ctrl: true });
    await keys.typeText("x");
    host.show(["A2", "B"], 6);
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
    await until(() => host.state.received === 2);
    expect(host.writes[1].path).toBe("/api/agents/shop/orders/0");
    expect(host.writes[1].body.text).toBe("Axz");
  } finally { setup.renderer.destroy(); }
  await host.done(["PUT", 0, { expect: "A", text: "Ax", revision: 5 }, 409], ["PUT", 0, { expect: "A2", text: "Axz", revision: 6 }, 204]);
}, 30_000);

// ---- plan 7.12 TUI: many equal conversations, against the throwaway host (real event delivery and check-in) ----
type Row = { id: number; kind: string; title: string; taskId?: string };
// Reads one list section through the console API, as the TUI does.
async function section(on: { link: URL }, name: "needs" | "active" | "done"): Promise<Row[]> {
  const key = on.link.hash.slice("#token=".length);
  const response = await fetch(`${on.link.origin}/api/agents/shop/conversations?section=${name}`, { headers: { authorization: `Bearer ${key}` } });
  return ((await response.json()) as { rows: Row[] }).rows;
}
async function conversationsOf(on: { link: URL }) {
  for (let tries = 0; tries < 200; tries++) {
    const job = (await section(on, "active")).find((row) => row.taskId?.startsWith("22222222"));
    const checkin = (await section(on, "active")).find((row) => row.kind === "background" && row.title === "Background");
    if (job && checkin) return { job, checkin };
    await Bun.sleep(100);
  }
  throw new Error("the host never opened its job and Background conversations");
}
async function finishChat(on: { link: URL }, text: string) {
  const headers = { authorization: `Bearer ${on.link.hash.slice("#token=".length)}`, "content-type": "application/json" };
  const base = `${on.link.origin}/api/agents/shop`;
  const made = await (await fetch(`${base}/conversations`, { method: "POST", headers, body: JSON.stringify({ requestId: crypto.randomUUID(), text }) })).json() as { id: number };
  const view = await (await fetch(base, { headers })).json() as { conversations: { revision: number } };
  const archived = await fetch(`${base}/conversations/${made.id}`, { method: "POST", headers, body: JSON.stringify({ action: "archive", revision: view.conversations.revision }) });
  expect(archived.ok).toBe(true);
  for (let tries = 0; tries < 200; tries++) {
    if ((await section(on, "done")).some((row) => row.id === made.id)) return made.id;
    await Bun.sleep(100);
  }
  throw new Error("the finished chat never reached the Done section");
}
const JOB_REPLY = "New bid on the copywriting job.";
const CHECKIN_REPLY = "Checked the marketplace: two open tasks, nothing new to bid on.";
async function hostQuiet(on: { link: URL }) {
  const headers = { authorization: `Bearer ${on.link.hash.slice("#token=".length)}` };
  const view = async (query = "") => await (await fetch(`${on.link.origin}/api/agents/shop${query}`, { headers })).json() as ConsoleView;
  for (let tries = 0; tries < 200; tries++) {
    const rows = [...await section(on, "needs"), ...await section(on, "active")];
    const said = JSON.stringify(await Promise.all(rows.map(async (row) => (await view(`?c=${row.id}`)).timeline)));
    const { running, waiting } = (await view()).conversations.counts;
    if (!running && !waiting && ["Before I act", JOB_REPLY, CHECKIN_REPLY, "Understood. I will follow that from my next action."].every((reply) => said.includes(reply))) return;
    await Bun.sleep(100);
  }
  throw new Error("the host never finished its own work");
}
// The frame line that starts with the list cursor and names a row or fold.
const cursorOn = (text: string) => (frame: string) => frame.split("\n").some((line) => line.includes("▶") && line.includes(text));
// Presses `j` until the list cursor sits on `text`.
async function moveTo(d: Awaited<ReturnType<typeof draw>>, text: string) {
  for (let step = 0; step < 12; step++) {
    if (cursorOn(text)(await d.until(() => true))) return;
    d.keys.pressKey("j");
  }
  await d.until(cursorOn(text));
}
async function closeLine(d: Awaited<ReturnType<typeof draw>>) {
  d.keys.pressEscape();
  await d.until(() => d.setup.renderer.currentFocusedEditor === null);
}
// Records every request the TUI sends while still calling the real fetch.
function spyFetch() {
  const fetchReal = globalThis.fetch;
  type Sent = { method: string; url: string; body?: any; status?: number };
  const sent: Sent[] = [], net = { late: async (_sent: Sent, reply: Response) => reply };
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const one: Sent = { method: init?.method ?? "GET", url: String(input), body: init?.body };
    sent.push(one);
    if (typeof one.body === "string") try { one.body = JSON.parse(one.body); } catch { one.body = { malformed: one.body }; }
    const reply = await net.late(one, await fetchReal(input, init));
    one.status = reply.status;
    return reply;
  }, { preconnect: fetchReal.preconnect }));
  return { sent, net, restore: () => spy.mockRestore() };
}

test("plan 7.12 TUI: a delivered event and the check-in each show their own reply, never the root's", async () => {
  const own = await startHost();
  const { job, checkin } = await conversationsOf(own);
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    // Precondition broken: the root conversation does not carry either reply.
    const root = await d.until((frame) => frame.includes("A new bid arrived") && frame.includes("Task 22222222"));
    expect(root).not.toContain(JOB_REPLY);
    expect(root).not.toContain(CHECKIN_REPLY);
    d.keys.pressKey("l");
    await moveTo(d, "Task 22222222");
    d.keys.pressEnter();
    const opened = await d.until((frame) => frame.includes(`[ASSIGNED]`) && frame.includes(JOB_REPLY));
    expect(opened).toContain(`JOB · you work · task 22222222`);
    expect(opened).not.toContain("A new bid arrived");
    expect(opened).not.toContain(CHECKIN_REPLY);
    d.keys.pressKey("l");
    await moveTo(d, "Background");
    d.keys.pressEnter();
    const background = await d.until((frame) => frame.includes("┌─ Background") && frame.includes(CHECKIN_REPLY));
    expect(background).not.toContain("Background [");
    expect(background).not.toContain(JOB_REPLY);
    expect(background).not.toContain("A new bid arrived");
    expect(job.id).not.toBe(checkin.id);
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 45_000);

test("plan 7.12 TUI: a Needs-you row shows its band and reason, and Enter opens that conversation", async () => {
  const own = await startHost();
  const { job } = await conversationsOf(own);
  // Precondition broken: start in a conversation that does not need you.
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length), job.id);
  try {
    const list = await d.until((frame) => frame.includes("NEEDS YOU · 1") && frame.includes("! Earlier conversation") && frame.includes("UNCERTAIN · bid_accept"));
    expect(list).toContain("Task 22222222 [ASSIGNED]");
    expect(list).not.toContain("Earlier conversation [");
    d.keys.pressKey("l");
    d.keys.pressKey("g"); // the first stop is the Needs-you row
    await d.until(cursorOn("Earlier conversation"));
    d.keys.pressEnter();
    const opened = await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN] · needs you"));
    expect(opened).toContain("A new bid arrived");
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 45_000);

test("plan 7.12 TUI: a draft stays with its conversation across a switch and never leaks into another", async () => {
  const own = await startHost();
  await conversationsOf(own);
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]") && frame.includes("Task 22222222"));
    d.keys.pressKey("m");
    await d.until((frame) => frame.includes("Your message to the agent"));
    await d.keys.typeText("Root draft text");
    await closeLine(d);
    d.keys.pressKey("]");
    await d.until((frame) => !frame.includes("Earlier conversation [UNCERTAIN]") && frame.includes("[ASSIGNED]"));
    d.keys.pressKey("m");
    const other = await d.until((frame) => frame.includes("Your message to the agent"));
    expect(other).not.toContain("Root draft text");
    await d.keys.typeText("Other draft text");
    await closeLine(d);
    d.keys.pressKey("[");
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    d.keys.pressKey("m");
    const back = await d.until((frame) => frame.includes("Root draft text"));
    expect(back).not.toContain("Other draft text");
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 45_000);

test("plan 7.12 TUI: [ and ] move only inside the visible list, so a folded Done section is skipped", async () => {
  const own = await startHost();
  await conversationsOf(own);
  await hostQuiet(own);
  await finishChat(own, "Finished chat");
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("▸ DONE TODAY · 1") && frame.includes("Task 11111111"));
    for (let n = 0; n < 6; n++) { d.keys.pressKey("]"); await d.until(() => true); }
    // Past the last visible row, the selection stays; it never enters the folded Done row.
    const last = await d.until((frame) => frame.includes("Task 11111111 [") || frame.includes("Background ·"));
    expect(last).not.toContain("Finished chat [DONE]");
    d.keys.pressKey("l");
    await moveTo(d, "DONE TODAY");
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("▾ DONE TODAY") && frame.includes("Finished chat"));
    d.keys.pressEscape();
    await d.until((frame) => !frame.includes("▶ ▾ DONE TODAY"));
    d.keys.pressKey("]");
    await d.until((frame) => frame.includes("Finished chat [DONE]"));
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 45_000);

test("plan 7.12 TUI: a message sent from a job conversation names it and lands in its own timeline", async () => {
  const own = await startHost();
  const key = own.link.hash.slice("#token=".length);
  const { job } = await conversationsOf(own);
  const spy = spyFetch();
  const d = await draw(130, 44, own.link.origin, key, job.id);
  try {
    await d.until((frame) => frame.includes("[ASSIGNED]") && frame.includes(JOB_REPLY));
    d.keys.pressKey("m");
    await d.until((frame) => frame.includes("Your message to the agent"));
    await d.keys.typeText("Hello from the job");
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("Understood. I will follow that from my next action."));
    const posts = spy.sent.filter((request) => request.method === "POST" && request.url.endsWith("/api/agents/shop/messages"));
    expect(posts.map((request) => request.body.conversation)).toEqual([job.id]);
    expect(d.setup.captureCharFrame()).toContain("Hello from the job");
    // Precondition broken: the root conversation does not hold the message.
    const root = await (await fetch(`${own.link.origin}/api/agents/shop?c=1`, { headers: { authorization: `Bearer ${key}` } })).text();
    expect(root).not.toContain("Hello from the job");
  } finally { spy.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: n starts a conversation from its first message, and Esc closes the line without a request", async () => {
  const spy = spyFetch();
  const own = await startHost();
  const key = own.link.hash.slice("#token=".length);
  const d = await draw(130, 44, own.link.origin, key);
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    // Precondition broken: Esc keeps the text and sends nothing.
    d.keys.pressKey("n");
    await d.until((frame) => frame.includes("New conversation · Enter start"));
    await d.keys.typeText("Plan the weekend launch");
    await closeLine(d);
    expect(d.setup.captureCharFrame()).not.toContain("New conversation · Enter start");
    expect(spy.sent.filter((request) => request.method === "POST" && request.url.endsWith("/conversations"))).toEqual([]);
    d.keys.pressKey("n");
    await d.until((frame) => frame.includes("New conversation · Enter start") && frame.includes("Plan the weekend launch"));
    d.keys.pressEnter();
    const made = await d.until((frame) => frame.includes("Understood. I will follow that from my next action."));
    expect(made).toContain("Plan the weekend launch");
    expect(made).not.toContain("Earlier conversation [UNCERTAIN]");
    const posts = spy.sent.filter((request) => request.method === "POST" && request.url.endsWith("/api/agents/shop/conversations"));
    expect(posts.map((request) => request.body.text)).toEqual(["Plan the weekend launch"]);
  } finally { spy.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: at 90 columns the list is folded behind i, and Enter opens a row and folds it again", async () => {
  const own = await startHost();
  await conversationsOf(own);
  const d = await draw(90, 32, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    const folded = await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    expect(folded).not.toContain("Conversations · n new");
    d.keys.pressKey("i");
    await d.until((frame) => frame.includes("Conversations · n new") && frame.includes("Task 22222222"));
    d.keys.pressKey("j");
    await d.until(cursorOn("Task 22222222"));
    d.keys.pressEnter();
    const opened = await d.until((frame) => frame.includes("[ASSIGNED]") && frame.includes(JOB_REPLY));
    expect(opened).not.toContain("Conversations · n new");
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 45_000);

test("plan 7.12 TUI: search and the state filter send q and state to the list and mark Needs you as matching", async () => {
  const own = await startHost();
  await conversationsOf(own);
  const spy = spyFetch();
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("NEEDS YOU · 1") && frame.includes("Task 22222222"));
    const lists = () => spy.sent.filter((request) => request.method === "GET" && request.url.includes("/conversations?")).map((request) => new URL(request.url).searchParams);
    expect(lists().some((query) => query.has("q") || query.has("state"))).toBe(false); // plain loads carry neither
    d.keys.pressKey("/");
    await d.until(() => d.setup.renderer.currentFocusedEditor !== null);
    await d.keys.typeText("Task");
    await d.until((frame) => frame.includes("NEEDS YOU · matching"));
    await d.until(() => lists().some((query) => query.get("q") === "Task" && query.get("section") === "needs")); // After the search pause.
    d.keys.pressEnter();
    await d.until(() => d.setup.renderer.currentFocusedEditor === null);
    d.keys.pressKey("t");
    await d.until((frame) => frame.includes("▸Assigned"));
    await d.until(() => lists().some((query) => query.get("state") === "assigned" && query.get("q") === "Task" && query.get("section") === "active"));
  } finally { spy.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 45_000);

// ---- plan 7.12 / decision 10 TUI: answer a question, archive a chat, keep a draft with its conversation ----
// Starts a chat from its first message (n, text, Enter) and waits until the frame shows `seen`.
async function startChat(d: Awaited<ReturnType<typeof draw>>, text: string, seen: string) {
  d.keys.pressKey("n");
  await d.until((frame) => frame.includes("New conversation · Enter start"));
  await d.keys.typeText(text);
  d.keys.pressEnter();
  return d.until((frame) => frame.includes(seen) && !frame.includes("New conversation · Enter start"));
}
const conversationPosts = (spy: { sent: { method: string; url: string; body?: any }[] }) =>
  spy.sent.filter((request) => request.method === "POST" && /\/api\/agents\/shop\/conversations\/\d+$/.test(request.url));

test("plan 7.12 TUI: A answers the question the open chat asks with a picked option, and the row leaves Needs you", async () => {
  const own = await startHost();
  await hostQuiet(own);
  const spy = spyFetch();
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    await startChat(d, "Translate the menu [ask]", "Translate the names only");
    const asked = await d.until((frame) => frame.includes("ASKED YOU · Translate the names only") && /NEEDS YOU · \d/.test(frame));
    const needs = (frame: string) => Number(/NEEDS YOU · (\d+)/.exec(frame)![1]);
    const before = needs(asked);
    d.keys.pressKey("A");
    const line = await d.until((frame) => frame.includes(" Answer"));
    expect(line).toContain("1-2 pick");
    d.keys.pressKey("2");
    await d.until((frame) => frame.includes("Ask the poster"));
    expect(conversationPosts(spy)).toEqual([]); // picking sends nothing
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("Answered."));
    const posts = conversationPosts(spy);
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toMatch(/\/conversations\/\d+$/);
    expect(posts[0].body).toEqual({ action: "answer", requestId: expect.any(String), text: "Ask the poster", revision: expect.any(Number) });
    const after = await d.until((frame) => !frame.includes("ASKED YOU · Translate the names only") && /NEEDS YOU · \d/.test(frame));
    expect(needs(after)).toBe(before - 1);
  } finally { spy.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: A on a chat with no question says so and sends nothing", async () => {
  const own = await startHost();
  const spy = spyFetch();
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    await startChat(d, "Plan the weekend launch", "Understood. I will follow that from my next action.");
    d.keys.pressKey("A");
    await d.until((frame) => frame.includes("No question to answer here."));
    expect(d.setup.renderer.currentFocusedEditor).toBeNull();
    expect(conversationPosts(spy)).toEqual([]);
  } finally { spy.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: a 409 on an answer shows the host's reason and is not sent again", async () => {
  const own = await startHost();
  const fetchReal = globalThis.fetch;
  const answers: unknown[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (init?.method === "POST" && body?.action === "answer") {
      await fetchReal(`${own.link.origin}/api/agents/shop/conversations`, { method: "POST", headers: init.headers, body: JSON.stringify({ requestId: crypto.randomUUID(), text: "A newer chat" }) });
      const reply = await fetchReal(input, init);
      answers.push([reply.status, reply.headers.get("x-console-refusal")]);
      return reply;
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    await startChat(d, "Translate the menu [ask]", "ASKED YOU · Translate the names only");
    d.keys.pressKey("A");
    await d.until((frame) => frame.includes(" Answer"));
    d.keys.pressKey("1");
    await d.until((frame) => frame.includes("Names only"));
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("conversations changed"));
    await Bun.sleep(300);
    expect(answers).toEqual([[409, "conversations_changed"]]);
  } finally { spy.mockRestore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: X archives the open chat after y, and n cancels without a request", async () => {
  const own = await startHost();
  await hostQuiet(own);
  const spy = spyFetch();
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    await startChat(d, "Plan the weekend launch", "Understood. I will follow that from my next action.");
    d.keys.pressKey("X");
    const confirm = await d.until((frame) => frame.includes("Archive \"Plan the weekend launch\"?") && frame.includes("read-only"));
    expect(confirm).toContain("Archive");
    d.keys.pressKey("n");
    await d.until((frame) => !frame.includes("read-only"));
    await Bun.sleep(200);
    expect(conversationPosts(spy)).toEqual([]);
    d.keys.pressKey("X");
    await d.until((frame) => frame.includes("Archive \"Plan the weekend launch\"?"));
    d.keys.pressKey("y");
    await d.until(() => conversationPosts(spy).length === 1);
    expect(conversationPosts(spy)[0].body).toEqual({ action: "archive", revision: expect.any(Number) });
    await d.until((frame) => !frame.includes("read-only"));
    await d.until((frame) => !frame.includes("› Plan weekend")); // the chat left the list
    await d.until((frame) => frame.includes("DONE TODAY · 1"));
    await Bun.sleep(300);
    expect(conversationPosts(spy)).toHaveLength(1);
  } finally { spy.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: X on the root conversation says it cannot be archived and sends nothing", async () => {
  const own = await startHost();
  const spy = spyFetch();
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    d.keys.pressKey("X");
    await d.until((frame) => frame.includes("This conversation cannot be archived."));
    await Bun.sleep(200);
    expect(conversationPosts(spy)).toEqual([]);
  } finally { spy.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: a draft typed in a conversation opened by start stays with it across an agent switch", async () => {
  const own = await startHost();
  const { job } = await conversationsOf(own);
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length), job.id);
  try {
    await d.until((frame) => frame.includes("[ASSIGNED]") && frame.includes(JOB_REPLY));
    d.keys.pressKey("m");
    await d.until((frame) => frame.includes("Your message to the agent"));
    await d.keys.typeText("Job only draft");
    await closeLine(d);
    d.keys.pressKey(">");
    await d.until((frame) => !frame.includes("[ASSIGNED]"));
    d.keys.pressKey("<");
    // The agent shows again, and the conversation it showed (the job) comes back, not the default.
    const back = await d.until((frame) => frame.includes("[ASSIGNED]") && frame.includes(JOB_REPLY) && !frame.includes("Loading conversation"));
    await settled(d);
    d.keys.pressKey("m");
    const composer = await d.until((frame) => frame.includes("Job only draft"));
    expect(composer).toContain("JOB · you work · task 22222222");
    expect(back).not.toContain("Earlier conversation [UNCERTAIN] ·");
    // Precondition broken: another conversation never shows the draft.
    await closeLine(d);
    d.keys.pressKey("[");
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN] ·") && !frame.includes("Loading conversation"));
    await settled(d);
    d.keys.pressKey("m");
    const other = await d.until((frame) => frame.includes("Your message to the agent"));
    expect(other).not.toContain("Job only draft");
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: an unlisted start keeps the list, shows no other conversation, and Enter on a row opens it", async () => {
  const own = await startHost();
  await conversationsOf(own);
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length), 999999);
  try {
    const frame = await d.until((text) => text.includes("Conversation 999999 is not on this agent's list") && text.includes("Task 22222222"));
    expect(frame).toContain("Conversation not on this agent's list");
    expect(frame).not.toContain("[seed:checkin]");
    expect(frame).not.toContain("A new bid arrived");
    d.keys.pressKey("l");
    await moveTo(d, "Task 22222222");
    d.keys.pressEnter();
    const opened = await d.until((text) => text.includes("[ASSIGNED]") && text.includes(JOB_REPLY));
    expect(opened).not.toContain("is not on this agent's list");
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: m with no conversation on screen opens no editor, so a draft never follows the operator to another conversation", async () => {
  const own = await startHost();
  await conversationsOf(own);
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length), 999999);
  try {
    await d.until((text) => text.includes("Conversation 999999 is not on this agent's list"));
    d.keys.pressKey("m");
    const notice = await d.until((text) => text.includes("Wait for the conversation to load, or pick one"));
    expect(notice).not.toContain("Your message to the agent");
    expect(d.setup.renderer.currentFocusedEditor).toBeNull();
    d.keys.pressKey(">");
    await d.until((text) => text.includes("worker") && text.includes("ACTIVE ·") && !text.includes("Loading conversation"));
    d.keys.pressKey("<");
    await d.until((text) => text.includes("shop") && text.includes("Task 22222222") && text.includes("NEEDS YOU"));
    await settled(d);
    d.keys.pressKey("l");
    await moveTo(d, "Task 22222222");
    d.keys.pressEnter();
    await d.until((text) => text.includes("[ASSIGNED]") && text.includes(JOB_REPLY));
    d.keys.pressKey("m");
    const composer = await d.until((text) => text.includes("Your message to the agent"));
    expect(composer).not.toContain("Ghost draft");
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: a draft typed in the default conversation stays out of a newer default after an agent switch", async () => {
  const own = await startHost();
  await conversationsOf(own);
  const key = own.link.hash.slice("#token=".length);
  const d = await draw(130, 44, own.link.origin, key, undefined);
  // The conversation box's own title carries "[PILL] ·"; the header panel beside the list does not.
  const boxOf = (text: string) => text.split("\n").find((line) => /\[[A-Z ]+\] · /.test(line)) ?? "";
  try {
    const first = boxOf(await d.until((text) => boxOf(text) !== "" && !text.includes("Loading conversation")));
    expect(first).toContain("Earlier conversation [UNCERTAIN]");
    d.keys.pressKey("m");
    await d.until((text) => text.includes("Your message to the agent"));
    await d.keys.typeText("Default draft");
    await closeLine(d);
    d.keys.pressKey(">");
    await Bun.sleep(300);
    const made = await (await fetch(`${own.link.origin}/api/agents/shop/conversations`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ requestId: crypto.randomUUID(), text: "Menu job [ask]" }) })).json() as { id: number };
    let isDefault = false;
    for (let i = 0; i < 100 && !isDefault; i++) {
      const view = await (await fetch(`${own.link.origin}/api/agents/shop`, { headers: { authorization: `Bearer ${key}` } })).json() as { conversations: { default: number } };
      isDefault = view.conversations.default === made.id;
      if (!isDefault) await Bun.sleep(100);
    }
    expect(isDefault).toBe(true);
    d.keys.pressKey("<");
    await Bun.sleep(1500);
    // The TUI returns to the conversation the operator was on, not to the newer default.
    const back = await d.until((text) => boxOf(text) !== "" && !text.includes("Loading conversation"));
    expect(boxOf(back)).toContain("Earlier conversation [UNCERTAIN]");
    await settled(d);
    d.keys.pressKey("m");
    await d.until(() => d.setup.renderer.currentFocusedEditor !== null);
    // A draft shows only in the conversation it was typed in: it is here, and the new default never shows it.
    const composer = await d.until((text) => text.includes("Default draft"));
    expect(boxOf(composer)).toContain("Earlier conversation [UNCERTAIN]");
    await closeLine(d);
    d.keys.pressKey("]");
    await d.until((text) => text.includes("[ASSIGNED]") && !text.includes("Loading conversation"));
    await settled(d);
    d.keys.pressKey("m");
    expect(await d.until(() => d.setup.renderer.currentFocusedEditor !== null)).not.toContain("Default draft");
  } finally { d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("plan 7.12 TUI: a 409 on an archive shows the host's reason and is not sent again", async () => {
  const own = await startHost();
  const fetchReal = globalThis.fetch;
  const archives: unknown[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    if (init?.method === "POST" && body?.action === "archive") {
      await fetchReal(`${own.link.origin}/api/agents/shop/conversations`, { method: "POST", headers: init.headers, body: JSON.stringify({ requestId: crypto.randomUUID(), text: "A newer chat" }) });
      const reply = await fetchReal(input, init);
      archives.push([reply.status, reply.headers.get("x-console-refusal")]);
      return reply;
    }
    return fetchReal(input, init);
  }, { preconnect: fetchReal.preconnect }));
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    await startChat(d, "Plan the weekend launch", "Understood. I will follow that from my next action.");
    d.keys.pressKey("X");
    await d.until((frame) => frame.includes("Archive \"Plan the weekend launch\"?"));
    d.keys.pressKey("y");
    await d.until((frame) => frame.includes("conversations changed"));
    await Bun.sleep(300);
    expect(archives).toEqual([[409, "conversations_changed"]]);
  } finally { spy.mockRestore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

test("gh#309 TUI: a start confirmed after an agent switch does not bring its words back", async () => {
  const own = await startHost();
  const real = globalThis.fetch;
  let release = () => {}; const held = new Promise<void>((resolve) => { release = resolve; });
  const texts: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: any, init?: any) => {
    const reply = await real(input, init);
    if (init?.method === "POST" && String(input).endsWith("/api/agents/shop/conversations")) { texts.push(JSON.parse(init.body).text); await held; }
    return reply;
  }, { preconnect: real.preconnect }));
  const d = await draw(130, 44, own.link.origin, own.link.hash.slice("#token=".length));
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    d.keys.pressKey("n"); await d.until((frame) => frame.includes("New conversation · Enter start"));
    await d.keys.typeText("Start once only"); d.keys.pressEnter();
    await d.until(() => texts.length === 1);
    await closeLine(d); d.keys.pressKey(">");
    await d.until((frame) => frame.includes("worker") && !frame.includes("Earlier conversation [UNCERTAIN]") && !frame.includes("Loading"));
    release(); await Bun.sleep(300);
    d.keys.pressKey("<"); await d.until((frame) => frame.includes("shop") && frame.includes("Earlier conversation [UNCERTAIN]")); await settled(d);
    d.keys.pressKey("n"); const line = await d.until((frame) => frame.includes("New conversation · Enter start"));
    expect(line).not.toContain("│Start once only"); expect(line.split("New conversation · Enter start")[1]).not.toContain("Start once only");
    expect(texts).toEqual(["Start once only"]);
  } finally { release(); spy.mockRestore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

function loseFirstReplies() {
  const real = globalThis.fetch, lost = new Set<string>();
  const sent: { kind: "start" | "answer"; body: Record<string, unknown>; status: number }[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: any, init?: any) => {
    const reply = await real(input, init);
    const kind = init?.method !== "POST" ? undefined : String(input).endsWith("/conversations") ? "start" as const : /\/conversations\/\d+$/.test(String(input)) ? "answer" as const : undefined;
    if (!kind) return reply;
    sent.push({ kind, body: JSON.parse(init.body), status: reply.status });
    if (lost.has(kind)) return reply;
    lost.add(kind);
    throw new Error("reply lost");
  }, { preconnect: real.preconnect }));
  return { sent, restore: () => spy.mockRestore() };
}

test("gh#362 TUI: a new chat and an answer whose replies are lost are sent again with their own request IDs and count once", async () => {
  const own = await startHost(), key = own.link.hash.slice("#token=".length);
  const wire = loseFirstReplies();
  const d = await draw(130, 44, own.link.origin, key);
  try {
    await d.until((frame) => frame.includes("Earlier conversation [UNCERTAIN]"));
    d.keys.pressKey("n"); await d.until((frame) => frame.includes("New conversation · Enter start"));
    await d.keys.typeText("Translate the menu [ask]"); d.keys.pressEnter();
    await d.until((frame) => frame.includes("Not started: reply lost. Your text is kept."));
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("ASKED YOU · Translate the names only"));
    d.keys.pressKey("A"); await d.until((frame) => frame.includes(" Answer"));
    d.keys.pressKey("2"); await d.until((frame) => frame.includes("Ask the poster"));
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("Not sent: reply lost. Your answer is kept."));
    d.keys.pressEnter();
    await d.until((frame) => frame.includes("Answered."));
    expect(wire.sent.map(({ kind, status }) => [kind, status])).toEqual([["start", 201], ["start", 201], ["answer", 204], ["answer", 204]]);
    const [start, again, answer, repeat] = wire.sent.map(({ body }) => body);
    expect(again).toEqual(start);
    expect({ ...repeat, revision: 0 }).toEqual({ ...answer, revision: 0 });
    expect(answer.requestId).not.toBe(start.requestId);
    const headers = { authorization: `Bearer ${key}` };
    const rows = (await (await fetch(`${own.link.origin}/api/agents/shop/conversations?section=active&state=chats&q=Translate`, { headers })).json()).rows;
    expect(rows).toHaveLength(1);
    const view = await (await fetch(`${own.link.origin}/api/agents/shop?c=${rows[0].id}`, { headers })).json();
    expect(view.timeline.filter((turn: { kind: string }) => turn.kind === "operator").map((turn: { text: string }) => turn.text)).toEqual(["Translate the menu [ask]", "Ask the poster"]);
    expect(view.queuedMessages).toEqual([]);
  } finally { wire.restore(); d.setup.renderer.destroy(); own.host.kill("SIGTERM"); }
}, 60_000);

// One held refund's warning as the host writes it, at about the length the note reaches.
const heldRefund = (task: string, hash: string) => `escrow_refund: This call may have sent a transaction. The refund execution for task ${task} is not confirmed: transaction ${hash}. Next: later, call escrow_refund with task_id ${task} and attempt 2. The kit reads the chain first and sends nothing until the chain shows the refund paid, or shows that this transaction failed. Operator: if this repeats, run \`taskfast --env staging task get -- ${task}\` in the agent folder (it sends nothing) and read data.refund, and look up the transaction on the explorer. If it is pending, wait. If it failed, the next call reads its receipt and sends one new attempt. If it is not there, or it failed and the kit still sends nothing, do not send it again by hand; report the task and hash to TaskFast support. End of ${task.slice(0, 4)}.`;

type Needs = NonNullable<ListRow["needs"]>;
function warnedHost(needs: Needs, asked: string, reply: string, actions: Record<string, Action> = {}, startedWith?: Selected["startedWith"]) {
  const found: Selected = { id: ROOT_CONVERSATION, kind: "operator", title: "Earlier conversation", state: "needs-you", createdAt: needs.at, activityAt: needs.at, needs, startedWith };
  const conversations = stubConversations(), status = stubAgent().status;
  return messageHost(SHOP_SPEC, {
    transcript: async () => [{ role: "user", content: `${MESSAGE_PREFIX}${asked}`, timestamp: 1 }, fauxAssistantMessage(reply)],
    status: async () => ({ ...await status(), actions }),
    conversations: { ...conversations, ofAction: async () => ROOT_CONVERSATION as never, overview: async (o) => ({ ...await conversations.overview(o), found }) },
  });
}
function heldHost(first: readonly [string, string], second: readonly [string, string], startedWith?: Selected["startedWith"]) {
  const at = new Date().toISOString();
  return warnedHost({ kind: "uncertain", text: `${heldRefund(...first)}\n${heldRefund(...second)}`, at }, "Get both deposits back.", "Latest reply stays visible.",
    Object.fromEntries([first, second].map(([task]) => [`refund:${task}:1`, { status: "uncertain", amount: 0, at } as Action])), startedWith);
}

test("at 80x24 two held warnings leave the timeline and the reply box on screen, and Tab with j and k reads both whole", async () => {
  const [first, second] = [["aaaa1111-1111-4111-8111-111111111111", `0x${"ab".repeat(32)}`], ["bbbb2222-2222-4222-8222-222222222222", `0x${"cd".repeat(32)}`]] as const;
  const host = await heldHost(first, second);
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  // The frame's words without its borders and line breaks, so a wrapped sentence or hash reads as one.
  const words = (frame: string) => frame.replace(/[│┃█▀▄]/g, "").replace(/\s+/g, "");
  const shows = (frame: string, text: string) => words(frame).includes(words(text));
  const onScreen = (frame: string) => shows(frame, "Latest reply stays visible.") && frame.includes("Message · Enter follow-up") && frame.includes("m to write to");
  // Presses `key` until `text` is on screen.
  async function read(key: string, text: string) {
    for (let step = 0; step < 60; step++) {
      const frame = await until(() => true);
      expect(onScreen(frame)).toBe(true);
      if (shows(frame, text)) return;
      keys.pressKey(key);
      await setup.renderOnce();
    }
    await until((frame) => shows(frame, text));
  }
  try {
    await until((frame) => onScreen(frame) && shows(frame, "This call may have sent a transaction") && frame.includes("Tab, then j/k"));
    keys.pressTab();
    await read("j", first[1]);
    await read("j", "End of aaaa.");
    await read("j", second[1]);
    await read("j", "End of bbbb.");
    await read("k", first[1]);
    keys.pressKey("G");
    await until((frame) => shows(frame, "End of bbbb.") && onScreen(frame));
    keys.pressKey("g");
    await until((frame) => shows(frame, "This call may have sent a transaction") && onScreen(frame));
    // The alerts the narrow screen folds away take rows too: the warning gives some up and is still read whole.
    keys.pressKey("a");
    await until((frame) => frame.includes("Needs attention") && onScreen(frame) && frame.split("\n").some((line) => line.startsWith("│") && line.includes("Latest reply stays visible.")));
    await read("j", "End of bbbb.");
    await host.expectRequests();
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);

test("a short warning takes only its own rows, so the timeline starts right under it", async () => {
  const host = await warnedHost({ kind: "refused", text: "Over the daily limit.", at: new Date().toISOString() }, "Post the job.", "I could not.");
  const { setup, until } = await draw(160, 40, host.url, stubToken);
  try {
    const frame = await until((shown) => shown.includes("Over the daily limit.") && shown.includes("I could not."));
    const row = (text: string) => frame.split("\n").findIndex((line) => line.includes(text));
    expect(row("Post the job.") - row("Over the daily limit.")).toBeLessThanOrEqual(2);
    expect(frame).not.toContain("Tab, then j/k");
    await host.expectRequests();
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);

// Frozen spending, paused, is what an operator may well do beside unclear refunds: its banners take rows too. The
// operator state is set here, because earlier tests leave the shared host paused or frozen.
for (const held of [false, true]) test(`at 80x24 with the agent panel open${held ? ", paused and frozen" : ""}, two held warnings leave the latest reply and the focused reply box on screen, and both are read whole`, async () => {
  const [first, second] = [["aaaa1111-1111-4111-8111-111111111111", `0x${"ab".repeat(32)}`], ["bbbb2222-2222-4222-8222-222222222222", `0x${"cd".repeat(32)}`]] as const;
  const host = await heldHost(first, second, { bytes: 100, max: 4096 });
  host.state.operator = { ...host.state.operator, paused: held, frozen: held };
  const { setup, until, keys } = await draw(80, 24, host.url, stubToken);
  const words = (frame: string) => frame.replace(/[│┃█▀▄]/g, "").replace(/\s+/g, "");
  const shows = (frame: string, text: string) => words(frame).includes(words(text));
  // The latest reply on a row of its own inside the conversation box, then that box's whole bottom border, then the
  // reply box with its whole title. A warning that runs over any of them breaks one of these rows.
  const clean = (frame: string) => {
    const lines = frame.split("\n").map((line) => line.trimEnd());
    const reply = lines.findIndex((line) => line.startsWith("│") && line.includes("▶ shop — Latest reply stays visible."));
    const composer = lines.findIndex((line) => line.startsWith("┌─ Message · Enter follow-up · Ctrl+S steer ──"));
    return reply >= 0 && composer > reply && /^└─+┘$/.test(lines[composer - 1]!);
  };
  const panel = (frame: string) => frame.includes("Queued messages");
  async function read(key: string, text: string) {
    for (let step = 0; step < 80; step++) {
      const frame = await until(() => true);
      expect(clean(frame) && panel(frame)).toBe(true);
      if (shows(frame, text)) return;
      keys.pressKey(key);
      await setup.renderOnce();
    }
    await until((frame) => shows(frame, text));
  }
  try {
    await until((frame) => clean(frame));
    // Narrow `i`: the list, then the agent panel.
    keys.pressKey("i");
    await until((frame) => frame.includes("Conversations · n new") && clean(frame));
    keys.pressKey("i");
    await until((frame) => panel(frame) && clean(frame));
    keys.pressKey("m");
    await until((frame) => setup.renderer.currentFocusedEditor !== null && frame.includes("Your message to the agent") && panel(frame) && clean(frame));
    keys.pressEscape();
    await until((frame) => setup.renderer.currentFocusedEditor === null && frame.includes("Tab, then j/k"));
    keys.pressTab();
    await read("j", first[1]);
    await read("j", second[1]);
    await read("j", "End of bbbb.");
    keys.pressKey("g");
    await until((frame) => shows(frame, "This call may have sent a transaction") && clean(frame) && panel(frame));
    // With the banners there is no screen left for the alerts as well, here or before this note existed.
    if (!held) {
      // The alerts too: the conversation has no room left. The reply box stays whole and the warning says how to read it.
      keys.pressKey("a");
      const whole = (frame: string) => frame.includes("┌─ Message · Enter follow-up · Ctrl+S steer ──");
      // The one row is drawn over the box's border, which shows through its spaces.
      const over = (frame: string) => frame.replace(/─/g, " ");
      await until((frame) => frame.includes("Needs attention") && panel(over(frame)) && over(frame).includes("▼ Tab, j/k · UNCERTAIN") && whole(frame));
      for (const text of [first[1], second[1]]) {
        for (let step = 0; step < 80 && !shows(over(await until(whole)), text); step++) { keys.pressKey("j"); await setup.renderOnce(); }
        await until((frame) => shows(over(frame), text) && whole(frame));
      }
    }
    await host.expectRequests();
  } finally { setup.renderer.destroy(); }
  await host.close();
}, 30_000);

const PAUSED = "/api/agents/alpha/paused";
const stubHeaders = { authorization: `Bearer ${stubToken}` };
const stubWrite = { method: "POST", headers: stubHeaders, body: '{"value":true}' };
async function probeHost() {
  const host = await realConsoleWith({ reads: new Set(["/api/agents"]) }, { id: "alpha", spec: STUB_SPEC, agent: stubAgent() });
  closing.push(host.close);
  return host;
}
async function refusal(run: Promise<void>) {
  try { await run; } catch (error) { return (error as Error).message; }
  return "passed";
}
function wire(url: string, bytes: string) {
  return new Promise<string>((resolve) => {
    let text = "";
    const socket = connect(Number(new URL(url).port), "127.0.0.1", () => socket.write(bytes));
    socket.on("data", (chunk) => { text += chunk; }).on("error", () => {}).on("close", () => resolve(text));
  });
}

describe("AGENTS.md whole-request fake: the real console host under bun test", () => {
  test("passes a write the test named and a listed read", async () => {
    const host = await probeHost();
    expect((await fetch(host.url + "/api/agents", { headers: stubHeaders })).status).toBe(200);
    expect((await fetch(host.url + PAUSED, stubWrite)).status).toBe(204);
    await host.expectRequests({ method: "POST", url: PAUSED, status: 204 });
    expect(await refusal(host.close())).toBe("passed");
  }, 15_000);

  test("close fails on an accepted write the test did not name, once", async () => {
    const host = await probeHost();
    expect((await fetch(host.url + PAUSED, stubWrite)).status).toBe(204);
    expect((await refusal(host.close())).split(`"url": "${PAUSED}"`)).toHaveLength(2);
  }, 15_000);

  test("close fails on a refused read and on an accepted read that is not listed", async () => {
    const host = await probeHost();
    expect((await fetch(host.url + "/api/agents/beta", { headers: stubHeaders })).status).toBe(404);
    expect((await fetch(host.url + "/api/agents/alpha", { headers: stubHeaders })).status).toBe(200);
    const message = await refusal(host.close());
    expect(message).toContain('"url": "/api/agents/beta"');
    expect(message).toContain('"url": "/api/agents/alpha"');
  }, 15_000);

  test("expectRequests fails on a wrong status and leaves the write unnamed", async () => {
    const host = await probeHost();
    expect((await fetch(host.url + PAUSED, stubWrite)).status).toBe(204);
    expect(await refusal(host.expectRequests({ method: "POST", url: PAUSED, status: 200 }))).toContain('"status": 204');
    expect(await refusal(host.close())).toContain(`"url": "${PAUSED}"`);
  }, 15_000);

  test("close fails on a request the HTTP parser refused", async () => {
    const host = await probeHost();
    const reply = await wire(host.url, `GET / HTTP/1.1\r\nhost: x\r\nx: ${"a".repeat(200_000)}\r\n\r\n`);
    expect(reply).toStartWith("HTTP/1.1 431 ");
    expect(await refusal(host.close())).toContain('"parserRefused": "HPE_HEADER_OVERFLOW"');
  }, 15_000);

  test("close fails once on a listed read the server refuses with 417 before the handler", async () => {
    const host = await probeHost();
    const reply = await wire(host.url, `GET /api/agents HTTP/1.1\r\nhost: ${new URL(host.url).host}\r\nauthorization: Bearer ${stubToken}\r\nexpect: x\r\nconnection: close\r\n\r\n`);
    expect(reply).toStartWith("HTTP/1.1 417 ");
    const message = await refusal(host.close());
    expect(message.split('"url": ')).toHaveLength(2);
    expect(message).toContain('"url": "/api/agents"');
    expect(message).toContain('"status": 417');
  }, 15_000);
});

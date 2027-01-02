import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHandle } from "../src/agent-slot.js";
import { CapabilityError } from "../src/capabilities.js";
import type { CapabilityView } from "../src/capability-types.js";
import { stubAgent, stubCapabilities, stubConversations } from "./agent-stub.js";
import { realConsole, realConsoleWith, token } from "./console-real-host.js";
import { roster } from "./roster.js";

const spec = { role: "poster" as const, model: "faux:test", instructions: "You are Demo.", dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: "patient" as const } };
const path = "/api/agents/alpha/checked";
const auth = { authorization: `Bearer ${token}` };
const good = { method: "POST", headers: auth, body: '{"id":"key-1"}' };
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close().catch(() => {}); });

async function fixture(over: Partial<AgentHandle> = {}) {
  const markChecked = vi.fn(async (_id: string) => {});
  const agent = stubAgent(over), status = await agent.status();
  const host = await realConsole({
    id: "alpha", spec,
    agent: { ...agent, status: async () => ({ ...status, actions: { "key-1": { status: "uncertain", amount: 0, day: "2026-10-13", at: "2026-10-13T00:00:00Z" } } }), operator: { ...agent.operator, markChecked } },
  });
  cleanup.push(host.close);
  return { host, markChecked };
}

describe("AGENTS.md whole-request fake: real console host", () => {
  it("answers a valid Mark checked request with 204 and calls the stub once", async () => {
    const { host, markChecked } = await fixture();
    expect((await fetch(host.url + path, good)).status).toBe(204);
    expect(markChecked.mock.calls).toEqual([["key-1"]]);
    await host.expectRequests({ method: "POST", url: path, status: 204 });
    await host.close();
  }, 15_000);

  it.each([
    ["a missing token", path, { headers: {} }, 401],
    ["a wrong token", path, { headers: { authorization: `Bearer ${"b".repeat(64)}` } }, 401],
    ["a foreign origin", path, { headers: { ...auth, origin: "https://other.example" } }, 403],
    ["a missing id field", path, { body: "{}" }, 400],
    ["an unknown action", "/api/agents/alpha/nope", {}, 404],
    ["an unknown agent", "/api/agents/beta/checked", {}, 404],
    ["a wrong method", path, { method: "PUT" }, 404],
  ])("refuses %s and calls no stub control", async (_name, url, change, status) => {
    const { host, markChecked } = await fixture();
    const init = { ...good, ...change };
    expect((await fetch(host.url + url, init)).status).toBe(status);
    expect(markChecked.mock.calls).toEqual([]);
    await host.expectRequests({ method: init.method, url, status });
    await host.close();
  }, 15_000);

  it("close fails on an accepted write the test did not name, and still stops the server", async () => {
    const { host } = await fixture();
    expect((await fetch(host.url + path, good)).status).toBe(204);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "POST", url: path, status: 204 }] });
    await expect(fetch(host.url)).rejects.toThrow();
  }, 15_000);

  it("close fails on a write with no token that the test did not name", async () => {
    const { host } = await fixture();
    await fetch(host.url + path, { ...good, headers: {} });
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "POST", url: path, status: 401 }] });
  }, 15_000);

  it("close fails on a refused read the test did not name", async () => {
    const { host } = await fixture();
    await fetch(host.url + "/api/agents");
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "GET", url: "/api/agents", status: 401 }] });
  }, 15_000);

  it.each(["GET", "POST"])("close fails on a %s that Node's parser refuses before the console sees it", async (method) => {
    const { host, markChecked } = await fixture(), other = await fixture();
    const response = await fetch(host.url + path, { method, headers: { ...auth, "x-padding": "a".repeat(129 * 1024) } });
    expect(response.status).toBe(431);
    expect(markChecked.mock.calls).toEqual([]);
    await other.host.close();
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "unknown", url: "unknown", parserRefused: "HPE_HEADER_OVERFLOW" }] });
  }, 15_000);

  it.each([
    ["ends", (client: Socket) => { client.end(); client.resume(); }, "HPE_INVALID_EOF_STATE"],
    ["resets", (client: Socket) => { client.resetAndDestroy(); }, "ECONNRESET"],
  ])("close passes when a client %s its connection halfway through a request", async (_name, drop, code) => {
    const { host } = await fixture();
    let accepted: Socket | undefined;
    const take = (message: unknown) => { accepted = (message as { socket: Socket }).socket; };
    subscribe("net.server.socket", take);
    const client = connect(Number(new URL(host.url).port), "127.0.0.1");
    client.write(`POST ${path} HTTP/1.1\r\nHost: `);
    await expect.poll(() => accepted?.bytesRead).toBeGreaterThan(0);
    unsubscribe("net.server.socket", take);
    drop(client);
    await expect.poll(() => (accepted!.errored as NodeJS.ErrnoException | null)?.code).toBe(code);
    await expect(host.close()).resolves.toBeUndefined();
  }, 15_000);

  it("close fails on a request Node itself answers 400 because it names no Host", async () => {
    const { host } = await fixture();
    const reply = await new Promise<string>((resolve) => {
      let text = "";
      const socket = connect(Number(new URL(host.url).port), "127.0.0.1", () => socket.write("GET /api/agents HTTP/1.1\r\n\r\n"));
      socket.on("data", (chunk) => { text += chunk; }).on("close", () => resolve(text));
    });
    expect(reply).toMatch(/^HTTP\/1\.1 400 /);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "GET", url: "/api/agents", status: 400 }] });
  }, 15_000);

  it("close fails on a repeat of a write the test named once", async () => {
    const { host } = await fixture();
    await fetch(host.url + path, good);
    await host.expectRequests({ method: "POST", url: path, status: 204 });
    await fetch(host.url + path, good);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "POST", url: path, status: 204 }] });
  }, 15_000);

  it("close fails on a read that is refused after the test named a write", async () => {
    let reached = () => {}, release = () => {};
    const started = new Promise<void>((resolve) => { reached = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { host } = await fixture({ conversations: stubConversations({ find: async () => { reached(); await held; return undefined; } }) });
    const url = "/api/agents/alpha?c=99";
    const read = fetch(host.url + url, { headers: auth });
    await started;
    await fetch(host.url + path, good);
    await host.expectRequests({ method: "POST", url: path, status: 204 });
    release();
    expect((await read).status).toBe(404);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "GET", url, status: 404 }] });
  }, 15_000);

  it("records only its own requests when two hosts run", async () => {
    const one = await fixture(), two = await fixture();
    await fetch(one.host.url + path, good);
    await two.host.close();
    await one.host.expectRequests({ method: "POST", url: path, status: 204 });
    await one.host.close();
  }, 15_000);

  it("passes listed reads that repeat, and fails on an accepted read the test did not list, by path and query", async () => {
    const host = await realConsoleWith({ reads: new Set(["/api/agents", "/api/agents/alpha"]) }, { id: "alpha", spec, agent: stubAgent() });
    cleanup.push(host.close);
    for (const url of ["/api/agents", "/api/agents", "/api/agents/alpha", "/api/agents/alpha?c=1"]) expect((await fetch(host.url + url, { headers: auth })).status).toBe(200);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "GET", url: "/api/agents/alpha?c=1", status: 200 }] });
  }, 15_000);

  it("judges a read against the list as it stands when the read arrives", async () => {
    const reads = new Set(["/api/agents"]);
    const host = await realConsoleWith({ reads }, { id: "alpha", spec, agent: stubAgent() });
    cleanup.push(host.close);
    const get = async (url: string) => expect((await fetch(host.url + url, { headers: auth })).status).toBe(200);
    await get("/api/agents/alpha");
    reads.add("/api/agents/alpha");
    await get("/api/agents/alpha");
    reads.delete("/api/agents");
    await get("/api/agents");
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "GET", url: "/api/agents/alpha", status: 200 }, { method: "GET", url: "/api/agents", status: 200 }] });
  }, 15_000);

  it("reports a listed read that is refused", async () => {
    const host = await realConsoleWith({ reads: new Set(["/api/agents"]) });
    cleanup.push(host.close);
    expect((await fetch(host.url + "/api/agents")).status).toBe(401);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "GET", url: "/api/agents", status: 401 }] });
  }, 15_000);

  it("serves the attention view of a stub agent by read and by stream, and close ends the stream", async () => {
    const { host } = await fixture();
    const attention = [{ kind: "uncertain", id: "key-1", at: "2026-10-13T00:00:00Z", amount: 0 }];
    expect(await (await fetch(host.url + "/api/agents/alpha", { headers: auth })).json()).toMatchObject({ attention });
    const reader = (await fetch(host.url + "/api/agents/alpha/stream", { headers: auth })).body!.pipeThrough(new TextDecoderStream()).getReader();
    let event = "";
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      event += chunk.value;
      if (event.includes("\n\n")) break;
    }
    expect(JSON.parse(event.split("data: ")[1])).toMatchObject({ attention });
    await host.close();
    expect((await reader.read()).done).toBe(true);
  }, 15_000);
});

describe("AGENTS.md whole-request fake: capability managers and roster on the real console host", () => {
  const base = "/api/agents/alpha/capabilities";
  const stopped = roster({ id: "alpha", state: "stopped", reason: "held", generation: 1 });
  const initial = (): CapabilityView => ({ agentDir: "/fixture/agents/alpha", revision: "rev-1", activeRevision: "rev-1", skills: [], servers: [], credentials: [], presets: [], activeSkills: [], activeServers: [], credentialChanges: [], pending: false, apply: { state: "idle" } });
  const command = (method = "POST") => ({ method, headers: auth, body: '{"revision":"rev-1"}' });

  async function serve(act?: Parameters<typeof stubCapabilities>[1], view = initial()) {
    const stub = stubCapabilities({ alpha: view }, act);
    const host = await realConsoleWith({ roster: () => stopped.agents, capabilities: stub.capabilities });
    cleanup.push(host.close);
    return { host, calls: stub.calls, view };
  }

  it("serves a stopped agent's roster row and capability view, and hands a command to the stub with the revision it showed", async () => {
    const { host, calls, view } = await serve((_call, shown) => { shown.revision = "rev-2"; });
    expect(await (await fetch(host.url + "/api/agents", { headers: auth })).json()).toEqual(stopped);
    expect(await (await fetch(host.url + base, { headers: auth })).json()).toEqual(view);
    expect(await (await fetch(host.url + base + "/apply", command())).json()).toMatchObject({ revision: "rev-2" });
    expect(calls).toEqual([{ agent: "alpha", action: "apply", body: { revision: "rev-1" }, shown: "rev-1" }]);
    await host.expectRequests({ method: "POST", url: base + "/apply", status: 200 });
    await host.close();
  }, 15_000);

  it("close fails on a capability command the stub refused that the test did not name", async () => {
    const { host } = await serve(() => { throw new CapabilityError("stale", 409); });
    const response = await fetch(host.url + base + "/apply", command());
    expect([response.status, response.headers.get("x-console-refusal"), await response.json()]).toEqual([409, "capability_refused", { error: "stale" }]);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "POST", url: base + "/apply", status: 409 }] });
  }, 15_000);

  it("close fails on a capability command sent with the wrong method, and the stub sees no call", async () => {
    const { host, calls } = await serve();
    expect((await fetch(host.url + base + "/apply", command("PUT"))).status).toBe(404);
    expect(calls).toEqual([]);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "PUT", url: base + "/apply", status: 404 }] });
  }, 15_000);

  it("answers 500 to a command the stub has no script for, and close fails on it", async () => {
    const { host, calls } = await serve();
    expect((await fetch(host.url + base + "/apply", command())).status).toBe(500);
    expect(calls.map((call) => call.action)).toEqual(["apply"]);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "POST", url: base + "/apply", status: 500 }] });
  }, 15_000);

  it("close fails on a command that is still held, with no status", async () => {
    const { host, calls } = await serve(() => new Promise<void>(() => {}));
    const dropped = expect(fetch(host.url + base + "/apply", command())).rejects.toThrow();
    await expect.poll(() => calls.length).toBe(1);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "POST", url: base + "/apply", status: undefined }] });
    await dropped;
  }, 15_000);

  it("sends a roster row with no generation and a capability view with no presets unchanged", async () => {
    const { presets: _omitted, ...older } = initial();
    const stub = stubCapabilities({ alpha: older as CapabilityView });
    const row = { id: "alpha", state: "ready" };
    const host = await realConsoleWith({ roster: () => [row as never], capabilities: stub.capabilities });
    cleanup.push(host.close);
    expect(await (await fetch(host.url + "/api/agents", { headers: auth })).json()).toStrictEqual({ env: "local", agents: [row] });
    expect(await (await fetch(host.url + base, { headers: auth })).json()).not.toHaveProperty("presets");
    await host.close();
  }, 15_000);

  it("hands an accepted startup request to the test, and close fails on a stale one the real host refused", async () => {
    const calls: unknown[] = [], row = roster({ id: "alpha", state: "starting", phase: "opening", generation: 3 }).agents;
    const host = await realConsoleWith({ roster: () => row, startup: (request) => { calls.push(request); return true; } });
    cleanup.push(host.close);
    const url = "/api/agents/alpha/startup/cancel";
    const cancel = async (generation: number) => (await fetch(host.url + url, { method: "POST", headers: auth, body: JSON.stringify({ generation }) })).status;
    expect([await cancel(3), await cancel(2)]).toEqual([202, 409]);
    expect(calls).toEqual([{ id: "alpha", generation: 3, action: "cancel" }]);
    await expect(host.close()).rejects.toMatchObject({ actual: [{ method: "POST", url, status: 202 }, { method: "POST", url, status: 409 }] });
  }, 15_000);

  it("passes coalesceMs to the real stream, which holds a change for that long", async () => {
    let announce = () => {}, paused = false;
    const agent = stubAgent({ changes: (listener) => { announce = listener; return () => {}; } });
    const host = await realConsoleWith({ coalesceMs: 60_000 }, { id: "alpha", spec, agent: { ...agent, operator: { ...agent.operator, state: async () => ({ ...await stubAgent().operator.state(), paused }) } } });
    cleanup.push(host.close);
    const reader = (await fetch(host.url + "/api/agents/alpha/stream", { headers: auth })).body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    const reading = (async () => { for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += chunk.value; })();
    await expect.poll(() => text.match(/event: view/g)?.length).toBe(1);
    paused = true;
    announce();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(text.match(/event: view/g)).toHaveLength(1);
    await host.close();
    await reading;
  }, 15_000);

  it("refuses capabilities when the test gives no manager", async () => {
    const host = await realConsole({ id: "alpha", spec, agent: stubAgent() });
    cleanup.push(host.close);
    const response = await fetch(host.url + base, { headers: auth });
    expect([response.status, response.headers.get("x-console-refusal")]).toEqual([404, "capabilities_unavailable"]);
    await host.expectRequests({ method: "GET", url: base, status: 404 });
    await host.close();
  }, 15_000);
});

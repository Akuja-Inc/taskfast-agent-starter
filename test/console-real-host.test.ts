import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentHandle } from "../src/agent-slot.js";
import { stubAgent, stubConversations } from "./agent-stub.js";
import { realConsole, token } from "./console-real-host.js";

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

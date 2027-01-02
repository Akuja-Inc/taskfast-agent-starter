import { createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { store } from "../../test/cloudflare-stubs/storage.js";

vi.mock("../../src/core/model.js", () => ({
  createAgentModels: async () => {
    const faux = fauxProvider({ models: [{ id: "test" }] });
    const models = createModels();
    models.setProvider(faux.provider);
    faux.setResponses([fauxAssistantMessage("Nothing to do.")]);
    return models;
  },
}));

vi.mock("./secrets.js", async (original) => {
  const actual = await original<typeof import("./secrets.js")>();
  return { ...actual, parseSecrets: vi.fn(actual.parseSecrets) };
});

vi.mock("./agent-folder.js", () => ({ agentFolder: () => join(store.dir, "agent-folder") }));

const { Agent, default: entry } = await import("./worker.js");
const { parseSecrets } = await import("./secrets.js");

const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const TOKEN = "ab".repeat(32);
const config = JSON.stringify({ environment: "staging", api_key: "synthetic-key" });
const agents: InstanceType<typeof Agent>[] = [];
const unexpected: unknown[] = [];
let dir = "";
beforeEach(() => { vi.mocked(parseSecrets).mockClear(); dir = mkdtempSync(join(tmpdir(), "worker-smoke-")); store.dir = dir; store.opens = 0; });
const folder = () => join(dir, "agent-folder");
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.host.close()));
  rmSync(dir, { recursive: true, force: true });
  expect(unexpected.splice(0)).toEqual([]);
});

function worker(vars: Record<string, unknown> = {}) {
  const sent: { args: string[]; config: string }[] = [];
  let health = 0;
  const container = {
    fetch: async (...request: [url: string, init?: { body?: string }]) => {
      if (isDeepStrictEqual(request, ["http://cli/health"])) { health++; return new Response("ok"); }
      const [url, init] = request;
      let body: any;
      if (typeof init?.body === "string") try { body = JSON.parse(init.body); } catch {}
      sent.push(body);
      const is = (command: string) => isDeepStrictEqual([url, { ...init, body }], ["http://cli/run", { method: "POST", body: { args: ["--env", "staging", command], config } }]);
      if (is("me")) return Response.json({ stdout: JSON.stringify({ ok: true, data: { profile: { id: AGENT_ID } } }), stderr: "" });
      if (is("discover")) return Response.json({ stdout: JSON.stringify({ ok: true, data: { tasks: [] } }), stderr: "" });
      unexpected.push(request);
      return new Response(null, { status: 500 });
    },
  };
  const env = { AGENT_ID: "my-agent", CLI_ENV: "staging", CONSOLE_TOKEN: TOKEN, TASKFAST_CONFIG: config, CLI: { getByName: () => container }, ...vars };
  const ctx = { storage: { getAlarm: async () => null, setAlarm: async () => {} }, blockConcurrencyWhile: async (work: () => Promise<void>) => work(), waitUntil: () => {} };
  const agent = new Agent(ctx as never, env as never);
  agents.push(agent);
  return { agent, sent, health: () => health };
}
const roster = (agent: InstanceType<typeof Agent>) => agent.fetch(new Request("https://agent.example/api/agents", { headers: { authorization: `Bearer ${TOKEN}` } }));

describe("the Worker's Durable Object startup", () => {
  it("makes and uses the agent folder it is given, never the default", () => {
    worker();
    expect(existsSync(folder())).toBe(true);
  });
  it.each([
    ["an absolute path", "/home/me/wallet.json"],
    ["a path that leaves the folder", "../wallet.json"],
    ["a number", 7],
    ["an empty string", ""],
  ])("stops a wallet reference that is %s before the store opens or the Container is reached", async (_name, keystore_path) => {
    const { agent, sent, health } = worker({ TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path }) });
    await agent.alarm();
    const body = await (await roster(agent)).json() as { agents: { state: string; reason: string }[] };
    expect(body.agents[0]).toMatchObject({ state: "stopped", reason: expect.stringMatching(/^keystore_path in the TASKFAST_CONFIG secret must /) });
    expect(JSON.stringify(body)).not.toContain("wallet.json");
    expect([sent.length, health(), store.opens]).toEqual([0, 0, 0]);
  });
  it("stops a config for another environment before the store opens or the Container is reached", async () => {
    const { agent, sent, health } = worker({ CLI_ENV: "prod" });
    await agent.alarm();
    const body = await (await roster(agent)).json();
    expect(body).toEqual({ env: "prod", agents: [{ id: "my-agent", generation: 1, state: "stopped", reason: "configured for staging, selected prod" }] });
    expect([sent.length, health(), store.opens]).toEqual([0, 0, 0]);
  });
  it("stops a config with no environment and tells the owner to update the secret", async () => {
    const { agent, sent, health } = worker({ TASKFAST_CONFIG: JSON.stringify({ api_key: "synthetic-key" }) });
    await agent.alarm();
    const body = await (await roster(agent)).json() as { agents: { reason: string }[] };
    expect(body.agents[0]!.reason).toBe("no environment in the TASKFAST_CONFIG secret; add an environment (prod, staging or local) to the TASKFAST_CONFIG secret and redeploy");
    expect(JSON.stringify(body)).not.toContain("synthetic-key");
    expect([sent.length, health(), store.opens]).toEqual([0, 0, 0]);
  });
  it.each([undefined, "", "production", "dev"])("answers 503 and touches nothing when CLI_ENV is %j", async (value) => {
    const { agent, sent, health } = worker({ CLI_ENV: value });
    await agent.alarm();
    const response = await roster(agent);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "CLI_ENV must be one of prod, staging, local" });
    expect([sent.length, health(), store.opens]).toEqual([0, 0, 0]);
  });
  it("sends a matching config to the Container with the environment first", async () => {
    const { agent, sent, health } = worker();
    expect(parseSecrets).toHaveBeenCalledTimes(0);
    await agent.alarm();
    const body = await (await roster(agent)).json();
    expect(parseSecrets).toHaveBeenCalledTimes(1);
    expect(body).toEqual({ env: "staging", agents: [{ id: "my-agent", generation: 1, state: "ready", role: "worker" }] });
    expect(sent[0]).toMatchObject({ args: ["--env", "staging", "me"], config });
    expect(health()).toBeGreaterThan(0);
    expect(store.opens).toBe(1);
  });
});

describe("the Worker's console route", () => {
  it("serves an authenticated roster read through the Worker entry and the Durable Object, and refuses it without the bearer token", async () => {
    const { agent } = worker();
    const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const team = "https://owner.cloudflareaccess.com";
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const head = b64({ alg: "RS256", kid: "k1" });
    const body = b64({ iss: team, aud: ["aud-tag"], exp: Math.floor(Date.now() / 1000) + 600 });
    const jwt = `${head}.${body}.${createSign("RSA-SHA256").update(`${head}.${body}`).sign(pair.privateKey).toString("base64url")}`;
    vi.stubGlobal("fetch", async () => Response.json({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" }] }));
    try {
      const env = { AGENT_ID: "my-agent", CONSOLE_TOKEN: TOKEN, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: "aud-tag", AGENT: { getByName: () => agent } };
      const read = (headers: Record<string, string>) => entry.fetch(new Request("https://agent.example/api/agents", { headers: { "cf-access-jwt-assertion": jwt, ...headers } }), env as never);
      const allowed = await read({ authorization: `Bearer ${TOKEN}` });
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toMatchObject({ env: "staging", agents: [{ id: "my-agent", state: "ready" }] });
      expect((await read({})).status).toBe(401);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe("the Worker's webhook route", () => {
  const SECRET = "whsec_test";
  const delivered: string[] = [];
  async function post(body: string | Uint8Array, o: { method?: string; headers?: Record<string, string>; sign?: boolean; status?: number; reject?: boolean } = {}) {
    const timestamp = new Date().toISOString();
    const signature = createHmac("sha256", SECRET).update(`${timestamp}.`).update(body).digest("hex");
    const env = { AGENT_ID: "my-agent", WEBHOOK_SECRET: SECRET, AGENT: { getByName: () => ({ deliver: async (text: string) => { delivered.push(text); if (o.reject) throw new Error("rpc failed"); return o.status ?? 200; } }) } };
    const method = o.method ?? "POST";
    const request = new Request("https://agent.example/webhooks/taskfast", {
      method, ...(method === "GET" ? {} : { body }),
      headers: { "x-webhook-timestamp": timestamp, "x-webhook-signature": o.sign === false ? "0".repeat(64) : signature, ...o.headers },
    });
    const response = await entry.fetch(request, env as never);
    return { status: response.status, body: await response.json() as { error?: string; ok?: boolean } };
  }
  beforeEach(() => { delivered.length = 0; });
  it("answers 413 at once for a cloned request whose other copy stays unread", async () => {
    const env = { AGENT_ID: "my-agent", WEBHOOK_SECRET: SECRET, AGENT: { getByName: () => ({ deliver: async () => 200 }) } };
    const big = new Request("https://agent.example/webhooks/taskfast", { method: "POST", body: "x".repeat(1024 * 1024 + 1) });
    const unread = big.clone();
    const outcome = await Promise.race([entry.fetch(big, env as never).then((response) => response.status), new Promise<string>((resolve) => { setTimeout(() => resolve("hung"), 1000); })]);
    expect(outcome).toBe(413);
    expect(unread.bodyUsed).toBe(false);
  });
  it("answers 405 to any method but POST", async () => {
    expect((await post("{}", { method: "GET" })).status).toBe(405);
  });
  it("counts the size limit in UTF-8 bytes, not UTF-16 code units", async () => {
    expect((await post("é".repeat(600_000))).status).toBe(413);
    expect(delivered).toEqual([]);
  });
  it("refuses a content-length that is not a whole number", async () => {
    expect((await post("{}", { headers: { "content-length": "abc" } })).status).toBe(400);
    expect(delivered).toEqual([]);
  });
  it("answers the retry response when the agent's delivery rejects", async () => {
    expect(await post("{}", { reject: true })).toEqual({ status: 503, body: { error: "not admitted; retry" } });
  });
  it("verifies the signature over the received bytes, including a byte-order mark", async () => {
    expect(await post("\uFEFF{}")).toEqual({ status: 200, body: { ok: true } });
    expect(delivered).toEqual(["{}"]);
  });
  it("answers 400 for a signed body that is not valid UTF-8, and never admits altered text", async () => {
    const body = Buffer.concat([Buffer.from('{"note":"'), Buffer.from([0xff]), Buffer.from('"}')]);
    expect(await post(body)).toEqual({ status: 400, body: { error: "body is not valid UTF-8" } });
    expect(delivered).toEqual([]);
  });
  it("refuses a bad signature before anything reaches the agent", async () => {
    expect((await post("{}", { sign: false })).status).toBe(401);
    expect(delivered).toEqual([]);
  });
  it("answers 200 after the agent admits it, 400 for a body the agent cannot read, and 503 only when it must retry", async () => {
    expect(await post("{}")).toEqual({ status: 200, body: { ok: true } });
    expect(await post("{", { status: 400 })).toEqual({ status: 400, body: { error: "body is not JSON" } });
    expect(await post("{}", { status: 503 })).toEqual({ status: 503, body: { error: "not admitted; retry" } });
  });
});

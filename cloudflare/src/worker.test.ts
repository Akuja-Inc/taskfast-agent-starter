import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const { Agent } = await import("./worker.js");
const { parseSecrets } = await import("./secrets.js");

const AGENT_ID = "33333333-3333-4333-8333-333333333333";
const TOKEN = "ab".repeat(32);
const config = JSON.stringify({ environment: "staging", api_key: "synthetic-key" });
const agents: InstanceType<typeof Agent>[] = [];
let dir = "";
beforeEach(() => { vi.mocked(parseSecrets).mockClear(); dir = mkdtempSync(join(tmpdir(), "worker-smoke-")); store.dir = dir; store.opens = 0; });
const folder = () => join(dir, "agent-folder");
afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.host.close()));
  rmSync(dir, { recursive: true, force: true });
});

function worker(vars: Record<string, unknown> = {}) {
  const sent: { args: string[]; config: string }[] = [];
  let health = 0;
  const container = {
    fetch: async (url: string, init?: { body?: string }) => {
      if (url.endsWith("/health")) { health++; return new Response("ok"); }
      sent.push(JSON.parse(init?.body ?? "{}"));
      return Response.json({ stdout: JSON.stringify({ ok: true, data: { profile: { id: AGENT_ID } } }), stderr: "" });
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

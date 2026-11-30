import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { reply, workerIngress } from "./ingress.js";

const access = { teamDomain: "https://owner.cloudflareaccess.com", audience: "aud-tag" };
const NOW = Date.parse("2026-10-23T12:00:00Z");
const TOKEN = "ab".repeat(32);
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const keys = { keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "k1" }] };
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const head = b64({ alg: "RS256", kid: "k1" });
const body = b64({ iss: access.teamDomain, aud: [access.audience], exp: NOW / 1000 + 600 });
const jwt = `${head}.${body}.${createSign("RSA-SHA256").update(`${head}.${body}`).sign(pair.privateKey).toString("base64url")}`;

const ingress = (token = TOKEN) => workerIngress({ access, token, webhookSecret: "", deliver: async () => 200, forward: async () => new Response(null, { status: 299 }), now: () => NOW, fetchKeys: async () => keys });
const decide = async (response: Response): Promise<Response | "forward"> => response.status === 299 ? "forward" : response;
const check = (path: string, headers: Record<string, string> = {}, method = "GET", token = TOKEN) =>
  ingress(token)(new Request(`https://agent.example${path}`, { method, headers })).then(decide);
const status = async (decision: Response | "forward") => decision === "forward" ? "forward" : decision.status;
const signedIn = { "cf-access-jwt-assertion": jwt };
const api = { ...signedIn, authorization: `Bearer ${TOKEN}` };

describe("workerIngress console route", () => {
  it("refuses everything without a valid Access token, before reading the token or path", async () => {
    for (const path of ["/", "/api/agents", "/api/agents/my-agent", "/nope"]) {
      expect(await status(await check(path))).toBe(403);
      expect(await status(await check(path, { authorization: `Bearer ${TOKEN}`, "cf-access-jwt-assertion": "x.y.z" }))).toBe(403);
    }
  });
  it("serves the console page, with its content policy, to a signed-in owner", async () => {
    const page = await check("/agents/my-agent", signedIn);
    expect(page).not.toBe("forward");
    const response = page as Response;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await response.text()).toContain("<html");
  });
  it("needs the console token for the API", async () => {
    expect(await status(await check("/api/agents", signedIn))).toBe(401);
    expect(await status(await check("/api/agents", { ...signedIn, authorization: `Bearer ${"cd".repeat(32)}` }))).toBe(401);
    expect(await check("/api/agents", api)).toBe("forward");
    expect(await check("/api/agents/my-agent", api)).toBe("forward");
  });
  it("is read-only and same-origin", async () => {
    expect(await status(await check("/api/agents/my-agent", api, "POST"))).toBe(405);
    expect(await status(await check("/api/agents/my-agent", { ...api, origin: "https://evil.example" }))).toBe(403);
    expect(await check("/api/agents/my-agent", { ...api, origin: "https://agent.example" })).toBe("forward");
  });
  it("checks the path of the URL it is given, before URL parsing collapses dot segments", async () => {
    for (const path of ["/x/../api/agents", "/agents/x/../my-agent"]) {
      const request = { url: `https://agent.example${path}`, method: "GET", headers: new Headers(api) } as Request;
      expect(await status(await ingress()(request).then(decide))).toBe(404);
    }
  });
  it("refuses an API path in the given URL that changes when parsed, before forwarding", async () => {
    for (const path of ["/api/x/../agents", "/api/agents/%2e%2e/agents"]) {
      const request = { url: `https://agent.example${path}`, method: "GET", headers: new Headers(api) } as Request;
      expect(await status(await ingress()(request).then(decide))).toBe(404);
    }
    expect(await check("/api/agents", api)).toBe("forward");
  });
  it("lets only the exact webhook path skip Access, including paths that nest under it or fold into it", async () => {
    let reached = 0;
    const guarded = workerIngress({ access, token: TOKEN, webhookSecret: "s", deliver: async () => { reached++; return 200; }, forward: async () => { reached++; return new Response(null, { status: 299 }); }, now: () => NOW, fetchKeys: async () => keys });
    for (const path of ["/webhooks/taskfast/", "/webhooks/taskfast/x", "/webhooks/taskfast/../api/agents", "/webhooks/taskfast%2f..%2fapi%2fagents", "/webhooks//taskfast"]) {
      const response = await guarded(new Request(`https://agent.example${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
      expect(response.status, path).toBe(403);
    }
    expect(reached).toBe(0);
  });
  it("rejects reads this console does not serve before forwarding", async () => {
    let forwarded = 0;
    const counting = workerIngress({ access, token: TOKEN, webhookSecret: "", deliver: async () => 200, forward: async () => { forwarded++; return new Response(null, { status: 299 }); }, now: () => NOW, fetchKeys: async () => keys });
    for (const path of ["/api/agents/my-agent/stream", "/api/agents/my-agent/capabilities", "/api/agents/my-agent/messages"]) {
      expect((await counting(new Request(`https://agent.example${path}`, { headers: api }))).status).toBe(404);
    }
    expect(forwarded).toBe(0);
    expect((await counting(new Request("https://agent.example/api/agents/my-agent", { headers: api }))).status).toBe(299);
    expect(forwarded).toBe(1);
  });
  it("serializes a reply that forbids a body", async () => {
    const response = reply(204, "");
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
  });
  it("answers 503, not 403, when Access keys are still refreshing", async () => {
    const refreshing = workerIngress({ access, token: TOKEN, webhookSecret: "", deliver: async () => 200, forward: async () => new Response(null, { status: 299 }), verifier: async () => ({ ok: false, reason: "Access keys are refreshing; retry", retry: true }) });
    expect((await refreshing(new Request("https://agent.example/api/agents", { headers: api }))).status).toBe(503);
  });
  it("refuses to serve without a well-formed console token secret", async () => {
    expect(await status(await check("/api/agents", api, "GET", ""))).toBe(500);
    expect(await status(await check("/api/agents", { ...signedIn, authorization: "Bearer " }, "GET", ""))).toBe(500);
  });
});

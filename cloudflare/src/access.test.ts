import { generateKeyPairSync, createSign } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { accessVerifier, type FetchKeys } from "./access.js";

const config = { teamDomain: "https://owner.cloudflareaccess.com", audience: "aud-tag" };
const NOW = Date.parse("2026-10-23T12:00:00Z");
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...pair.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256" };
const b64 = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");

function mint(claims: Record<string, unknown> = {}, o: { kid?: string; alg?: string; key?: typeof pair.privateKey } = {}) {
  const head = b64({ alg: o.alg ?? "RS256", kid: o.kid ?? "k1", typ: "JWT" });
  const body = b64({ iss: config.teamDomain, aud: [config.audience], exp: NOW / 1000 + 600, email: "owner@example.com", ...claims });
  const signature = createSign("RSA-SHA256").update(`${head}.${body}`).sign(o.key ?? pair.privateKey).toString("base64url");
  return `${head}.${body}.${signature}`;
}
let fetches = 0;
const fetchKeys: FetchKeys = async (url) => {
  expect(url).toBe("https://owner.cloudflareaccess.com/cdn-cgi/access/certs");
  fetches++;
  return { keys: [jwk] };
};
let verify = accessVerifier(fetchKeys);
const check = (token: string | null) => verify(token, config, NOW);

beforeEach(() => { verify = accessVerifier(fetchKeys); fetches = 0; });

describe("accessVerifier", () => {
  it("accepts a token signed by the team for this application", async () => {
    expect(await check(mint())).toEqual({ ok: true, email: "owner@example.com" });
  });
  it.each([
    ["missing", null, "missing Access token"],
    ["empty", "", "missing Access token"],
    ["not a JWT", "abc", "malformed Access token"],
    ["garbage parts", "a.b.c", "malformed Access token"],
    ["expired", mint({ exp: NOW / 1000 - 120 }), "expired Access token"],
    ["no expiry", mint({ exp: undefined }), "expired Access token"],
    ["not yet valid", mint({ nbf: NOW / 1000 + 600 }), "Access token not valid yet"],
    ["wrong audience", mint({ aud: ["someone-else"] }), "Access token for another application"],
    ["wrong issuer", mint({ iss: "https://attacker.cloudflareaccess.com" }), "Access token from another team"],
    ["another key", mint({}, { key: other.privateKey }), "bad Access token signature"],
    ["unknown kid", mint({}, { kid: "k9" }), "unknown Access signing key"],
    ["alg none", mint({}, { alg: "none" }), "unsupported Access token algorithm"],
    ["HS256", mint({}, { alg: "HS256" }), "unsupported Access token algorithm"],
  ])("refuses a %s token", async (_name, token, reason) => {
    expect(await check(token)).toEqual({ ok: false, reason });
  });
  it("refuses a token whose claims were edited after signing", async () => {
    const [head, , signature] = mint().split(".");
    const forged = `${head}.${b64({ iss: config.teamDomain, aud: [config.audience], exp: NOW / 1000 + 600, email: "intruder@example.com" })}.${signature}`;
    expect(await check(forged)).toEqual({ ok: false, reason: "bad Access token signature" });
  });
  it("accepts a string audience", async () => {
    expect((await check(mint({ aud: config.audience }))).ok).toBe(true);
  });
  it("caches keys, and refetches an unseen key id once the fetch is a minute old", async () => {
    await check(mint());
    await check(mint());
    expect(fetches).toBe(1);
    await check(mint({}, { kid: "k9" }));
    expect(fetches).toBe(1);
    await verify(mint({}, { kid: "k9" }), config, NOW + 61_000);
    expect(fetches).toBe(2);
  });
  it("fetches keys at most once a minute for unknown key ids", async () => {
    for (let i = 0; i < 5; i++) await verify(mint({}, { kid: `x${i}` }), config, NOW + i * 1000);
    expect(fetches).toBe(1);
    await verify(mint({}, { kid: "x9" }), config, NOW + 61_000);
    expect(fetches).toBe(2);
  });
  it("lets every concurrent cold request fetch and verify its own token", async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => check(mint())));
    expect(fetches).toBe(5);
    expect(results.every((result) => result.ok)).toBe(true);
  });
  it("does not let a fetch that never settles block another request", async () => {
    let calls = 0;
    const stalls = accessVerifier(async () => { calls++; return calls === 1 ? new Promise<never>(() => {}) : { keys: [jwk] }; });
    void stalls(mint(), config, NOW);
    expect(await stalls(mint(), config, NOW + 1000)).toMatchObject({ ok: true });
    expect(calls).toBe(2);
  });
  it("keeps the keys of the newest fetch when two fetches finish out of order", async () => {
    const rotated = { ...other.publicKey.export({ format: "jwk" }), kid: "k2", alg: "RS256" };
    const releases: (() => void)[] = [];
    const answers = [{ keys: [jwk] }, { keys: [jwk, rotated] }, { keys: [jwk, rotated] }];
    let calls = 0;
    const verifier = accessVerifier((): Promise<{ keys: typeof answers[number]["keys"] }> => {
      const answer = answers[calls++]!;
      return new Promise((resolve) => { releases.push(() => resolve(answer)); });
    });
    const older = verifier(mint(), config, NOW);
    const newer = verifier(mint({}, { kid: "k2", key: other.privateKey }), config, NOW + 1000);
    releases[1]!();
    expect(await newer).toMatchObject({ ok: true });
    releases[0]!();
    expect(await older).toMatchObject({ ok: true });
    expect(await verifier(mint({}, { kid: "k2", key: other.privateKey }), config, NOW + 2000)).toMatchObject({ ok: true });
    expect(calls).toBe(2);
    expect(await verifier(mint({}, { kid: "k9" }), config, NOW + 60_500)).toEqual({ ok: false, reason: "unknown Access signing key" });
    expect(calls).toBe(2);
    const later = verifier(mint({}, { kid: "k9" }), config, NOW + 61_100);
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases[2]!();
    expect(await later).toEqual({ ok: false, reason: "unknown Access signing key" });
    expect(calls).toBe(3);
  });
  it("backs off after a failed certs fetch and gives each fetch a deadline", async () => {
    let tries = 0;
    const down = accessVerifier(async () => { tries++; throw new Error("down"); });
    for (let i = 0; i < 5; i++) expect(await down(mint(), config, NOW + i * 1000)).toEqual({ ok: false, reason: "Access keys are unavailable" });
    expect(tries).toBe(1);
    await down(mint(), config, NOW + 6000);
    expect(tries).toBe(2);
    const hangs = accessVerifier(() => new Promise<never>(() => {}), { deadlineMs: 20 });
    expect(await hangs(mint(), config, NOW)).toEqual({ ok: false, reason: "Access keys are unavailable" });
  });
  it("aborts a fetch that passes its deadline and does not retry it until the backoff ends", async () => {
    const signals: AbortSignal[] = [];
    const hangs = accessVerifier((_url, signal) => new Promise<never>((_resolve, reject) => {
      signals.push(signal!);
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }), { deadlineMs: 20 });
    expect(await hangs(mint(), config, NOW)).toEqual({ ok: false, reason: "Access keys are unavailable" });
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(true);
    expect(await hangs(mint(), config, NOW + 20)).toEqual({ ok: false, reason: "Access keys are unavailable" });
    expect(signals).toHaveLength(1);
    await hangs(mint(), config, NOW + 20 + 5000);
    expect(signals).toHaveLength(2);
  });
  it("starts the full cooldown when a fetch fails late, not when it started", async () => {
    vi.useFakeTimers();
    try {
      let tries = 0;
      const slow = accessVerifier(() => { tries++; return new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error("down")), 4900); }); });
      const first = slow(mint(), config, NOW);
      await vi.advanceTimersByTimeAsync(4900);
      expect(await first).toEqual({ ok: false, reason: "Access keys are unavailable" });
      expect(await slow(mint(), config, NOW + 9899)).toEqual({ ok: false, reason: "Access keys are unavailable" });
      expect(tries).toBe(1);
      const next = slow(mint(), config, NOW + 9900);
      await vi.advanceTimersByTimeAsync(4900);
      await next;
      expect(tries).toBe(2);
    } finally { vi.useRealTimers(); }
  });
  it("answers a retryable refusal, not an unknown key, while a rotation refresh is still running", async () => {
    const rotated = { ...other.publicKey.export({ format: "jwk" }), kid: "k2", alg: "RS256" };
    let release: () => void = () => {};
    let calls = 0;
    const verifier = accessVerifier(() => {
      calls++;
      if (calls === 1) return Promise.resolve({ keys: [jwk] });
      return new Promise((resolve) => { release = () => resolve({ keys: [jwk, rotated] }); });
    });
    const rotatedToken = () => mint({}, { kid: "k2", key: other.privateKey });
    expect(await verifier(mint(), config, NOW)).toMatchObject({ ok: true });
    const first = verifier(rotatedToken(), config, NOW + 61_000);
    await Promise.resolve();
    expect(await verifier(rotatedToken(), config, NOW + 61_500)).toEqual({ ok: false, reason: "Access keys are refreshing; retry", retry: true });
    expect(await verifier(mint({}, { kid: "k9" }), config, NOW + 61_600)).toEqual({ ok: false, reason: "Access keys are refreshing; retry", retry: true });
    release();
    expect(await first).toMatchObject({ ok: true });
    expect(await verifier(rotatedToken(), config, NOW + 62_000)).toMatchObject({ ok: true });
    expect(await verifier(mint({}, { kid: "k9" }), config, NOW + 62_100)).toEqual({ ok: false, reason: "unknown Access signing key" });
    expect(calls).toBe(2);
  });
  it("retries a failed rotation refresh after the failure backoff, with a retryable refusal until then", async () => {
    const rotated = { ...other.publicKey.export({ format: "jwk" }), kid: "k2", alg: "RS256" };
    let calls = 0;
    let recovered = false;
    const verifier = accessVerifier(async () => {
      calls++;
      if (calls > 1 && !recovered) throw new Error("down");
      return { keys: calls === 1 ? [jwk] : [jwk, rotated] };
    });
    const rotatedToken = () => mint({}, { kid: "k2", key: other.privateKey });
    expect(await verifier(mint(), config, NOW)).toMatchObject({ ok: true });
    const retry = { ok: false, reason: "Access keys are unavailable; retry", retry: true };
    expect(await verifier(rotatedToken(), config, NOW + 61_000)).toEqual(retry);
    expect(await verifier(rotatedToken(), config, NOW + 62_000)).toEqual(retry);
    expect(calls).toBe(2);
    expect(await verifier(mint(), config, NOW + 62_000)).toMatchObject({ ok: true });
    recovered = true;
    expect(await verifier(rotatedToken(), config, NOW + 66_100)).toMatchObject({ ok: true });
    expect(calls).toBe(3);
  });
  it("lets a later request refresh once the marker of a refresh that never finished has expired", async () => {
    const rotated = { ...other.publicKey.export({ format: "jwk" }), kid: "k2", alg: "RS256" };
    let calls = 0;
    const verifier = accessVerifier(() => {
      calls++;
      if (calls === 2) return new Promise<never>(() => {});
      return Promise.resolve({ keys: calls === 1 ? [jwk] : [jwk, rotated] });
    });
    const rotatedToken = () => mint({}, { kid: "k2", key: other.privateKey });
    expect(await verifier(mint(), config, NOW)).toMatchObject({ ok: true });
    void verifier(rotatedToken(), config, NOW + 61_000);
    await Promise.resolve();
    expect(await verifier(rotatedToken(), config, NOW + 62_000)).toEqual({ ok: false, reason: "Access keys are refreshing; retry", retry: true });
    expect(await verifier(rotatedToken(), config, NOW + 66_100)).toMatchObject({ ok: true });
    expect(calls).toBe(3);
  });
  it("keeps its keys per verifier, not for the whole process", async () => {
    await check(mint());
    let second = 0;
    await accessVerifier(async () => { second++; return { keys: [jwk] }; })(mint(), config, NOW);
    expect(second).toBe(1);
  });
  it("refuses when the certs endpoint fails", async () => {
    const result = await accessVerifier(async () => { throw new Error("down"); })(mint(), config, NOW);
    expect(result).toEqual({ ok: false, reason: "Access keys are unavailable" });
  });
});

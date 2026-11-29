// Cloudflare Access check. The Worker runs it on every console request before it
// touches the agent's Durable Object, so a refused request reads and writes nothing.
// RS256 only, keys from the team's certs endpoint, and `iss`, `aud` and `exp` checked
// here: the Worker never trusts that Access sat in front of it.

export interface AccessConfig {
  // https://<team>.cloudflareaccess.com, no trailing slash.
  teamDomain: string;
  // The Access application's AUD tag.
  audience: string;
}
type Jwk = JsonWebKey & { kid?: string };
export type FetchKeys = (url: string, signal?: AbortSignal) => Promise<{ keys: Jwk[] }>;

const KEY_TTL_MS = 10 * 60_000;
const REFRESH_MS = 60_000;
const SKEW_S = 60;
const FETCH_DEADLINE_MS = 5000;
const FAILURE_BACKOFF_MS = 5000;

const decoder = new TextDecoder();
function base64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
const json = (part: string): Record<string, unknown> => {
  const value: unknown = JSON.parse(decoder.decode(base64url(part)));
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
  return value as Record<string, unknown>;
};

export const fetchAccessKeys: FetchKeys = async (url, signal) => {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`certs endpoint answered ${response.status}`);
  return response.json() as Promise<{ keys: Jwk[] }>;
};

export type AccessResult = { ok: true; email?: string } | { ok: false; reason: string; retry?: true };
export type AccessVerifier = (token: string | null, config: AccessConfig, now?: number) => Promise<AccessResult>;

export function accessVerifier(fetchKeys: FetchKeys = fetchAccessKeys, o: { deadlineMs?: number } = {}): AccessVerifier {
  const caches = new Map<string, { at: number; keys: Jwk[]; order: number }>();
  const refreshedAt = new Map<string, number>();
  const failedAt = new Map<string, number>();
  const settledOrder = new Map<string, number>();
  const refreshing = new Map<string, { order: number; until: number }>();
  const isRefreshing = (url: string, now: number) => now < (refreshing.get(url)?.until ?? -Infinity);
  let started = 0;
  async function keysFor(url: string, now: number, refresh: boolean): Promise<Jwk[]> {
    const cached = caches.get(url);
    const usable = cached && now - cached.at < KEY_TTL_MS ? cached.keys : undefined;
    if (usable && !refresh) return usable;
    const failed = failedAt.get(url);
    const backingOff = failed !== undefined && now - failed < FAILURE_BACKOFF_MS;
    if (usable && (isRefreshing(url, now) || backingOff || now - (refreshedAt.get(url) ?? -Infinity) < REFRESH_MS)) return usable;
    if (backingOff) throw new Error("certs endpoint failed recently");
    const order = ++started;
    const deadline = o.deadlineMs ?? FETCH_DEADLINE_MS;
    const controller = new AbortController();
    const startedAt = Date.now();
    if (usable) refreshing.set(url, { order, until: now + deadline });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      const { keys } = await Promise.race([
        fetchKeys(url, controller.signal),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { timedOut = true; controller.abort(); reject(new Error("certs fetch timed out")); }, deadline);
        }),
      ]);
      if (!Array.isArray(keys)) throw new Error("certs endpoint returned no keys");
      if (order > (settledOrder.get(url) ?? 0)) {
        settledOrder.set(url, order);
        failedAt.delete(url);
        refreshedAt.set(url, now + (Date.now() - startedAt));
      }
      if (!((caches.get(url)?.order ?? 0) > order)) caches.set(url, { at: now, keys, order });
      return keys;
    } catch (error) {
      if (order > (settledOrder.get(url) ?? 0)) {
        settledOrder.set(url, order);
        failedAt.set(url, now + (timedOut ? deadline : Date.now() - startedAt));
      }
      throw error;
    } finally { clearTimeout(timer); if (refreshing.get(url)?.order === order) refreshing.delete(url); }
  }
  return async (token, config, at) => {
    if (!token) return { ok: false, reason: "missing Access token" };
    const parts = token.split(".");
    if (parts.length !== 3) return { ok: false, reason: "malformed Access token" };
    let header: Record<string, unknown>, claims: Record<string, unknown>;
    try { header = json(parts[0]); claims = json(parts[1]); } catch { return { ok: false, reason: "malformed Access token" }; }
    if (header.alg !== "RS256" || typeof header.kid !== "string") return { ok: false, reason: "unsupported Access token algorithm" };
    const now = at ?? Date.now();
    const url = `${config.teamDomain}/cdn-cgi/access/certs`;
    let jwk: Jwk | undefined;
    try { jwk = (await keysFor(url, now, false)).find((key) => key.kid === header.kid); } catch { return { ok: false, reason: "Access keys are unavailable" }; }
    if (!jwk) {
      try { jwk = (await keysFor(url, now, true)).find((key) => key.kid === header.kid); } catch { return { ok: false, reason: "Access keys are unavailable; retry", retry: true }; }
    }
    if (!jwk) {
      if (isRefreshing(url, now)) return { ok: false, reason: "Access keys are refreshing; retry", retry: true };
      const failed = failedAt.get(url);
      if (failed !== undefined && now - failed < FAILURE_BACKOFF_MS) return { ok: false, reason: "Access keys are unavailable; retry", retry: true };
      return { ok: false, reason: "unknown Access signing key" };
    }
    let valid = false;
    try {
      const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
      valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, base64url(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
    } catch { valid = false; }
    if (!valid) return { ok: false, reason: "bad Access token signature" };
    if (claims.iss !== config.teamDomain) return { ok: false, reason: "Access token from another team" };
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!audience.includes(config.audience)) return { ok: false, reason: "Access token for another application" };
    const seconds = now / 1000;
    if (typeof claims.exp !== "number" || claims.exp + SKEW_S < seconds) return { ok: false, reason: "expired Access token" };
    if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > seconds) return { ok: false, reason: "Access token not valid yet" };
    return { ok: true, ...(typeof claims.email === "string" ? { email: claims.email } : {}) };
  };
}

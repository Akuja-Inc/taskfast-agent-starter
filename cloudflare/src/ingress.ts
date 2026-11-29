// Everything the Worker decides before a request reaches the agent's Durable Object:
// the webhook route outside Access, then Access, origin and the console token for the
// console. A plain Fetch function, so Node tests run it; worker.ts only supplies bindings.
import { PAGE } from "../../src/console-page.js";
import { consoleNavigation } from "../../src/console-navigation.js";
import { rawPathOf, reply as consoleReply, sameToken, type ConsoleResponse } from "../../src/console.js";
import { accessVerifier, type AccessConfig, type AccessVerifier, type FetchKeys } from "./access.js";
import { MAX_WEBHOOK_BYTES, verifyWebhook, WEBHOOK_PATH } from "./webhook.js";

export interface IngressOptions {
  access: AccessConfig;
  // The console page's bearer token: 64 hex characters, a Worker secret.
  token: string;
  // The signing secret `taskfast webhook register` returned; empty refuses every webhook.
  webhookSecret: string;
  // Hands a verified webhook body to the agent and returns the status to answer with.
  deliver(body: string): Promise<number>;
  // Sends an allowed console request to the agent.
  forward(request: Request): Promise<Response>;
  // Owns the Access keys. The Worker passes one that lives as long as the isolate.
  verifier?: AccessVerifier;
  fetchKeys?: FetchKeys;
  now?: () => number;
}

export const toResponse = ({ status, text, headers }: ConsoleResponse): Response => new Response(text || null, { status, headers });
export const reply = (status: number, body: unknown, type?: string): Response => toResponse(consoleReply(status, body, type));
const { read: readDestination } = consoleNavigation();

// The body as text, or undefined once it passes `maximum` bytes. Counts UTF-8 bytes as
// they arrive, so an oversize body is never held whole.
async function readBody(request: Request, maximum: number): Promise<string | undefined> {
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      const bytes = new Uint8Array(size);
      chunks.reduce((at, chunk) => (bytes.set(chunk, at), at + chunk.byteLength), 0);
      return new TextDecoder().decode(bytes);
    }
    size += value.byteLength;
    if (size > maximum) { await reader.cancel(); return undefined; }
    chunks.push(value);
  }
}

export function workerIngress(o: IngressOptions): (request: Request) => Promise<Response> {
  const verify = o.verifier ?? accessVerifier(o.fetchKeys);
  const now = () => o.now?.() ?? Date.now();

  // Outside Access: TaskFast posts here, and the HMAC is the only credential.
  async function webhook(request: Request): Promise<Response> {
    if (request.method !== "POST") return reply(405, { error: "POST only" });
    const length = request.headers.get("content-length");
    if (length !== null && !/^\d+$/.test(length)) return reply(400, { error: "content-length must be a whole number" });
    if (length !== null && Number(length) > MAX_WEBHOOK_BYTES) return reply(413, { error: "too large" });
    const body = await readBody(request, MAX_WEBHOOK_BYTES);
    if (body === undefined) return reply(413, { error: "too large" });
    const signed = verifyWebhook(body, request.headers, o.webhookSecret, now());
    if (!signed.ok) return reply(401, { error: signed.reason });
    const status = await o.deliver(body);
    return reply(status, status === 200 ? { ok: true } : status === 400 ? { error: "body is not JSON" } : { error: "not admitted; retry" });
  }

  // Reads only until writes go through policy (#144 PR4): every other method is refused here.
  async function consoleRoute(request: Request, rawPath: string): Promise<Response> {
    if (!/^[0-9a-f]{64}$/.test(o.token)) return reply(500, { error: "console token secret is missing or malformed" });
    const access = await verify(request.headers.get("cf-access-jwt-assertion"), o.access, now());
    if (!access.ok) return reply(403, { error: access.reason });
    // The page must talk only to its own origin, like the local console.
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) return reply(403, { error: "unknown origin" });
    if (request.method !== "GET") return reply(405, { error: "this console is read-only for now" });
    if (!rawPath.startsWith("/api/")) return readDestination(rawPath, "").invalid ? reply(404, { error: "not found" }) : reply(200, PAGE, "text/html");
    if (!sameToken(request.headers.get("authorization"), o.token)) return reply(401, { error: "missing or wrong console token" });
    return o.forward(request);
  }

  return (request) => {
    // The path as the request wrote it: a runtime that does not normalize first must not
    // let a dot segment turn a page request into an API one, or the reverse.
    const rawPath = rawPathOf(request.url);
    return rawPath === WEBHOOK_PATH ? webhook(request) : consoleRoute(request, rawPath);
  };
}

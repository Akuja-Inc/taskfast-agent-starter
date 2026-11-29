import { PAGE } from "../../src/console-page.js";
import { consoleNavigation } from "../../src/console-navigation.js";
import { consoleRoute as parseRoute, pathChanges, rawPathOf, reply as consoleReply, sameToken, type ConsoleResponse } from "../../src/console.js";
import { accessVerifier, type AccessConfig, type AccessVerifier, type FetchKeys } from "./access.js";
import { MAX_WEBHOOK_BYTES, verifyWebhook, WEBHOOK_PATH } from "./webhook.js";

export interface IngressOptions {
  access: AccessConfig;
  token: string;
  webhookSecret: string;
  deliver(body: string): Promise<number>;
  forward(request: Request): Promise<Response>;
  verifier?: AccessVerifier;
  fetchKeys?: FetchKeys;
  now?: () => number;
}

const NULL_BODY = new Set([101, 204, 205, 304]);
export const toResponse = ({ status, text, headers }: ConsoleResponse): Response => new Response(NULL_BODY.has(status) ? null : text, { status, headers });
export const reply = (status: number, body: unknown, type?: string): Response => toResponse(consoleReply(status, body, type));
const { read: readDestination } = consoleNavigation();

async function readBody(request: Request, maximum: number): Promise<Uint8Array | undefined> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      const bytes = new Uint8Array(size);
      chunks.reduce((at, chunk) => (bytes.set(chunk, at), at + chunk.byteLength), 0);
      return bytes;
    }
    size += value.byteLength;
    if (size > maximum) { void reader.cancel().catch(() => {}); return undefined; }
    chunks.push(value);
  }
}

export function workerIngress(o: IngressOptions): (request: Request) => Promise<Response> {
  const verify = o.verifier ?? accessVerifier(o.fetchKeys);
  const now = () => o.now?.() ?? Date.now();

  async function webhook(request: Request): Promise<Response> {
    if (request.method !== "POST") return reply(405, { error: "POST only" });
    const length = request.headers.get("content-length");
    if (length !== null && !/^\d+$/.test(length)) return reply(400, { error: "content-length must be a whole number" });
    if (length !== null && Number(length) > MAX_WEBHOOK_BYTES) return reply(413, { error: "too large" });
    const bytes = await readBody(request, MAX_WEBHOOK_BYTES);
    if (bytes === undefined) return reply(413, { error: "too large" });
    const signed = verifyWebhook(bytes, request.headers, o.webhookSecret, now());
    if (!signed.ok) return reply(401, { error: signed.reason });
    let text: string;
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return reply(400, { error: "body is not valid UTF-8" }); }
    let status: number;
    try { status = await o.deliver(text); } catch { status = 503; }
    return reply(status, status === 200 ? { ok: true } : status === 400 ? { error: "body is not JSON" } : { error: "not admitted; retry" });
  }

  async function consoleRoute(request: Request, rawPath: string): Promise<Response> {
    if (!/^[0-9a-f]{64}$/.test(o.token)) return reply(500, { error: "console token secret is missing or malformed" });
    const access = await verify(request.headers.get("cf-access-jwt-assertion"), o.access, now());
    if (!access.ok) return reply(access.retry ? 503 : 403, { error: access.reason });
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== new URL(request.url).origin) return reply(403, { error: "unknown origin" });
    if (request.method !== "GET") return reply(405, { error: "this console is read-only for now" });
    if (!rawPath.startsWith("/api/")) return readDestination(rawPath, "").invalid ? reply(404, { error: "not found" }) : reply(200, PAGE, "text/html");
    if (!sameToken(request.headers.get("authorization"), o.token)) return reply(401, { error: "missing or wrong console token" });
    if (pathChanges(rawPath)) return reply(404, { error: "not found" });
    const route = parseRoute(rawPath);
    if (!route || route.action !== undefined) return reply(404, { error: "not found" });
    return o.forward(request);
  }

  return (request) => {
    const rawPath = rawPathOf(request.url);
    return rawPath === WEBHOOK_PATH ? webhook(request) : consoleRoute(request, rawPath);
  };
}

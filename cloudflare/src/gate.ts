// What the Worker checks before it forwards a console request to the agent's
// Durable Object. Pure, so Node tests cover it; worker.ts only wires it up.
import { PAGE } from "../../src/console-page.js";
import { consoleNavigation } from "../../src/console-navigation.js";
import { reply as consoleReply, sameToken, type ConsoleResponse } from "../../src/console.js";
import { verifyAccess, type AccessConfig, type FetchKeys } from "./access.js";

export interface GateOptions {
  access: AccessConfig;
  // The console page's bearer token: 64 hex characters, a Worker secret.
  token: string;
  fetchKeys?: FetchKeys;
  now?: number;
}

export const toResponse = ({ status, text, headers }: ConsoleResponse): Response => new Response(text || null, { status, headers });
export const reply = (status: number, body: unknown, type?: string): Response => toResponse(consoleReply(status, body, type));
const { read: readDestination } = consoleNavigation();

// A Response to send as is, or "forward" when the request may reach the agent.
// Reads only until writes go through policy (#144 PR4): every other method is refused here.
export async function gate(request: Request, o: GateOptions): Promise<Response | "forward"> {
  if (!/^[0-9a-f]{64}$/.test(o.token)) return reply(500, { error: "console token secret is missing or malformed" });
  const access = await verifyAccess(request.headers.get("cf-access-jwt-assertion"), o.access, { fetchKeys: o.fetchKeys, now: o.now });
  if (!access.ok) return reply(403, { error: access.reason });
  const url = new URL(request.url);
  // The page must talk only to its own origin, like the local console.
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return reply(403, { error: "unknown origin" });
  if (request.method !== "GET") return reply(405, { error: "this console is read-only for now" });
  const rawPath = url.pathname;
  if (!rawPath.startsWith("/api/")) return readDestination(rawPath, "").invalid ? reply(404, { error: "not found" }) : reply(200, PAGE, "text/html");
  if (!sameToken(request.headers.get("authorization"), o.token)) return reply(401, { error: "missing or wrong console token" });
  return "forward";
}

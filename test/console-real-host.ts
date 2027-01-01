import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { Server, ServerResponse, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";
import { startConsole, type ConsoleAgent, type ConsoleOptions } from "../src/console.js";

export const token = "a".repeat(64);
export interface NamedRequest { method: string; url: string; status: number }
type Exchange = { request: IncomingMessage; response: ServerResponse };
const watchers = new Set<(event: string | symbol, args: unknown[]) => void>();
const emit = Server.prototype.emit;
Server.prototype.emit = function (this: Server, event: string | symbol, ...args: unknown[]) {
  for (const watch of watchers) watch(event, args);
  return Reflect.apply(emit, this, [event, ...args]);
};
const end = ServerResponse.prototype.end;
ServerResponse.prototype.end = function (this: ServerResponse, ...args: unknown[]) {
  if (this.statusCode >= 400) for (const watch of watchers) watch("request", [this.req, this]);
  return Reflect.apply(end, this, args);
} as typeof end;

export function realConsole(...agents: ConsoleAgent[]) {
  return realConsoleWith({}, ...agents);
}

export async function realConsoleWith({ reads, ...options }: Pick<ConsoleOptions, "roster" | "startup" | "capabilities" | "coalesceMs"> &{ reads?: ReadonlySet<string> }, ...agents: ConsoleAgent[]) {
  const server = await startConsole({ ...options, port: 0, token, env: "local", agents: () => agents });
  const known = new WeakSet<IncomingMessage>(), seen = new Set<Exchange>(), unlisted = new WeakSet<Exchange>();
  const record = (message: unknown) => {
    const exchange = message as Exchange;
    if (known.has(exchange.request) || exchange.request.socket.localPort !== server.port) return;
    known.add(exchange.request);
    seen.add(exchange);
    if (reads && !reads.has(exchange.request.url!)) unlisted.add(exchange);
  };
  subscribe("http.server.request.start", record);
  const sockets = new Set<Socket>();
  const accept = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    if (socket.localPort === server.port) sockets.add(socket);
  };
  subscribe("net.server.socket", accept);
  const watch = (event: string | symbol, [first, response]: unknown[]) => {
    if (event === "request") record({ request: first, response });
    if (event === "connection") accept({ socket: first });
  };
  watchers.add(watch);
  const refused = () => [...sockets].flatMap((socket) => {
    const code = (socket.errored as NodeJS.ErrnoException | null)?.code;
    return code?.startsWith("HPE_") && code !== "HPE_INVALID_EOF_STATE" ? [{ method: "unknown", url: "unknown", parserRefused: code }] : [];
  });
  const unnamed = () => [...seen].filter((exchange) => exchange.request.method !== "GET" || exchange.response.statusCode >= 400 || unlisted.has(exchange));
  const report = (exchanges: Exchange[]) => exchanges.map(({ request, response }) => ({ method: request.method, url: request.url, status: response.headersSent ? response.statusCode : undefined }));
  return {
    url: `http://127.0.0.1:${server.port}`,
    async expectRequests(...expected: NamedRequest[]) {
      let matched = unnamed();
      for (let tries = 0; tries < 20 && !isDeepStrictEqual(report(matched), expected); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        matched = unnamed();
      }
      expect(report(matched)).toEqual(expected);
      for (const exchange of matched) seen.delete(exchange);
    },
    async close() {
      await server.close();
      unsubscribe("http.server.request.start", record);
      unsubscribe("net.server.socket", accept);
      watchers.delete(watch);
      expect([...report(unnamed()), ...refused()], "requests the test did not name").toEqual([]);
    },
  };
}

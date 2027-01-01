import { subscribe, unsubscribe } from "node:diagnostics_channel";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { expect } from "vitest";
import { startConsole, type ConsoleAgent, type ConsoleOptions } from "../src/console.js";

export const token = "a".repeat(64);
export interface NamedRequest { method: string; url: string; status: number }
type Exchange = { request: IncomingMessage; response: ServerResponse };

export function realConsole(...agents: ConsoleAgent[]) {
  return realConsoleWith({}, ...agents);
}

export async function realConsoleWith({ reads, ...options }: Pick<ConsoleOptions, "roster" | "capabilities"> & { reads?: ReadonlySet<string> }, ...agents: ConsoleAgent[]) {
  const server = await startConsole({ ...options, port: 0, token, env: "local", agents: () => agents });
  const seen = new Set<Exchange>(), unlisted = new WeakSet<Exchange>();
  const record = (message: unknown) => {
    const exchange = message as Exchange;
    if (exchange.request.socket.localPort !== server.port) return;
    seen.add(exchange);
    if (reads && !reads.has(exchange.request.url!)) unlisted.add(exchange);
  };
  subscribe("http.server.request.start", record);
  const sockets: Socket[] = [];
  const accept = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    if (socket.localPort === server.port) sockets.push(socket);
  };
  subscribe("net.server.socket", accept);
  const refused = () => sockets.flatMap((socket) => {
    const code = (socket.errored as NodeJS.ErrnoException | null)?.code;
    return code?.startsWith("HPE_") && code !== "HPE_INVALID_EOF_STATE" ? [{ method: "unknown", url: "unknown", parserRefused: code }] : [];
  });
  const unnamed = () => [...seen].filter((exchange) => exchange.request.method !== "GET" || exchange.response.statusCode >= 400 || unlisted.has(exchange));
  const report = (exchanges: Exchange[]) => exchanges.map(({ request, response }) => ({ method: request.method, url: request.url, status: response.headersSent ? response.statusCode : undefined }));
  return {
    url: `http://127.0.0.1:${server.port}`,
    async expectRequests(...expected: NamedRequest[]) {
      let matched: Exchange[] = [];
      await expect.poll(() => report(matched = unnamed())).toEqual(expected);
      for (const exchange of matched) seen.delete(exchange);
    },
    async close() {
      await server.close();
      unsubscribe("http.server.request.start", record);
      unsubscribe("net.server.socket", accept);
      expect([...report(unnamed()), ...refused()], "requests the test did not name").toEqual([]);
    },
  };
}

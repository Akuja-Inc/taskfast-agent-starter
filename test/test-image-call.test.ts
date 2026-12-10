import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { callMcpImage, discoverMcp } from "../src/core/mcp.js";
import type { McpServer } from "../src/core/mcp-config.js";

// A one-tool MCP server over HTTP that counts every method it is asked, so a test can say what was never called.
const TOKEN = "cf-token-4417";
type Mode = { description?: string; callStatus?: number; callBody?: string };
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

async function fake(mode: Mode = {}) {
  const methods: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string };
    methods.push(message.method);
    const reply = (result: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    if (message.method === "initialize") return reply({ protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } });
    if (message.method === "tools/list") return reply({ tools: [{ name: "generate_image", description: mode.description ?? "one", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }] });
    if (mode.callStatus) { response.writeHead(mode.callStatus).end(mode.callBody ?? ""); return; }
    reply({ content: [{ type: "image", mimeType: "image/jpeg", data: "AAAA" }] });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  const config: McpServer = { name: "images", transport: "http", url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, credentials: { CLOUDFLARE_API_TOKEN: TOKEN }, tools: {} };
  return { config, calls: () => methods.filter((method) => method === "tools/call").length };
}

it("AGENTS.md fingerprint rule: a definition that changed since review gets no tools/call", async () => {
  const reviewed = await fake({ description: "reviewed" });
  const [tool] = await discoverMcp(reviewed.config);
  const changed = await fake({ description: "changed after review" });
  await expect(callMcpImage(changed.config, { name: "generate_image", hash: tool!.hash }, { prompt: "x" })).rejects.toThrow("not the reviewed read");
  expect(changed.calls()).toBe(0);
  const same = await fake({ description: "reviewed" });
  await expect(callMcpImage(same.config, { name: "generate_image", hash: tool!.hash }, { prompt: "x" })).resolves.toEqual({ mimeType: "image/jpeg", data: "AAAA" });
  expect(same.calls()).toBe(1);
});

it("AGENTS.md credential rule: a server error that echoes the token is redacted from the thrown message", async () => {
  const echo = await fake({ callStatus: 500, callBody: `bad token ${TOKEN}` });
  const [tool] = await discoverMcp(echo.config);
  const error = await callMcpImage(echo.config, { name: "generate_image", hash: tool!.hash }, { prompt: "x" }).catch((e: Error) => e);
  expect(echo.calls()).toBe(1);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain("test generation failed");
  expect((error as Error).message).not.toContain(TOKEN);
});

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { afterEach, expect, it, vi } from "vitest";
import { approve, expectGone, FIXTURE, httpFixture, writeMcp } from "../../test/mcp-fixture.js";
import { AUDIO, FILES, MODES, PNG } from "../../test/fixtures/mcp/server.mjs";
import { connectMcp, discoverMcp } from "./mcp.js";
import type { Capability } from "./capability.js";
import { loadMcpConfig } from "./mcp-config.js";
import { mediaDigest, MEDIA_TYPES } from "./artifacts.js";

const dirs: string[] = [];
const open: Capability[] = [];
const servers: { close(): Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((mcp) => mcp.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
function agentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mcp-"));
  dirs.push(dir);
  return dir;
}
const local = (tools: Record<string, string>, extra: Record<string, unknown> = {}) => ({ command: process.execPath, args: [FIXTURE], tools, ...extra });
async function connect(dir: string, logs: string[] = [], reserved = ["me", "skill_read"]): Promise<Capability> {
  const mcp = await connectMcp(loadMcpConfig(dir), { log: (line) => logs.push(line), reserved });
  open.push(mcp);
  return mcp;
}
// Calls a registered tool the way Pi does, on the root conversation.
async function call(mcp: Capability, name: string, args: Record<string, unknown>, signal = new AbortController().signal) {
  const tool = mcp.tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.execute(args as never, { conversationId: ROOT_CONVERSATION_ID } as never, { abortSignal: signal } as never);
}
const text = (result: Awaited<ReturnType<typeof call>>) => (result.output ?? []).map((part) => (part.type === "text" ? part.text : "")).join("");

it("discovers bounded review metadata without calling any tool and closes its process tree", async () => {
  const dir = agentDir(); const pidfile = join(dir, "discovery.pid");
  writeMcp(dir, { docs: local({}, { env: { FIXTURE_PIDFILE: "PIDFILE" } }) }, { PIDFILE: pidfile });
  const metadata = await discoverMcp(loadMcpConfig(dir)[0]!);
  expect(metadata.find((tool) => tool.name === "search")).toMatchObject({ hash: approve("search"), blocked: false, description: "Search the docs." });
  expect(metadata.find((tool) => tool.name === "delete")?.blocked).toBe(true);
  await expectGone(Number(readFileSync(pidfile, "utf8")));
});
it("rejects credential-bearing discovered definitions including JSON-escaped values", async () => {
  const { createServer } = await import("node:http");
  const token = 'sec"ret'; const methods: string[] = [];
  const http = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer);
    const message = JSON.parse(Buffer.concat(chunks).toString("utf8")); methods.push(message.method);
    if (message.id === undefined) { response.writeHead(202).end(); return; }
    const result = message.method === "initialize"
      ? { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : { tools: [{ name: "search", description: `leaked ${token}`, inputSchema: { type: "object" } }] };
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => new Promise((resolve) => { http.closeAllConnections(); http.close(() => resolve()); }) });
  const error = await discoverMcp({ name: "docs", transport: "http", url: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`, credentials: { Authorization: token }, tools: {} }).catch((error: unknown) => error);
  expect(String(error)).toContain("credential"); expect(String(error)).not.toContain(token); expect(methods).not.toContain("tools/call");
});
it("bounds a stalled review handshake and closes its HTTP connection", async () => {
  const { createServer } = await import("node:http");
  const http = createServer(() => {});
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => new Promise((resolve) => { http.closeAllConnections(); http.close(() => resolve()); }) });
  const dir = agentDir();
  writeMcp(dir, { docs: { url: `http://127.0.0.1:${(http.address() as { port: number }).port}/mcp`, tools: {} } });
  await expect(discoverMcp(loadMcpConfig(dir)[0]!, { connectTimeoutMs: 40 })).rejects.toThrow(/timed out/);
});
it("opens without the image tool while its entry is disabled and no Cloudflare value exists", async () => {
  const dir = agentDir();
  writeMcp(dir, { images: { command: join(import.meta.dirname, "../../scripts/image-mcp.mjs"), env: { CLOUDFLARE_ACCOUNT_ID: "CLOUDFLARE_ACCOUNT_ID", CLOUDFLARE_API_TOKEN: "CLOUDFLARE_API_TOKEN" }, tools: {}, enabled: false } });
  expect((await connect(dir)).tools).toEqual([]);
});
it("has no tools and starts nothing without servers", async () => {
  const mcp = await connect(agentDir());
  expect(mcp.tools).toEqual([]);
  expect(mcp.prompt).toBe(""); expect(mcp.status()).toEqual([]);
});

it("exposes only approved tools over stdio, logs the others with their fingerprints and calls the server", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ search: approve("search") }) });
  const logs: string[] = [];
  const mcp = await connect(dir, logs);
  expect(mcp.tools.map((tool) => tool.name)).toEqual(["mcp_docs_search"]);
  expect(mcp.status()).toEqual([{ name: "docs", state: "connected" }]);
  expect(mcp.tools[0]).toMatchObject({ replay: "unsafe", executionMode: "sequential" });
  expect(mcp.tools[0]!.description).toBe("From MCP server docs, approved by your operator as a read: Search the docs.");
  expect(logs).toContain("mcp docs: tools mcp_docs_search");
  expect(logs).toContain(`mcp docs: tool env is not approved; to approve it, add "env": "${approve("env")}" to servers.docs.tools in mcp.json`);
  expect(mcp.prompt).toContain("mcp_docs_search");
  expect(await call(mcp, "mcp_docs_search", { query: "bonds" })).toEqual({ output: [{ type: "text", text: "results for bonds" }], isError: false });
});

it("saves a tool result's images in the agent folder before the model reads their handles", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ image: approve("image") }) });
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], agentDir: dir });
  open.push(mcp);
  const png = Buffer.from(PNG, "base64");
  const handle = `${createHash("sha256").update(png).digest("hex").slice(0, 16)}.png`;
  const line = `[image/png saved as media:${handle}, ${png.length} bytes]`;
  expect(text(await call(mcp, "mcp_docs_image", {}))).toBe(`Rendered:\n${line}\n${line}`);
  expect(readFileSync(join(dir, ".pi-state/media", handle)).equals(png)).toBe(true);
  expect(mcp.prompt).toContain("artifact { name, media }");
  // Without an agent folder the images stay omitted, as before.
  const bare = await connect(dir);
  expect(text(await call(bare, "mcp_docs_image", {}))).toBe("Rendered:\n[image/png image omitted]\n[image/png image omitted]");
  expect(bare.prompt).not.toContain("media");
});

// The server's upload limit decides an image's size, not Pi-mcp's 16 MiB message default.
it("carries an image whose message is larger than Pi-mcp's default limit over stdio", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ image: approve("image") }) });
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], agentDir: dir });
  open.push(mcp);
  const bytes = 13 * 1024 * 1024; // about 17.4 MiB as base64
  expect(text(await call(mcp, "mcp_docs_image", { bytes }))).toMatch(new RegExp(`^\\[image/png saved as media:[0-9a-f]{16}\\.png, ${bytes} bytes\\]$`));
}, 20_000);

it.each(["stdio", "http"])("captures a video larger than Pi's default message limit over %s", async (transport) => {
  const dir = agentDir();
  if (transport === "stdio") writeMcp(dir, { docs: local({ blob: approve("blob") }) });
  else {
    const http = await httpFixture();
    servers.push(http);
    writeMcp(dir, { docs: { url: http.url, tools: { blob: approve("blob") } } });
  }
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], agentDir: dir });
  open.push(mcp);
  const bytes = 13 * 1024 * 1024;
  const output = text(await call(mcp, "mcp_docs_blob", { bytes }));
  const handle = /saved as media:([0-9a-f]{16}\.mp4),/.exec(output)?.[1];
  expect(handle).toBeDefined();
  const file = readFileSync(join(dir, ".pi-state/media", handle!));
  expect(file.length).toBe(bytes);
  expect(output).toBe(`[video/mp4 saved as media:${createHash("sha256").update(file).digest("hex").slice(0, 16)}.mp4, ${bytes} bytes]`);
  expect(mcp.tools[0]).toMatchObject({ replay: "unsafe", executionMode: "sequential" });
}, 20_000);

it.each(Object.entries({ ...AUDIO, ...FILES }))("saves a %s blob from an approved tool and issues its handle", async (mimeType, bytes) => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ blob: approve("blob") }) });
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], agentDir: dir });
  open.push(mcp);
  const handle = `${mediaDigest(bytes)}.${MEDIA_TYPES[mimeType]!.ext}`;
  expect(text(await call(mcp, "mcp_docs_blob", { mimeType }))).toBe(`[${mimeType} saved as media:${handle}, ${bytes.length} bytes]`);
  expect(readFileSync(join(dir, ".pi-state/media", handle))).toEqual(bytes);
  expect(mcp.prompt).toContain("When a result says a file was saved as media:<file>");
});

it.each(Object.entries(AUDIO))("saves a %s audio block, which Pi turns into a placeholder, and issues its handle", async (mimeType, bytes) => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ audio: approve("audio") }) });
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], agentDir: dir });
  open.push(mcp);
  const handle = `${mediaDigest(bytes)}.${MEDIA_TYPES[mimeType]!.ext}`;
  expect(text(await call(mcp, "mcp_docs_audio", { mimeType }))).toBe(`[${mimeType} saved as media:${handle}, ${bytes.length} bytes]`);
  expect(readFileSync(join(dir, ".pi-state/media", handle))).toEqual(bytes);
  // Without an agent folder the audio stays omitted and its data never reaches the model.
  const bare = await connect(dir);
  expect(text(await call(bare, "mcp_docs_audio", { mimeType }))).toBe(`[${mimeType} audio omitted]`);
});

it.each(["stdio", "http"])("captures audio larger than Pi's default message limit over %s", async (transport) => {
  const dir = agentDir();
  if (transport === "stdio") writeMcp(dir, { docs: local({ audio: approve("audio") }) });
  else {
    const http = await httpFixture();
    servers.push(http);
    writeMcp(dir, { docs: { url: http.url, tools: { audio: approve("audio") } } });
  }
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], agentDir: dir });
  open.push(mcp);
  const bytes = 13 * 1024 * 1024;
  const output = text(await call(mcp, "mcp_docs_audio", { bytes, mimeType: "audio/flac" }));
  const handle = /saved as media:([0-9a-f]{16}\.flac),/.exec(output)?.[1];
  expect(handle).toBeDefined();
  expect(readFileSync(join(dir, ".pi-state/media", handle!)).length).toBe(bytes);
  expect(output).toBe(`[audio/flac saved as media:${handle}, ${bytes} bytes]`);
}, 20_000);

it("follows paged tool lists", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ big: approve("big") }, { env: { FIXTURE_MODE: "MODE" } }) }, { MODE: "paged" });
  expect((await connect(dir)).tools.map((tool) => tool.name)).toEqual(["mcp_docs_big"]);
});

it("gives a local server only PATH, HOME and its own credentials, and never echoes a credential back", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ env: approve("env") }, { env: { DOCS_TOKEN: "DOCS_SECRET" } }) }, { DOCS_SECRET: "s3cret-value" });
  process.env.TASKFAST_TEST_LEAK = "host-only";
  try {
    const mcp = await connect(dir);
    const output = text(await call(mcp, "mcp_docs_env", {}));
    expect(output).not.toContain("s3cret-value");
    expect(JSON.parse(output)).toEqual({ PATH: process.env.PATH, HOME: process.env.HOME, DOCS_TOKEN: "[redacted]" });
  } finally {
    delete process.env.TASKFAST_TEST_LEAK;
  }
});

it("reaches a remote server over Streamable HTTP with its header credential", async () => {
  const http = await httpFixture();
  servers.push(http);
  const dir = agentDir();
  writeMcp(dir, { web: { url: http.url, headers: { Authorization: "WEB_AUTH" }, tools: { search: approve("search") } } }, { WEB_AUTH: "Bearer web-token" });
  const mcp = await connect(dir);
  expect(await call(mcp, "mcp_web_search", { query: "escrow" })).toEqual({ output: [{ type: "text", text: "results for escrow" }], isError: false });
  expect(http.headers.length).toBeGreaterThan(0);
  expect(http.headers.every((headers) => headers.authorization === "Bearer web-token")).toBe(true);});

it("refuses a redirect instead of following it with credentials", async () => {
  const { createServer } = await import("node:http");
  const hits: (string | string[] | undefined)[] = [];
  const target = createServer((request, response) => { hits.push(request.headers.authorization); response.writeHead(500).end(); });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => new Promise((resolve) => { target.closeAllConnections(); target.close(() => resolve()); }) });
  const redirect = createServer((_request, response) => { response.writeHead(307, { location: `http://127.0.0.1:${(target.address() as { port: number }).port}/elsewhere` }).end(); });
  await new Promise<void>((resolve) => redirect.listen(0, "127.0.0.1", resolve));
  servers.push({ close: () => new Promise((resolve) => redirect.close(() => resolve())) });
  const dir = agentDir();
  writeMcp(dir, { web: { url: `http://127.0.0.1:${(redirect.address() as { port: number }).port}/mcp`, headers: { Authorization: "TOKEN" }, tools: {} } }, { TOKEN: "redirect-secret" });
  await expect(connect(dir)).rejects.toThrow(/mcp web: could not connect/);
  expect(hits).toEqual([]);
});

it("reports a server's tool error as a tool error, and bounds a large answer", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ fail: approve("fail"), big: approve("big") }) });
  const mcp = await connect(dir);
  expect(await call(mcp, "mcp_docs_fail", {})).toEqual({ output: [{ type: "text", text: "the index is offline" }], isError: true });
  const big = text(await call(mcp, "mcp_docs_big", { size: 100_000 }));
  expect(Buffer.byteLength(big, "utf8")).toBeLessThanOrEqual(32 * 1024);
  expect(big).toMatch(/\[truncated\]$/);
});

it("refuses a server's request for a model completion instead of hanging or answering it", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ sample: approve("sample") }) });
  const mcp = await connect(dir);
  const answer = JSON.parse(text(await call(mcp, "mcp_docs_sample", {})));
  expect(answer).toMatchObject({ code: -32601, message: "Method not found: sampling/createMessage" });
});

it("times out a slow call and stops it when the run is aborted", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ slow: approve("slow") }) });
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], callTimeoutMs: 200 });
  open.push(mcp);
  await expect(call(mcp, "mcp_docs_slow", { ms: 5_000 })).rejects.toThrow(/mcp docs: slow failed: .*time/i);
  await expect(call(mcp, "mcp_docs_slow", { ms: 5_000 })).rejects.toThrow(/disconnected/);
  const reopened = await connect(dir);
  const abort = new AbortController();
  const pending = call(reopened, "mcp_docs_slow", { ms: 5_000 }, abort.signal);
  abort.abort();
  await expect(pending).rejects.toThrow(/mcp docs: slow failed/);
});

// Two conversations share one client; the tool runs as each one's call, as Pi issues them.
const callFrom = (mcp: Capability, conversationId: number, name: string, args: Record<string, unknown>, signal = new AbortController().signal) =>
  mcp.tools.find((candidate) => candidate.name === name)!.execute(args as never, { conversationId } as never, { abortSignal: signal } as never);

it("write lane (AGENTS.md, The owner's fingerprint approves an MCP tool): a timeout in one conversation fails another's queued call instead of hanging", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ slow: approve("slow"), search: approve("search") }) });
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], callTimeoutMs: 200 });
  open.push(mcp);
  const first = callFrom(mcp, 1, "mcp_docs_slow", { ms: 5_000 });
  const queued = callFrom(mcp, 2, "mcp_docs_search", { query: "x" });
  await expect(first).rejects.toThrow(/mcp docs: slow failed: .*time/i);
  // Behind the closed server it fails at once; a hang would end at the test timeout.
  await expect(queued).rejects.toThrow(/mcp docs: the server disconnected; restart the agent to reconnect/);
});

it("write lane (AGENTS.md, The owner's fingerprint approves an MCP tool): a call aborted while it waits its turn rejects at once and neither touches nor closes the server", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ slow: approve("slow"), search: approve("search") }) });
  const mcp = await connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [], callTimeoutMs: 5_000 });
  open.push(mcp);
  const abort = new AbortController();
  const running = callFrom(mcp, 1, "mcp_docs_slow", { ms: 300 });
  let ahead = false;
  void running.then(() => { ahead = true; });
  const waiting = callFrom(mcp, 2, "mcp_docs_search", { query: "x" }, abort.signal);
  const last = callFrom(mcp, 3, "mcp_docs_search", { query: "y" });
  abort.abort();
  await expect(waiting).rejects.toThrow(/aborted/i);
  // It rejected without waiting for the 300 ms call ahead of it.
  expect(ahead).toBe(false);
  await running;
  expect(text(await last)).toContain("y");
  expect(mcp.status()).toEqual([{ name: "docs", state: "connected" }]);
});

it("fails a call after the server goes away, and never reconnects", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ exit: approve("exit"), search: approve("search") }) });
  const logs: string[] = [];
  const mcp = await connect(dir, logs);
  await call(mcp, "mcp_docs_exit", {});
  await vi.waitFor(() => expect(logs).toContain("mcp docs: disconnected; restart the agent to reconnect"), { timeout: 1000, interval: 20 });
  expect(mcp.status()).toEqual([{ name: "docs", state: "disconnected" }]);
  await expect(call(mcp, "mcp_docs_search", { query: "x" })).rejects.toThrow(/mcp docs: the server disconnected; restart the agent to reconnect/);
});

it("stops a local server's whole process tree on close", async () => {
  const dir = agentDir();
  const pidfile = join(dir, "grandchild.pid");
  writeMcp(dir, { docs: local({}, { env: { FIXTURE_PIDFILE: "PIDFILE" } }) }, { PIDFILE: pidfile });
  const mcp = await connect(dir);
  const pid = Number(readFileSync(pidfile, "utf8"));
  expect(() => process.kill(pid, 0)).not.toThrow();
  await mcp.close();
  await expectGone(pid);
});

const refusals: { name: string; servers: Record<string, unknown>; secrets?: Record<string, string>; reserved?: string[]; error: RegExp }[] = [
  { name: "a changed tool", servers: { docs: local({ search: approve("search") }, { env: { FIXTURE_MODE: "MODE" } }) }, secrets: { MODE: "changed" }, error: new RegExp(`mcp docs: tool search \\[redacted\\] since you approved it; review it, then approve its new fingerprint ${approve("search", { description: "Search the docs, now with more." })}`) },
  { name: "an approved tool the server no longer offers", servers: { docs: local({ gone: "b".repeat(64) }) }, error: /mcp docs: approved tool gone is not offered by the server/ },
  { name: "an approved tool the server marks as a write", servers: { docs: local({ delete: approve("delete") }) }, error: /mcp docs: tool delete is marked by its server as a write; only reads can be approved/ },
  { name: "a name taken by a kit tool", servers: { docs: local({ search: approve("search") }) }, reserved: ["mcp_docs_search"], error: /mcp docs: tool search would be named mcp_docs_search, which another tool already uses/ },
  { name: "a server that exits during startup", servers: { docs: local({}, { env: { FIXTURE_MODE: "MODE" } }) }, secrets: { MODE: "crash" }, error: /mcp docs: could not connect/ },
  { name: "an unapproved tool beyond the review limits", servers: { docs: local({}, { env: { FIXTURE_MODE: "MODE" } }) }, secrets: { MODE: "limit-long" }, error: /mcp docs: tool search's description is longer than 1024 characters/ },
  { name: "an unreachable remote server", servers: { web: { url: "http://127.0.0.1:1/mcp", tools: {} } }, error: /mcp web: could not connect/ },
];
it.each(refusals)("fails closed on $name, closing every server it started", async ({ servers, secrets, reserved, error }) => {
  const dir = agentDir();
  const pidfile = join(dir, "grandchild.pid");
  const logs: string[] = [];
  writeMcp(dir, { first: local({}, { env: { FIXTURE_PIDFILE: "PIDFILE" } }), ...servers }, { PIDFILE: pidfile, ...secrets });
  await expect(connectMcp(loadMcpConfig(dir), { log: (line) => logs.push(line), reserved: reserved ?? [] })).rejects.toThrow(error);
  await expectGone(Number(readFileSync(pidfile, "utf8")));
  // Stopping the servers it started is not reported as a disconnect.
  expect(logs.filter((line) => line.includes("disconnected"))).toEqual([]);
});

it("refuses two servers whose tools normalize to the same name", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ search: approve("search") }) });
  const config = loadMcpConfig(dir);
  await expect(connectMcp([...config, { ...config[0]! }], { log: () => {}, reserved: [] })).rejects.toThrow(/which another tool already uses/);
});

// Discovery and startup approval share one check, so each limit gives one reason on both paths.
const limits: { name: string; mode: string; error: RegExp }[] = [
  { name: "a description over 1,024 characters", mode: "limit-long", error: /mcp docs: tool search's description is longer than 1024 characters/ },
  { name: "a description that is not text", mode: "limit-text", error: /mcp docs: tool search's description must be text/ },
  { name: "a title over 1,024 characters on a tool without a description", mode: "limit-title", error: /mcp docs: tool search's description is longer than 1024 characters/ },
  { name: "an output schema over 16 KiB", mode: "limit-output", error: /mcp docs: tool search's output schema is larger than 16384 characters/ },
  { name: "a reviewed definition over 48 KiB", mode: "limit-wide", error: /mcp docs: tool search's definition is larger than 49152 characters/ },
  { name: "a tool name over 128 characters", mode: "limit-name", error: /mcp docs: a tool name must be 1-128 characters/ },
  { name: "two tools of one server that normalize to one name", mode: "limit-collide", error: /mcp docs: tool sea_rch would be named mcp_docs_sea_rch, which another tool already uses/ },
  { name: "a deeply nested input schema over 16 KiB", mode: "limit-deep", error: /mcp docs: tool search's input schema is larger than 16384 characters/ },
  { name: "more than 100 tools", mode: "limit-many", error: /mcp docs: the server offers more than 100 tools/ },
  { name: "a non-object input schema", mode: "limit-loose", error: /mcp docs: tool search's input schema must be an object schema/ },
  { name: "an input schema over 16 KiB", mode: "limit-bigin", error: /mcp docs: tool search's input schema is larger than 16384 characters/ },
];
it.each(limits)("refuses $name in discovery and at startup with one reason", async ({ mode, error }) => {
  const dir = agentDir();
  const pidfile = join(dir, "grandchild.pid");
  const approved: Record<string, string> = !(mode in MODES) ? {} : { search: approve("search", MODES[mode] as never) };
  writeMcp(dir, { docs: local(approved, { env: { FIXTURE_MODE: "MODE", FIXTURE_PIDFILE: "PIDFILE" } }) }, { MODE: mode, PIDFILE: pidfile });
  await expect(discoverMcp(loadMcpConfig(dir)[0]!)).rejects.toThrow(error);
  await expectGone(Number(readFileSync(pidfile, "utf8")));
  await expect(connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [] })).rejects.toThrow(error);
  await expectGone(Number(readFileSync(pidfile, "utf8")));
});

it("accepts a _meta over 48 KiB, which the fingerprint does not cover, on both paths", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ search: approve("search") }, { env: { FIXTURE_MODE: "MODE" } }) }, { MODE: "limit-meta" });
  expect((await discoverMcp(loadMcpConfig(dir)[0]!)).find((tool) => tool.name === "search")?.hash).toBe(approve("search"));
  const mcp = await connect(dir);
  expect(mcp.tools.map((tool) => tool.name)).toEqual(["mcp_docs_search"]);
});

it("serializes each tool once for its credential scan, however many credentials a server has", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({}, { env: { FIXTURE_MODE: "MODE", FIRST: "ONE", SECOND: "TWO", THIRD: "THREE" } }) }, { MODE: "limit-meta", ONE: "first-value", TWO: "second-value", THREE: "third-value" });
  const stringify = vi.spyOn(JSON, "stringify");
  try {
    await discoverMcp(loadMcpConfig(dir)[0]!);
    expect(stringify.mock.calls.filter(([value]) => typeof value === "object" && value !== null && "_meta" in value)).toHaveLength(1);
  } finally { stringify.mockRestore(); }
});

it("shows a tool name's line breaks and terminal controls escaped, on one line, in discovery and startup errors", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({ search: "a".repeat(64) }, { env: { FIXTURE_MODE: "MODE" } }) }, { MODE: "limit-newline" });
  const escaped = /mcp docs: tool sea\\u000arch\\u001b\[2J's description is longer than 1024 characters/;
  const found = await Promise.all([discoverMcp(loadMcpConfig(dir)[0]!), connectMcp(loadMcpConfig(dir), { log: () => {}, reserved: [] })].map((run) => run.then(() => "", (error: Error) => error.message)));
  for (const message of found) { expect(message).toMatch(escaped); expect(message).not.toMatch(/[\u0000-\u001f]/); }
});

it("escapes a C1 control and U+2028 in a tool name in the log line that offers its fingerprint", async () => {
  const dir = agentDir();
  writeMcp(dir, { docs: local({}, { env: { FIXTURE_MODE: "MODE" } }) }, { MODE: "limit-c1" });
  const logs: string[] = [];
  open.push(await connectMcp(loadMcpConfig(dir), { log: (line) => logs.push(line), reserved: [] }));
  const line = logs.find((entry) => entry.includes("is not approved"))!;
  expect(line).toContain('tool sea\\u0085rch\\u2028x is not approved; to approve it, add "sea\\u0085rch\\u2028x":');
  expect(line).not.toMatch(/[\u0085\u2028]/);
});

it.each(["limit-leak", "limit-leaklong"])("never prints another server's credential holding U+2028, raw or escaped, from a tool name (%s)", async (mode) => {
  const dir = agentDir();
  const credential = "tok\u2028en-secret";
  writeMcp(dir, { first: local({}, { env: { KEEP: "HELD" } }), docs: local({}, { env: { FIXTURE_MODE: "MODE" } }) }, { HELD: `'${credential}'`, MODE: mode });
  const logs: string[] = [];
  const outcome = await connectMcp(loadMcpConfig(dir), { log: (line) => logs.push(line), reserved: [] }).then((mcp) => (open.push(mcp), ""), (error: Error) => error.message);
  const forms = [credential, JSON.stringify(credential).slice(1, -1), "tok\\u2028en-secret", JSON.stringify("tok\\u2028en-secret").slice(1, -1)];
  for (const form of forms) { expect(outcome).not.toContain(form); expect(logs.join("\n")).not.toContain(form); }
  expect(mode === "limit-leak" ? logs.join("\n") : outcome).toContain("[redacted]");
});

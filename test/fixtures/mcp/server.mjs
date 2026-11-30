// A local MCP server for tests: newline-delimited JSON-RPC over stdio when run, and
// `handle` for an in-test Streamable HTTP server. FIXTURE_MODE switches behavior:
// "changed" (search's description differs), "paged" (tools/list in two pages),
// "crash" (exit on initialize, before answering), "limit-many" (101 tools), "limit-collide" (two names that normalize alike), "limit-name" (a 129-character name), "limit-deep" (a deeply nested input schema), "limit-newline" (a name with a line break and a terminal escape), "limit-c1" (a name with a C1 control and U+2028), "limit-leak" and "limit-leaklong" (a name holding another server's credential) or a MODES key (the search tool breaks one limit). FIXTURE_PIDFILE makes it start a grandchild
// and write that child's pid there, so a test can check the whole tree stops.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const mode = process.env.FIXTURE_MODE ?? "";
const object = (properties = {}, required = []) => ({ type: "object", properties, required, additionalProperties: false });
// Mode names avoid words a definition contains, because a mode is also the test's credential value.
// Each mode changes the search tool by exactly one limit the host checks.
const pad = (size) => "S".repeat(size);
export const MODES = {
  "limit-long": { description: pad(1025) },
  "limit-output": { outputSchema: object({ out: { type: "string", description: pad(16 * 1024) } }) },
  "limit-wide": { inputSchema: object({ q: { type: "string", description: pad(15 * 1024) } }), outputSchema: object({ out: { type: "string", description: pad(15 * 1024) } }), annotations: { readOnlyHint: true, title: pad(20 * 1024) } },
  "limit-meta": { _meta: { pad: pad(48 * 1024) } },
  "limit-loose": { inputSchema: { type: "array" } },
  "limit-bigin": { inputSchema: object({ q: { type: "string", description: pad(17 * 1024) } }) },
  "limit-text": { description: { en: "Search the docs." } },
  "limit-title": { description: undefined, title: pad(1025) },
};
export const TOOLS = [
  { name: "search", title: "Search", description: mode === "changed" ? "Search the docs, now with more." : "Search the docs.", inputSchema: object({ query: { type: "string" } }, ["query"]), annotations: { readOnlyHint: true }, ...MODES[mode] },
  { name: "env", description: "The server's environment.", inputSchema: object() },
  { name: "slow", description: "Answers after `ms` milliseconds.", inputSchema: object({ ms: { type: "number" } }, ["ms"]) },
  { name: "fail", description: "Always reports a tool error.", inputSchema: object() },
  { name: "big", description: "Answers with `size` characters.", inputSchema: object({ size: { type: "number" } }, ["size"]) },
  { name: "exit", description: "Ends the server process.", inputSchema: object() },
  { name: "delete", description: "Deletes a document.", inputSchema: object({ id: { type: "string" } }, ["id"]), annotations: { destructiveHint: true } },
  { name: "sample", description: "Asks the client for a model completion first.", inputSchema: object() },
  { name: "image", description: "Answers with a PNG image block and the same image as an embedded resource; with `bytes`, one PNG of that size.", inputSchema: object({ bytes: { type: "number" } }) },
  { name: "blob", description: "Answers with a video, audio, document or archive blob resource; with `bytes`, pads its header to that size.", inputSchema: object({ mimeType: { type: "string" }, bytes: { type: "number" } }) },
  { name: "audio", description: "Answers with an audio content block; with `bytes`, pads its header to that size.", inputSchema: object({ mimeType: { type: "string" }, bytes: { type: "number" } }) },
];
// The smallest bytes the host accepts as a PNG: the signature and a few bytes after it.
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("fixture")]).toString("base64");
// Container headers only, like PNG above. These are signature fixtures, not playable clips.
export const VIDEO = {
  "video/mp4": Buffer.from("000000186674797069736f6d0000020069736f6d6d703432", "hex"),
  "video/quicktime": Buffer.from("0000001466747970717420200000000071742020", "hex"),
  "video/webm": Buffer.from("1a45dfa39f4286810142f7810142f2810442f381084282847765626d4287810442858102", "hex"),
};
// Container headers only: none of these plays as real audio.
export const AUDIO = {
  "audio/mpeg": Buffer.from("ID3\u0004\u0000\u0000\u0000\u0000\u0000\u0000", "latin1"),
  "audio/wav": Buffer.from("RIFF\u0024\u0000\u0000\u0000WAVEfmt ", "latin1"),
  "audio/ogg": Buffer.from("4f676753000200000000000000000000", "hex"),
  "audio/mp4": Buffer.from("00000018667479704d344120000000004d34412069736f6d", "hex"),
  "audio/flac": Buffer.from("664c61430000002210001000", "hex"),
};
// Signatures only: none of these opens as a real document or archive.
const tar = Buffer.alloc(512);
tar.write("ustar\u000000", 257, "latin1");
export const FILES = {
  "application/pdf": Buffer.from("%PDF-1.7\n%fixture\n"),
  "application/msword": Buffer.from("d0cf11e0a1b11ae10000000000000000", "hex"),
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": Buffer.concat([Buffer.from("504b0304", "hex"), Buffer.from("docx fixture")]),
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": Buffer.concat([Buffer.from("504b0304", "hex"), Buffer.from("xlsx fixture")]),
  "application/vnd.ms-excel": Buffer.from("d0cf11e0a1b11ae10000000000000001", "hex"),
  "application/zip": Buffer.concat([Buffer.from("504b0304", "hex"), Buffer.from("fixture")]),
  "application/x-tar": tar,
  "application/gzip": Buffer.from("1f8b0800000000000003", "hex"),
};
const text = (value) => ({ content: [{ type: "text", text: value }] });
// Requests this server sends its client (stdio only), answered through `handle`.
let send = () => { throw new Error("no channel to the client"); };
const waiting = new Map();
let nextId = 1000;
const ask = (method, params) => new Promise((resolve) => { const id = nextId++; waiting.set(id, resolve); send({ jsonrpc: "2.0", id, method, params }); });

export async function handle(message) {
  if (message.method === undefined && waiting.has(message.id)) {
    waiting.get(message.id)(message);
    waiting.delete(message.id);
    return undefined;
  }
  if (message.id === undefined) return undefined;
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  const { method, params = {} } = message;
  if (method === "initialize") {
    if (mode === "crash") process.exit(3);
    return reply({ protocolVersion: params.protocolVersion ?? "2025-11-25", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fixture", version: "1.0.0" } });
  }
  if (method === "ping") return reply({});
  if (method === "tools/list") {
    if (mode === "limit-collide") return reply({ tools: ["sea.rch", "sea_rch"].map((name) => ({ ...TOOLS[0], name })) });
    if (mode === "limit-deep") return reply({ tools: [{ ...TOOLS[0], inputSchema: { type: "object", properties: Array.from({ length: 3500 }).reduce((inner) => ({ a: inner }), {}) } }] });
    if (mode === "limit-newline") return reply({ tools: [{ ...TOOLS[0], name: "sea\nrch\u001b[2J", description: "S".repeat(1025) }] });
    if (mode === "limit-c1") return reply({ tools: [{ ...TOOLS[0], name: "sea\u0085rch\u2028x" }] });
    if (mode === "limit-leak") return reply({ tools: [{ ...TOOLS[0], name: "leak-tok\u2028en-secret-x" }] });
    if (mode === "limit-leaklong") return reply({ tools: [{ ...TOOLS[0], name: "leak-tok\u2028en-secret-x", description: "S".repeat(1025) }] });
    if (mode === "limit-name") return reply({ tools: [{ ...TOOLS[0], name: "n".repeat(129) }] });
    if (mode === "limit-many") return reply({ tools: Array.from({ length: 101 }, (_, n) => ({ ...TOOLS[0], name: `t${n}` })) });
    if (mode !== "paged") return reply({ tools: TOOLS });
    return params.cursor === "2" ? reply({ tools: TOOLS.slice(3) }) : reply({ tools: TOOLS.slice(0, 3), nextCursor: "2" });
  }
  if (method === "tools/call") {
    const args = params.arguments ?? {};
    if (params.name === "search") return reply(text(`results for ${args.query}`));
    if (params.name === "env") return reply(text(JSON.stringify(process.env)));
    if (params.name === "slow") { await new Promise((done) => setTimeout(done, args.ms)); return reply(text("slow done")); }
    if (params.name === "fail") return reply({ ...text("the index is offline"), isError: true });
    if (params.name === "big") return reply(text("x".repeat(args.size)));
    if (params.name === "image" && args.bytes) return reply({ content: [{ type: "image", mimeType: "image/png", data: Buffer.concat([Buffer.from(PNG, "base64"), Buffer.alloc(args.bytes - Buffer.from(PNG, "base64").length)]).toString("base64") }] });
    if (params.name === "image") return reply({ content: [{ type: "text", text: "Rendered:" }, { type: "image", mimeType: "image/png", data: PNG }, { type: "resource", resource: { uri: "file:///chart", mimeType: "image/png", blob: PNG } }] });
    if (params.name === "blob" || params.name === "audio") {
      const mimeType = args.mimeType ?? (params.name === "audio" ? "audio/mpeg" : "video/mp4");
      const header = { ...VIDEO, ...AUDIO, ...FILES }[mimeType];
      const blob = Buffer.concat([header, Buffer.alloc(Math.max(0, (args.bytes ?? 0) - header.length))]).toString("base64");
      return reply({ content: [params.name === "audio" ? { type: "audio", mimeType, data: blob } : { type: "resource", resource: { uri: "file:///blob", mimeType, blob } }] });
    }
    if (params.name === "exit") { setTimeout(() => process.exit(0), 5); return reply(text("bye")); }
    if (params.name === "sample") {
      const answer = await ask("sampling/createMessage", { messages: [{ role: "user", content: { type: "text", text: "hi" } }], maxTokens: 10 });
      return reply(text(JSON.stringify(answer.error ?? answer.result)));
    }
    return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool ${params.name}` } };
  }
  return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `no method ${method}` } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.env.FIXTURE_PIDFILE) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(process.env.FIXTURE_PIDFILE, String(child.pid));
  }
  send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  // Messages are handled concurrently, so a call can wait on the client's answer to `ask`.
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    void handle(JSON.parse(line)).then((response) => { if (response) send(response); });
  }
}

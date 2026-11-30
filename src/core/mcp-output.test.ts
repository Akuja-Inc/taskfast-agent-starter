import type { CallToolResult } from "@earendil-works/pi-mcp";
import { expect, it } from "vitest";
import { mcpOutput } from "./mcp.js";
import { mediaLine } from "./artifacts.js";
import { AUDIO, FILES } from "../../test/fixtures/mcp/server.mjs";

const textResult = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });
const MAX_BYTES = 32 * 1024;

it("preserves structured content alongside a distinct textual summary", () => {
  const result: CallToolResult = {
    content: [{ type: "text", text: "Found one document." }],
    structuredContent: { documentId: 42 },
  };
  expect(mcpOutput(result, [])).toBe('Found one document.\n{\n  "documentId": 42\n}');
});

it("emits structured-only results once, including arrays and null", () => {
  expect(mcpOutput({ content: [], structuredContent: { count: 1 } }, [])).toBe('{\n  "count": 1\n}');
  expect(mcpOutput({ content: [], structuredContent: [1, 2] }, [])).toBe('[\n  1,\n  2\n]');
  expect(mcpOutput({ content: [], structuredContent: null }, [])).toBe("null");
  expect(mcpOutput({ content: [] }, [])).toBe("");
});

it("redacts synthetic credential values in raw text and structured results", () => {
  const result: CallToolResult = {
    content: [{ type: "text", text: "token test-token-123 then Bearer test-header" }],
    structuredContent: { credential: "test-token-123" },
  };
  expect(mcpOutput(result, ["test-token-123", "Bearer test-header"])).toBe(
    'token [redacted] then [redacted]\n{\n  "credential": "[redacted]"\n}',
  );
});

it("redacts JSON-escaped credentials in structured data and raw JSON text", () => {
  for (const secret of ['sec"ret', 'sec\\ret', "sec\nret"]) {
    const encoded = JSON.stringify(secret).slice(1, -1);
    const output = mcpOutput({ content: [{ type: "text", text: JSON.stringify({ secret }) }], structuredContent: { secret } }, [secret]);
    expect(output).not.toContain(secret);
    expect(output).not.toContain(encoded);
    expect(output).toContain("[redacted]");
  }
});

it("keeps normal text and omits direct and embedded image data", () => {
  expect(mcpOutput({ content: [
    { type: "text", text: "Preview:" },
    { type: "image", mimeType: "image/png", data: "private-image-bytes" },
    { type: "resource", resource: { uri: "file:///preview", mimeType: "image/jpeg", blob: "private-blob" } },
  ] }, [])).toBe("Preview:\n[image/png image omitted]\n[image/jpeg image omitted]");
});

it("hands direct and embedded media to the callback and keeps its line", () => {
  const seen: string[] = [];
  const files = Object.keys(FILES);
  const pptx = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  expect(mcpOutput({ content: [
    { type: "image", mimeType: "image/png", data: "aW1n" },
    { type: "resource", resource: { uri: "file:///preview", mimeType: "image/jpeg", blob: "YmxvYg==" } },
    ...files.map((mimeType) => ({ type: "resource" as const, resource: { uri: "file:///report", mimeType, blob: "cGRm" } })),
    // The CLI cannot upload slides, so they stay a placeholder.
    { type: "resource", resource: { uri: "file:///letter", mimeType: pptx, blob: "ZG9jeA==" } },
  ] }, [], (type, data) => (mediaLine(undefined, type, data) && (seen.push(`${type} ${data}`), `[${type} saved]`)))).toBe(["image/png", "image/jpeg", ...files].map((type) => `[${type} saved]\n`).join("") + `[binary resource file:///letter (${pptx}) omitted]`);
  expect(seen).toEqual(["image/png aW1n", "image/jpeg YmxvYg==", ...files.map((type) => `${type} cGRm`)]);
});

it("captures video blob resources before Pi replaces them with placeholders, without following links", () => {
  const seen: string[] = [];
  const result: CallToolResult = { content: [
    { type: "text", text: "Clips:" },
    ...["video/mp4", "video/webm", "video/quicktime"].map((mimeType) => ({ type: "resource" as const, resource: { uri: "file:///clip", mimeType, blob: "Y2xpcA==" } })),
    { type: "resource_link", uri: "https://example.com/clip.mp4", name: "clip.mp4", mimeType: "video/mp4" },
    { type: "resource", resource: { uri: "file:///audio", mimeType: "audio/aac", blob: "YXVkaW8=" } },
  ] };
  const output = mcpOutput(result, [], (type, data) => (mediaLine(undefined, type, data) && (seen.push(`${type} ${data}`), `[${type} saved]`)));
  expect(seen).toEqual(["video/mp4 Y2xpcA==", "video/webm Y2xpcA==", "video/quicktime Y2xpcA=="]);
  expect(output).toContain("Clips:\n[video/mp4 saved]\n[video/webm saved]\n[video/quicktime saved]");
  expect(output).toContain("audio/aac) omitted]");
  expect(mcpOutput(result, [])).not.toContain("Y2xpcA==");
});

it("captures audio blocks and audio blob resources of every supported type, and keeps an unsupported audio block a placeholder", () => {
  const seen: string[] = [];
  const types = Object.keys(AUDIO);
  const output = mcpOutput({ content: [
    ...types.map((mimeType) => ({ type: "audio" as const, mimeType, data: "YXVkaW8=" })),
    ...types.map((mimeType) => ({ type: "resource" as const, resource: { uri: "file:///voice", mimeType, blob: "YXVkaW8=" } })),
    { type: "audio", mimeType: "audio/aac", data: "YXVkaW8=" },
  ] }, [], (type, data) => (mediaLine(undefined, type, data) && (seen.push(`${type} ${data}`), `[${type} saved]`)));
  expect(seen).toEqual([...types, ...types].map((type) => `${type} YXVkaW8=`));
  expect(output.split("\n").slice(0, types.length * 2)).toEqual([...types, ...types].map((type) => `[${type} saved]`));
  expect(output).toContain("audio/aac");
  expect(output).not.toContain("YXVkaW8=");
  // Without a callback every audio block stays a placeholder and its data never reaches the model.
  expect(mcpOutput({ content: [{ type: "audio", mimeType: "audio/mpeg", data: "YXVkaW8=" }] }, [])).toBe("[audio/mpeg audio omitted]");
});

it("leaves an exact 32 KiB result intact and includes the marker within the cap", () => {
  const exact = "a".repeat(MAX_BYTES);
  expect(mcpOutput(textResult(exact), [])).toBe(exact);
  const output = mcpOutput(textResult(`${exact}b`), []);
  expect(output).toBe(`${"a".repeat(32756)}\n[truncated]`);
  expect(Buffer.byteLength(output, "utf8")).toBe(MAX_BYTES);
});

it.each(["é", "界", "😀"])("truncates %s at a complete UTF-8 codepoint", (character) => {
  const output = mcpOutput(textResult(character.repeat(MAX_BYTES)), []);
  expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(MAX_BYTES);
  expect(output).toMatch(/\[truncated\]$/);
  expect(output).not.toContain("\ufffd");
  expect(Buffer.from(output, "utf8").toString("utf8")).toBe(output);
  const prefix = output.slice(0, -"\n[truncated]".length);
  expect(prefix.length).toBeGreaterThan(0);
  expect([...prefix].every((point) => point === character)).toBe(true);
});

it.each(["\ud800", "\udc00"])("counts lone surrogate %j by its UTF-8 encoded size", (surrogate) => {
  const output = mcpOutput(textResult(`${surrogate}界`.repeat(MAX_BYTES)), []);
  expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(MAX_BYTES);
  expect(output).toMatch(/\[truncated\]$/);
});

it("does not split an astral surrogate pair at the last available byte", () => {
  const prefix = "a".repeat(32755);
  expect(mcpOutput(textResult(`${prefix}😀${"z".repeat(20)}`), [])).toBe(`${prefix}\n[truncated]`);
});

it("redacts a synthetic secret crossing the cap before truncating", () => {
  const secret = "synthetic-credential-that-crosses-the-boundary";
  const prefix = "a".repeat(32745);
  expect(mcpOutput(textResult(`${prefix}${secret}`), [secret])).toBe(`${prefix}[redacted]`);
  const output = mcpOutput(textResult(`${prefix}${secret}${"z".repeat(100)}`), [secret]);
  expect(output).toBe(`${prefix}[redacted]z\n[truncated]`);
  expect(Buffer.byteLength(output, "utf8")).toBe(MAX_BYTES);
});

it("caps the expanded redaction text, not just the original text", () => {
  const output = mcpOutput(textResult("s".repeat(4000)), ["s"]);
  expect(output).not.toContain("s");
  expect(output).toMatch(/\[truncated\]$/);
  expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(MAX_BYTES);
});

it("formats error results as text without changing their error flag", () => {
  const result: CallToolResult = { ...textResult("Failed: test-token-123"), isError: true };
  expect(mcpOutput(result, ["test-token-123"])).toBe("Failed: [redacted]");
  expect(result.isError).toBe(true);
  expect(result.content).toEqual([{ type: "text", text: "Failed: test-token-123" }]);
});

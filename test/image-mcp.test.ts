import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { mediaLine } from "../src/core/artifacts.js";
import { discoverMcp, mcpOutput } from "../src/core/mcp.js";
import { mcpToolName } from "../src/core/mcp-config.js";
import { TOOLS } from "../src/core/tools.js";
import { handle } from "../scripts/image-mcp.mjs";

const SCRIPT = join(import.meta.dirname, "../scripts/image-mcp.mjs");
const IMAGE_TOOL_HASH = "a9708eb55e218815140b683145ced0169bd0925f33429738d634d66f86ec9877";
const TOKEN = "cf-token-9f3a7c1b";
const ACCOUNT = "acct-5d2e8a40";
const env = { CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: ACCOUNT };
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("jpeg fixture")]).toString("base64");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const call = (args: unknown, vars: Record<string, string> = env, fetch: unknown = vi.fn()) =>
  handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "generate_image", arguments: args } }, vars, fetch as typeof globalThis.fetch);
const reply = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body)));

it("lists one read tool the host can approve", async () => {
  const [tool, ...rest] = await discoverMcp({ name: "images", transport: "stdio", command: SCRIPT, args: [], cwd: import.meta.dirname, credentials: env, tools: {} });
  expect(rest).toEqual([]);
  expect(tool).toMatchObject({ name: "generate_image", blocked: false, hash: IMAGE_TOOL_HASH });
  expect(mcpToolName("images", "generate_image")).toBe("mcp_images_generate_image");
});

it("starts and lists its tool when launched through a symlinked directory", async () => {
  const dir = mkdtempSync(join(tmpdir(), "image-mcp-link-"));
  dirs.push(dir);
  symlinkSync(join(import.meta.dirname, "../scripts"), join(dir, "current"));
  const [tool] = await discoverMcp({ name: "images", transport: "stdio", command: join(dir, "current/image-mcp.mjs"), args: [], cwd: dir, credentials: env, tools: {} });
  expect(tool).toMatchObject({ name: "generate_image", hash: IMAGE_TOOL_HASH });
});

it.each([["the token", { CLOUDFLARE_ACCOUNT_ID: ACCOUNT }], ["the account id", { CLOUDFLARE_API_TOKEN: TOKEN }], ["both", {}]])("lists no tool when %s is missing", async (_why, credentials) => {
  expect(await discoverMcp({ name: "images", transport: "stdio", command: SCRIPT, args: [], cwd: import.meta.dirname, credentials, tools: {} })).toEqual([]);
});

it("says calls count toward Cloudflare usage and may incur charges", async () => {
  const [tool] = await discoverMcp({ name: "images", transport: "stdio", command: SCRIPT, args: [], cwd: import.meta.dirname, credentials: env, tools: {} });
  expect(tool!.description).toContain("Cloudflare usage");
  expect(tool!.description).toContain("charges");
});

it("passes the image through and saves it as media", async () => {
  const dir = mkdtempSync(join(tmpdir(), "image-mcp-"));
  dirs.push(dir);
  const fetch = reply({ success: true, result: { image: JPEG } });
  const result = (await call({ prompt: "a red fox", steps: 4 }, env, fetch))!.result as never;
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/ai/run/@cf/black-forest-labs/flux-1-schnell`);
  expect(init.headers).toMatchObject({ Authorization: `Bearer ${TOKEN}` });
  expect(JSON.parse(init.body as string)).toEqual({ prompt: "a red fox", steps: 4 });
  const line = mcpOutput(result, [TOKEN, ACCOUNT], (type, data) => mediaLine(dir, type, data));
  const handleName = /media:([0-9a-f]{16}\.jpg)/.exec(line)?.[1];
  expect(handleName).toBeDefined();
  expect(existsSync(join(dir, ".pi-state/media", handleName!))).toBe(true);
});

it("reports errors without the token or the account id", async () => {
  const echoed = reply({ success: false, errors: [{ message: `bad ${TOKEN} for ${ACCOUNT}` }] });
  const thrown = vi.fn(async () => { throw new Error(`connect failed ${TOKEN} ${ACCOUNT}`); });
  for (const fetch of [echoed, thrown]) {
    const raw = JSON.stringify(await call({ prompt: "a red fox" }, env, fetch));
    expect(raw).toContain('"isError":true');
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain(ACCOUNT);
  }
});

it("counts a prompt in characters, not UTF-16 units", async () => {
  const fetch = reply({ success: true, result: { image: JPEG } });
  expect(JSON.stringify(await call({ prompt: "😀".repeat(2048) }, env, fetch))).not.toContain('"isError":true');
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([["an empty prompt", { prompt: "" }], ["a 2049-character prompt", { prompt: "x".repeat(2049) }], ["2049 astral characters", { prompt: "😀".repeat(2049) }], ["9 steps", { prompt: "a fox", steps: 9 }]])("refuses %s before any request", async (_why, args) => {
  const fetch = vi.fn();
  expect(JSON.stringify(await call(args, env, fetch))).toContain('"isError":true');
  expect(fetch).not.toHaveBeenCalled();
});

it("answers a tool error, not a crash, when credentials are missing", async () => {
  const fetch = vi.fn();
  expect(JSON.stringify(await call({ prompt: "a fox" }, {}, fetch))).toContain('"isError":true');
  expect(fetch).not.toHaveBeenCalled();
});

it("tells the model in bid_create and task_claim which files it can make itself", () => {
  const sentence = "you can write text files yourself, but a binary file such as an image needs a media: handle a tool gave you";
  expect(TOOLS.bid_create!.description).toContain(`Bid only on work your tools can finish; ${sentence}`);
  expect(TOOLS.task_claim!.description).toContain(`Claim only work your tools can finish; ${sentence}`);
});

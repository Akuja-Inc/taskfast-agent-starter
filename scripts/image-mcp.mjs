#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const MODEL = "@cf/black-forest-labs/flux-1-schnell";
const TOOL = {
  name: "generate_image",
  description: "Generate one image from a text prompt and return it as a JPEG. Each call counts toward the operator's Cloudflare usage and may incur charges beyond the free daily allowance.",
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 2048, description: "What the image shows" },
      steps: { type: "integer", minimum: 1, maximum: 8, description: "Diffusion steps, 1 to 8 (default 4)" },
    },
    required: ["prompt"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: true },
};
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });

async function generate(args, env, fetch) {
  const { prompt, steps = 4 } = args ?? {};
  if (typeof prompt !== "string" || [...prompt].length < 1 || [...prompt].length > 2048) return fail("prompt must be 1 to 2048 characters");
  if (!Number.isInteger(steps) || steps < 1 || steps > 8) return fail("steps must be an integer from 1 to 8");
  const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = env;
  if (!account || !token) return fail("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required");
  try {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${MODEL}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, steps }),
    });
    const body = await response.json();
    if (!response.ok || body.success !== true || typeof body.result?.image !== "string") return fail(`Cloudflare refused the request (HTTP ${response.status})`);
    return { content: [{ type: "image", mimeType: "image/jpeg", data: body.result.image }] };
  } catch {
    return fail("the request to Cloudflare failed");
  }
}

export async function handle(message, env, fetch) {
  if (message.id === undefined) return undefined;
  const reply = (result) => ({ jsonrpc: "2.0", id: message.id, result });
  const { method, params = {} } = message;
  if (method === "initialize") return reply({ protocolVersion: params.protocolVersion ?? "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "image-mcp", version: "1.0.0" } });
  if (method === "ping") return reply({});
  if (method === "tools/list") return reply({ tools: env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN ? [TOOL] : [] });
  if (method === "tools/call") {
    if (params.name !== TOOL.name) return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool ${params.name}` } };
    return reply(await generate(params.arguments, env, fetch));
  }
  return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `no method ${method}` } };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    void handle(JSON.parse(line), process.env, fetch).then((response) => { if (response) process.stdout.write(`${JSON.stringify(response)}\n`); });
  }
}

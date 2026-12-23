// Runs inside the CLI Container. GET /health answers once the server listens;
// POST /run executes one `taskfast` process and returns its stdout unchanged.
// Reachable only through the agent's Durable Object binding. Each call gets a fresh
// folder that is deleted afterwards, so no state or secret outlives the call.
import { execFile } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// Five text artifacts of 256 KiB each, base64-encoded, fit with room to spare.
const MAX_BODY = 2 * 1024 * 1024;
const TIMEOUT_MS = 120_000;
const HAND_IN_TIMEOUT_MS = 600_000;
const LONG = new Set(["task submit", "task remedy", "task cancel", "escrow refund"]);
const CHAIN_WAIT = new Set(["task cancel", "escrow refund"]);
const commandOf = (args) => {
  const at = args[0] === "--env" ? 2 : 0;
  return `${args[at]} ${args[at + 1]}`;
};
export const timeoutFor = (args) => (LONG.has(commandOf(args)) ? HAND_IN_TIMEOUT_MS : TIMEOUT_MS);
const text = (value, max) => typeof value === "string" && value.length <= max;

export function valid(body) {
  return body && Array.isArray(body.args) && body.args.length <= 64 && body.args.every((arg) => text(arg, 8192) && !arg.includes("\0"))
    && text(body.config, 64 * 1024)
    && (body.keystore === undefined) === (body.password === undefined)
    && (body.keystore === undefined || (text(body.keystore, 64 * 1024) && text(body.password, 4096)))
    && (body.files === undefined || (Array.isArray(body.files) && body.files.length <= 5 && body.files.every(artifact)));
}
// Only the kit's own layout: .pi-state/artifacts/<task>/<digest>/<name>, no traversal.
function artifact(file) {
  return file && text(file.path, 512) && text(file.base64, MAX_BODY)
    && /^\.pi-state\/artifacts\/[\w-]+\/[0-9a-f]+\/[\w.-]+$/.test(file.path) && !file.path.split("/").includes("..");
}

export function run({ args, config, keystore, password, files = [] }, bin = "/usr/local/bin/taskfast", timeoutMs = timeoutFor(args)) {
  const home = mkdtempSync(join(tmpdir(), "taskfast-"));
  const dir = join(home, ".taskfast");
  mkdirSync(dir, { mode: 0o700 });
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, config, { mode: 0o600 });
  for (const file of files) {
    mkdirSync(join(home, dirname(file.path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, file.path), Buffer.from(file.base64, "base64"), { mode: 0o600 });
  }
  const beforeOperands = (list, option) => {
    const delimiter = list.indexOf("--");
    const at = delimiter < 0 ? list.length : delimiter;
    return [...list.slice(0, at), option, ...list.slice(at)];
  };
  let argv = CHAIN_WAIT.has(commandOf(args)) ? beforeOperands(args, `--receipt-timeout=${Math.floor(timeoutFor(args) / 2000)}s`) : args;
  if (keystore !== undefined) {
    // The kit's layout: keystore_path is .taskfast/wallet.json, relative to the folder.
    writeFileSync(join(dir, "wallet.json"), keystore, { mode: 0o600 });
    const passwordFile = join(dir, "wallet-password");
    writeFileSync(passwordFile, password, { mode: 0o400 });
    // As src/core/cli.ts does it: one option before the positional delimiter.
    argv = beforeOperands(argv, `--wallet-password-file=${passwordFile}`);
  }
  return new Promise((resolve) => {
    // The same child environment as src/core/cli.ts: PATH, HOME and TASKFAST_CONFIG only.
    const child = execFile(bin, argv, { cwd: home, env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: home, TASKFAST_CONFIG: configPath }, timeout: timeoutMs, maxBuffer: 8 << 20 }, (error, stdout, stderr) => {
      const code = error ? error.code : 0;
      const exitCode = typeof code === "number" && !child.killed && !error?.killed && !error?.signal ? code : undefined;
      rmSync(home, { recursive: true, force: true });
      resolve({ stdout, stderr: stderr.slice(0, 2000), ...(error ? { failure: error.message.slice(0, 500) } : {}), ...(exitCode === undefined ? {} : { exitCode }) });
    });
  });
}

const server = createServer(async (req, res) => {
  const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (req.method === "GET" && req.url === "/health") return send(200, { ok: true });
  if (req.method !== "POST" || req.url !== "/run") return send(404, { error: "not found" });
  let size = 0;
  const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) return send(413, { error: "too large" }); chunks.push(chunk); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(400, { error: "not JSON" }); }
  if (!valid(body)) return send(400, { error: "args must be strings, config a string, and keystore and password both or neither" });
  send(200, await run(body));
});
// 8080 is the Container class's defaultPort; PORT is only for running the image on a host network.
// Only the real server listens, so a test import of valid() does not bind a port.
if (process.argv[1]?.endsWith("server.mjs")) server.listen(Number(process.env.PORT ?? 8080));

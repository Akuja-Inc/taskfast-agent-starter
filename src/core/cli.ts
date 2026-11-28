import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Json, Runtime } from "./types.js";
import { agentDirectory } from "./folder.js";
import { writeArtifactFiles, type ResolvedFile } from "./artifacts.js";
import { SIGNING_COMMANDS } from "./tools.js";

// How a command ended, from the agent's side:
// - ok: the CLI reported success.
// - failed: the CLI or server refused it before acting (bad input, auth, rate limit,
//   validation, wallet). Nothing changed on the server.
// - uncertain: the request may have reached the server (network or server error,
//   timeout, crash, unreadable output). Never repeated blindly.
export type Outcome = "ok" | "failed" | "uncertain";
export interface CliResult {
  outcome: Outcome;
  data?: Json;
  error?: string;
}

// CLI error codes that mean the request was refused before it did anything.
const REFUSED = new Set(["usage", "auth", "missing_api_key", "rate_limited", "validation", "keystore", "signing", "config", "unimplemented", "custom_api_base"]);

export const taskfastBin = (): string => process.env.TASKFAST_BIN ?? "taskfast";

// The whole environment of a taskfast child: only its own config.
// No model credential, wallet password or custom endpoint leaks from the host.
export const cliEnv = (rt: Runtime): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: process.env.HOME, TASKFAST_CONFIG: rt.configPath });

export function parseWalletPasswordFile(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) throw new Error("wallet password file must be an absolute path without NUL");
  return value;
}

// How the kit runs one taskfast command: the argv after `taskfast`, and the files a
// delivery needs, already resolved to bytes. Two adapters implement it: `runCli` here
// and `containerCommand` in cloudflare/src/container.ts.
export type Command = (runtime: Runtime, args: string[], files?: ResolvedFile[]) => Promise<CliResult>;

// The command words at the head of an argv, such as "task submit" or "cast call": it
// stops at the first flag, the `--` delimiter or a positional that is not a lowercase word
// (a UUID, an address, `decimals()(uint8)`).
export const commandPath = (args: string[]): string => {
  const words: string[] = [];
  for (const arg of args) { if (!/^[a-z][a-z-]*$/.test(arg)) break; words.push(arg); }
  return words.join(" ");
};

// Whether the command decrypts the wallet, as its tool declares in tools.ts. A flag such
// as --dry-run changes nothing: `bond post --dry-run` still needs the keystore.
export const signs = (args: string[]): boolean => SIGNING_COMMANDS.has(commandPath(args));

// Runs one command with the agent's env before the subcommand, its own TaskFast
// config, and a clean environment. Only signing commands receive the host's file
// path, as one option before the positional delimiter; no password is inherited.
export function runCli(rt: Runtime, args: string[], files: ResolvedFile[] = [], timeoutMs = 120_000): Promise<CliResult> {
  let commandArgs = args;
  if (rt.walletPasswordFile !== undefined) {
    let file: string;
    try { file = parseWalletPasswordFile(rt.walletPasswordFile); }
    catch { return Promise.resolve({ outcome: "failed", error: "config: wallet password file must be an absolute path without NUL" }); }
    if (signs(args)) {
      const delimiter = args.indexOf("--");
      const at = delimiter < 0 ? args.length : delimiter;
      commandArgs = [...args.slice(0, at), `--wallet-password-file=${file}`, ...args.slice(at)];
    }
  }
  try { writeArtifactFiles(agentDirectory(rt), files); }
  catch (error) { return Promise.resolve({ outcome: "failed", error: `could not write the artifact files: ${error instanceof Error ? error.message : String(error)}` }); }
  return new Promise((resolve) => {
    execFile(taskfastBin(), ["--env", rt.env, ...commandArgs], { env: cliEnv(rt), cwd: agentDirectory(rt), timeout: timeoutMs, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      resolve(cliOutcome(stdout, err ? err.message : undefined, stderr));
    });
  });
}

// One finished command's stdout as an outcome. `failure` is set when the process
// did not exit 0 (or never ran); only a known refusal code becomes `failed`.
export function cliOutcome(stdout: string, failure: string | undefined, stderr = ""): CliResult {
  let envelope: { ok?: unknown; data?: Json; error?: { code?: unknown; message?: unknown } } | null = null;
  try {
    envelope = JSON.parse(stdout);
  } catch {}
  if (failure === undefined && envelope?.ok === true) return { outcome: "ok", data: envelope.data ?? null };
  const code = typeof envelope?.error?.code === "string" ? envelope.error.code : null;
  const message = (typeof envelope?.error?.message === "string" ? envelope.error.message : (failure ?? stderr).slice(0, 500) || "taskfast gave no readable result").replace(/claim_token=[^&\s"']+/g, "claim_token=***");
  const outcome: Outcome = code && REFUSED.has(code) ? "failed" : "uncertain";
  return { outcome, error: code ? `${code}: ${message}` : message };
}

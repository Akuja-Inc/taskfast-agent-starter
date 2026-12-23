import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Json, Runtime } from "./types.js";
import { agentDirectory } from "./folder.js";
import { writeArtifactFiles, type ResolvedFile } from "./artifacts.js";
import { HAND_IN, KIT_COMMANDS, SIGNING_COMMANDS, TOOLS } from "./tools.js";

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
  errorCode?: string;
  retryAfterSeconds?: number;
  dryRun?: true;
  sampleIds?: string[];
  signedTxHash?: string;
  sentTx?: string;
  sentStep?: "request" | "execute";
  noSend?: true;
  reverted?: { tx: string; step: "request" | "execute" };
  notSent?: true;
  uploadIncomplete?: true;
}

// CLI error codes that mean the request was refused before it did anything.
const REFUSED = new Set(["usage", "auth", "missing_api_key", "rate_limited", "validation", "keystore", "signing", "config", "unimplemented", "custom_api_base"]);

const PLACED = new Set([...REFUSED, "server", "network", "decode", "cancelled_refund_not_requested"]);
const MINED_REVERT = /(?:^server: |NOT requested: server: )(refund|execute-refund) tx (0x[0-9a-fA-F]{64}) reverted on-chain/;

export const resolveTaskfastBin = (named: string | undefined, base: string): string => {
  if (!named) return "taskfast";
  if (!named.includes("/") || isAbsolute(named)) return named;
  return `${base.replace(/\/+$/, "")}/${named.replace(/^(\.\/)+/, "")}`;
};
export const taskfastBin = (): string => resolveTaskfastBin(process.env.TASKFAST_BIN, process.cwd());

export const MIN_CLI = [2, 1, 0] as const;

export interface TaskfastVersion { text: string; semver?: [number, number, number] }
export function parseTaskfastVersion(stdout: string, o: { strict?: boolean } = {}): TaskfastVersion | undefined {
  const found = /^taskfast (\S{1,128})(?=\s|$)/.exec(stdout);
  if (!found) return undefined;
  if (o.strict && stdout.slice(found[0].length).trim() !== "") return undefined;
  const text = found[1]!;
  const numbers = /^(\d+)\.(\d+)\.(\d+)/.exec(text);
  return { text, ...(numbers ? { semver: [Number(numbers[1]), Number(numbers[2]), Number(numbers[3])] as [number, number, number] } : {}) };
}
export const atLeast = (found: readonly number[], need: readonly number[]): boolean => {
  for (let i = 0; i < need.length; i++) if (found[i] !== need[i]) return found[i]! > need[i]!;
  return true;
};

// The whole environment of a taskfast child: only its own config.
// No model credential, wallet password or custom endpoint leaks from the host.
export const cliEnv = (rt: Runtime): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: process.env.HOME, TASKFAST_CONFIG: rt.configPath });

export function parseWalletPasswordFile(value: unknown): string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) throw new Error("wallet password file must be an absolute path without NUL");
  return value;
}

export type Command = ((runtime: Runtime, args: string[], files?: ResolvedFile[]) => Promise<CliResult>) & { bytesOnly?: true };

const leadingWords = (args: string[]): string[] => {
  const words: string[] = [];
  for (const arg of args) { if (!/^[a-z][a-z-]*$/.test(arg)) break; words.push(arg); }
  return words;
};

export const exactCommand = (args: string[]): string | undefined => {
  const head = leadingWords(args).join(" ");
  return KIT_COMMANDS.has(head) ? head : undefined;
};

export const commandPath = (args: string[]): string => {
  const words = leadingWords(args);
  for (let length = words.length; length > 0; length--) {
    const known = words.slice(0, length).join(" ");
    if (KIT_COMMANDS.has(known)) return known;
  }
  return words.join(" ");
};

export const signs = (args: string[]): boolean => SIGNING_COMMANDS.has(commandPath(args));

// Runs one command with the agent's env before the subcommand, its own TaskFast
// config, and a clean environment. Only signing commands receive the host's file
// path, as one option before the positional delimiter; no password is inherited.
export const HAND_IN_TIMEOUT_MS = 600_000;
const CHAIN_WAIT = new Set(["task cancel", "escrow refund"]);
export const commandTimeout = (args: string[]): number => HAND_IN.has(commandPath(args)) || CHAIN_WAIT.has(commandPath(args)) || (commandPath(args) === "bid create" && args.some((arg) => arg.startsWith("--sample="))) ? HAND_IN_TIMEOUT_MS : 120_000;

export const uploadNotSent = (args: string[], result: CliResult): boolean =>
  result.outcome === "uncertain" && result.uploadIncomplete === true && (commandPath(args) === "task submit" || commandPath(args) === "task remedy") ||
  result.outcome === "uncertain" && commandPath(args) === "bid create" && args.some((arg) => arg.startsWith("--sample=")) && /^[a-z_]+: /.test(result.error ?? "") && !(result.error ?? "").includes("the bid may already exist");

export function runCli(rt: Runtime, args: string[], files: ResolvedFile[] = [], timeoutMs = commandTimeout(args)): Promise<CliResult> {
  const beforeOperands = (list: string[], option: string): string[] => {
    const delimiter = list.indexOf("--");
    const at = delimiter < 0 ? list.length : delimiter;
    return [...list.slice(0, at), option, ...list.slice(at)];
  };
  let commandArgs = CHAIN_WAIT.has(commandPath(args)) ? beforeOperands(args, `--receipt-timeout=${Math.floor(timeoutMs / 2000)}s`) : args;
  if (rt.walletPasswordFile !== undefined) {
    let file: string;
    try { file = parseWalletPasswordFile(rt.walletPasswordFile); }
    catch { return Promise.resolve({ outcome: "failed", error: "config: wallet password file must be an absolute path without NUL" }); }
    if (signs(args)) commandArgs = beforeOperands(commandArgs, `--wallet-password-file=${file}`);
  }
  try { writeArtifactFiles(agentDirectory(rt), files); }
  catch (error) { return Promise.resolve({ outcome: "failed", error: `could not write the artifact files: ${error instanceof Error ? error.message : String(error)}` }); }
  return new Promise((resolve) => {
    const child = execFile(taskfastBin(), ["--env", rt.env, ...commandArgs], { env: cliEnv(rt), cwd: agentDirectory(rt), timeout: timeoutMs, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      const exitCode = typeof code === "number" && !child.killed && !err?.killed && !err?.signal ? code : undefined;
      const result = cliOutcome(stdout, err?.message, stderr, commandPath(commandArgs), exitCode);
      resolve(uploadNotSent(commandArgs, result) ? { ...result, notSent: true } : result);
    });
  });
}

export const stageArtifacts = (rt: Runtime, files: ResolvedFile[]): void => writeArtifactFiles(agentDirectory(rt), files);

// One finished command's stdout as an outcome. `failure` is set when the process
// did not exit 0 (or never ran); only a known refusal code becomes `failed`.
export function cliOutcome(stdout: string, failure: string | undefined, stderr = "", command?: string, exitCode?: number): CliResult {
  const payout = command === TOOLS.escrow_payout_approval!.command;
  let envelope: { ok?: unknown; dry_run?: unknown; data?: Json; error?: { code?: unknown; message?: unknown; retry_after_seconds?: unknown; sample_ids?: unknown; partial?: { operation?: unknown; signed_tx_hash?: unknown } | null } } | null = null;
  try {
    envelope = JSON.parse(stdout);
  } catch {}
  if (payout) {
    const success = exitCode === 0 && failure === undefined && envelope?.ok === true && envelope.error === undefined;
    const refusal = Number.isSafeInteger(exitCode) && exitCode !== 0 && envelope?.ok === false && envelope.dry_run === false &&
      envelope.data == null && envelope.error?.partial == null &&
      typeof envelope.error?.code === "string" && typeof envelope.error.message === "string";
    if (!(success && envelope?.dry_run === false) && !refusal) {
      return success && envelope?.dry_run === true ? { outcome: "uncertain", dryRun: true } : { outcome: "uncertain" };
    }
  }
  if (failure === undefined && envelope?.ok === true) return { outcome: "ok", data: envelope.data ?? null };
  const code = typeof envelope?.error?.code === "string" ? envelope.error.code : null;
  const message = (typeof envelope?.error?.message === "string" ? envelope.error.message : (failure ?? stderr).slice(0, 500) || "taskfast gave no readable result").replace(/claim_token=[^&\s"']+/g, "claim_token=***");
  const feeSent = envelope?.error?.partial?.operation === "fee_transfer";
  const outcome: Outcome = code && REFUSED.has(code) && !feeSent ? "failed" : "uncertain";
  const ids = envelope?.error?.sample_ids;
  const hash = envelope?.error?.partial?.signed_tx_hash;
  const sentTx = typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : undefined;
  const signedTxHash = code === "handed_in_clock_not_started" || code === "cancelled_refund_not_requested" ? sentTx : undefined;
  const revert = code !== null && PLACED.has(code) && hash === undefined ? MINED_REVERT.exec(message) : null;
  const reverted = revert ? { tx: revert[2]!, step: revert[1] === "refund" ? "request" as const : "execute" as const } : undefined;
  const noSend = code !== null && PLACED.has(code) && hash === undefined && !/reverted on-chain|UNCONFIRMED/.test(message);
  const operation = envelope?.error?.partial?.operation;
  const sentStep = !sentTx ? undefined : operation === "refund" ? "request" as const : operation === "execute_refund" ? "execute" as const : undefined;
  const uploadIncomplete = code === "upload_not_completed" && envelope?.error?.partial?.signed_tx_hash === undefined;
  const text = code ? `${code}: ${message}` : message;
  const delay = envelope?.error?.retry_after_seconds;
  const payoutError = payout && code ? { errorCode: code, ...(code === "rate_limited" && typeof delay === "number" && Number.isSafeInteger(delay) && delay >= 0 ? { retryAfterSeconds: delay } : {}) } : {};
  return { outcome, error: signedTxHash ? `${text} (signed_tx_hash: ${signedTxHash})` : text, ...payoutError, ...(signedTxHash ? { signedTxHash } : {}), ...(sentTx ? { sentTx } : {}), ...(sentStep ? { sentStep } : {}), ...(reverted ? { reverted } : {}), ...(noSend ? { noSend: true as const } : {}), ...(uploadIncomplete ? { uploadIncomplete: true as const } : {}), ...(Array.isArray(ids) ? { sampleIds: ids.filter((id): id is string => typeof id === "string") } : {}) };
}

import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import type { Env, Json, Runtime } from "./types.js";
import { agentDirectory } from "./folder.js";
import { writeArtifactFiles, type ResolvedFile } from "./artifacts.js";
import { cliEnvironment } from "./environment.js";
import { HAND_IN, KIT_COMMANDS, SIGNING_COMMANDS, TOOLS, UUID } from "./tools.js";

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
  serverCode?: string;
  retryAfterSeconds?: number;
  dryRun?: true;
  sampleIds?: string[];
  signedTxHash?: string;
  sentTx?: string;
  sentStep?: "request" | "execute";
  noSend?: true;
  reverted?: { tx: string; step: "request" | "execute" };
  notSent?: true;
  reviewCooldown?: true;
}

// CLI error codes that mean the request was refused before it did anything.
const REFUSED = new Set(["usage", "auth", "missing_api_key", "rate_limited", "validation", "keystore", "signing", "config", "unimplemented", "custom_api_base"]);

const PLACED = new Set([...REFUSED, "server", "network", "decode", "cancelled_refund_not_requested"]);
const CLI_CODES = new Set([...PLACED, "handed_in_clock_not_started", "approved_payout_not_signed", "upload_not_completed"]);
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

// An adapter returns the settled verdict and policy acts on it as it is. `cliOutcome`
// with the invocation gives that verdict, and `refusedBeforeRun` gives it when the CLI
// did not run. A hand-made `failed` for a paid bond releases its spend.
export type Command = ((runtime: Runtime, args: string[], files?: ResolvedFile[]) => Promise<CliResult>) & { bytesOnly?: true };

const leadingWords = (args: string[]): string[] => {
  const words: string[] = [];
  for (const arg of args) { if (!/^[a-z][a-z-]*$/.test(arg)) break; words.push(arg); }
  return words;
};

export const exactCommand = (args: string[]): string | undefined => {
  const head = leadingWords(args).join(" ");
  if (head === "cast rpc" && (args[2] !== "--" || !(args.length === 4 && args[3] === "eth_chainId" ||
      args.length === 5 && args[3] === "eth_getTransactionReceipt" && /^\["0x[0-9a-fA-F]{64}"\]$/.test(args[4]!)))) return;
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

const SPENDS_BEFORE_REFUSAL = new Set(Object.values(TOOLS).flatMap((tool) => tool.kind === "money" && tool.spendAfterPreflight && tool.command ? [tool.command] : []));
const refusalOutcome = (args: string[]): Outcome => SPENDS_BEFORE_REFUSAL.has(commandPath(args)) && !args.includes("--dry-run") ? "uncertain" : "failed";
export const refusedBeforeRun = (args: string[], error: string): CliResult => {
  const errorCode = /^(config|keystore|unavailable): /.exec(error)?.[1];
  return { outcome: refusalOutcome(args), error, ...(errorCode ? { errorCode } : {}) };
};

// Runs one command with the agent's env before the subcommand, its own TaskFast
// config, and a clean environment. Only signing commands receive the host's file
// path, as one option before the positional delimiter; no password is inherited.
export const HAND_IN_TIMEOUT_MS = 600_000;
const CHAIN_WAIT = new Set(["task cancel", "escrow refund"]);
export const commandTimeout = (args: string[]): number => HAND_IN.has(commandPath(args)) || CHAIN_WAIT.has(commandPath(args)) || (commandPath(args) === "bid create" && args.some((arg) => arg.startsWith("--sample="))) ? HAND_IN_TIMEOUT_MS : 120_000;

export function runCli(rt: Runtime, args: string[], files: ResolvedFile[] = [], timeoutMs = commandTimeout(args)): Promise<CliResult> {
  const beforeOperands = (list: string[], option: string): string[] => {
    const delimiter = list.indexOf("--");
    const at = delimiter < 0 ? list.length : delimiter;
    return [...list.slice(0, at), option, ...list.slice(at)];
  };
  let commandArgs = CHAIN_WAIT.has(commandPath(args)) ? beforeOperands(args, `--receipt-timeout=${Math.floor(timeoutMs / 2000)}s`) : [...args];
  if (rt.walletPasswordFile !== undefined) {
    let file: string;
    try { file = parseWalletPasswordFile(rt.walletPasswordFile); }
    catch { return Promise.resolve(refusedBeforeRun(args, "config: wallet password file must be an absolute path without NUL")); }
    if (signs(args)) commandArgs = beforeOperands(commandArgs, `--wallet-password-file=${file}`);
  }
  try { writeArtifactFiles(agentDirectory(rt), files); }
  catch (error) { return Promise.resolve(refusedBeforeRun(args, `could not write the artifact files: ${error instanceof Error ? error.message : String(error)}`)); }
  const env = rt.env;
  return new Promise((resolve) => {
    const child = execFile(taskfastBin(), ["--env", env, ...commandArgs], { env: cliEnv(rt), cwd: agentDirectory(rt), timeout: timeoutMs, maxBuffer: 8 << 20 }, (err, stdout, stderr) => {
      const code = err ? err.code : 0;
      const exitCode = typeof code === "number" && !child.killed && !err?.killed && !err?.signal ? code : undefined;
      resolve(cliOutcome(stdout, err?.message, stderr, { env, args: commandArgs, exitCode }));
    });
  });
}

export const stageArtifacts = (rt: Runtime, files: ResolvedFile[]): void => writeArtifactFiles(agentDirectory(rt), files);

export type PayoutData =
  | { task_id: string; action: "not_needed" | "no_review_clock" }
  | { task_id: string; action: "payout_approval_recorded"; escrow_id: string; from: string; deadline: number };

export function payoutData(task: string, data: CliResult["data"]): PayoutData | "preview" | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data) || data.task_id !== task) return;
  const { action, escrow_id, from, deadline } = data;
  if (action === "would_record_payout_approval") return "preview";
  if (action === "not_needed" || action === "no_review_clock") return { action, task_id: task };
  if (action === "payout_approval_recorded" && typeof escrow_id === "string" && /^0x[a-f0-9]{64}$/i.test(escrow_id) &&
      typeof from === "string" && /^0x[a-f0-9]{40}$/i.test(from) && typeof deadline === "number" && Number.isSafeInteger(deadline) && deadline > 0) {
    return { action, task_id: task, escrow_id, from, deadline };
  }
}

type Envelope = { ok?: unknown; environment?: unknown; dry_run?: unknown; data?: Json; error?: { code?: unknown; message?: unknown; retry_after_seconds?: unknown; sample_ids?: unknown; partial?: { operation?: unknown; signed_tx_hash?: unknown } | null } };
type Invocation = { env: Env; args: string[]; exitCode?: number };
const redactClaimToken = (message: string) => message.replace(/claim_token=[^&\s"']+/g, "claim_token=***");
const serverCodeOf = (error: Envelope["error"]) => error?.code === "validation" && typeof error.message === "string" ? /^validation \[([a-z_]+)\]: /.exec(error.message)?.[1] : undefined;
export const replyCodes = new WeakMap<object, string>();

// Only refusal classes in the released CLI's CmdError::exit_code (cmd/mod.rs, exit.rs).
const PAYOUT_REFUSAL_EXIT = new Map([
  ["usage", 2], ["missing_api_key", 2], ["config", 2], ["auth", 3], ["rate_limited", 4],
  ["keystore", 5], ["signing", 5], ["validation", 7], ["unimplemented", 70],
]);
function verifyPayoutReply(envelope: Envelope | null, invocation: Invocation, failure: string | undefined): CliResult {
  const { env, args, exitCode } = invocation;
  const task = args.at(-1);
  const uncertain = { outcome: "uncertain" } as const;
  if (!envelope || !task || args.at(-2) !== "--" || !UUID.test(task) || cliEnvironment(envelope.environment) !== env) return uncertain;
  if (exitCode === 0 && failure === undefined && envelope.ok === true && envelope.error === undefined) {
    const data = payoutData(task.toLowerCase(), envelope.data);
    if (typeof envelope.dry_run !== "boolean") return uncertain;
    if (envelope.dry_run || data === "preview") return { ...uncertain, dryRun: true };
    return data ? { outcome: "ok", data } : uncertain;
  }
  // Released refusal envelopes have no task data. A partial result is not a refusal.
  const error = envelope.error;
  if (exitCode !== undefined && envelope.ok === false && envelope.dry_run === false && envelope.data === undefined &&
      error?.partial === undefined && typeof error?.code === "string" && typeof error.message === "string" && PAYOUT_REFUSAL_EXIT.get(error.code) === exitCode) {
    const delay = error.retry_after_seconds;
    const serverCode = serverCodeOf(error);
    return { outcome: "failed", errorCode: error.code, ...(serverCode ? { serverCode } : {}), error: `${error.code}: ${redactClaimToken(error.message)}`,
      ...(error.code === "rate_limited" && typeof delay === "number" && Number.isSafeInteger(delay) && delay >= 0 ? { retryAfterSeconds: delay } : {}) };
  }
  return uncertain;
}

// One finished command's stdout as an outcome. `failure` is set when the process
// did not exit 0 (or never ran).
export function cliOutcome(stdout: string, failure: string | undefined, stderr = "", invocation?: Invocation): CliResult {
  let envelope: Envelope | null = null;
  try { envelope = JSON.parse(stdout); } catch {}
  if (invocation && commandPath(invocation.args) === TOOLS.escrow_payout_approval!.command) return verifyPayoutReply(envelope, invocation, failure);
  if (failure === undefined && envelope?.ok === true) return { outcome: "ok", data: envelope.data ?? null };
  const code = typeof envelope?.error?.code === "string" ? envelope.error.code : null;
  const message = redactClaimToken(typeof envelope?.error?.message === "string" ? envelope.error.message : (failure ?? stderr).slice(0, 500) || "taskfast gave no readable result");
  const operation = envelope?.error?.partial?.operation;
  // A partial that names money already on its way: a finalize refused after the escrow open landed is not a refusal.
  const feeSent = operation === "fee_transfer" || operation === "escrow_open";
  // `escrow sign` returns every approval error before it sends the open (escrow_v4.rs), so no deposit was sent.
  const command = invocation && commandPath(invocation.args);
  const approvalOnly = operation === "token_approval" && command === TOOLS.escrow_sign!.command;
  const refused = code !== null && REFUSED.has(code) && !feeSent;
  const ids = envelope?.error?.sample_ids;
  const hash = envelope?.error?.partial?.signed_tx_hash;
  const sentTx = typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash) ? hash : undefined;
  const signedTxHash = code === "handed_in_clock_not_started" || code === "cancelled_refund_not_requested" ? sentTx : undefined;
  const revert = code !== null && PLACED.has(code) && hash === undefined ? MINED_REVERT.exec(message) : null;
  const reverted = revert ? { tx: revert[2]!, step: revert[1] === "refund" ? "request" as const : "execute" as const } : undefined;
  const noSend = code !== null && PLACED.has(code) && hash === undefined && !/reverted on-chain|UNCONFIRMED/.test(message);
  const sentStep = !sentTx ? undefined : operation === "refund" ? "request" as const : operation === "execute_refund" ? "execute" as const : undefined;
  const text = code ? `${code}: ${message}` : message;
  const handInNotSent = code === "upload_not_completed" && hash === undefined && command !== undefined && HAND_IN.has(command);
  const sampleNotSent = !refused && command === "bid create" && invocation?.args.some((arg) => arg.startsWith("--sample=")) && code !== null && CLI_CODES.has(code) && !text.includes("the bid may already exist");
  const notSent = approvalOnly || handInNotSent || sampleNotSent;
  const outcome: Outcome = notSent ? "failed" : refused ? refusalOutcome(invocation?.args ?? []) : "uncertain";
  const serverCode = serverCodeOf(envelope?.error);
  const errorCode = code === "cancelled_refund_not_requested" ? code : undefined;
  // `review create` prints the server's 409 code only inside its message.
  const reviewCooldown = serverCode === "review_cooldown" && invocation !== undefined && commandPath(invocation.args) === TOOLS.review_create!.command;
  return { outcome, error: signedTxHash ? `${text} (signed_tx_hash: ${signedTxHash})` : text, ...(errorCode ? { errorCode } : {}), ...(serverCode ? { serverCode } : {}), ...(signedTxHash ? { signedTxHash } : {}), ...(sentTx ? { sentTx } : {}), ...(sentStep ? { sentStep } : {}), ...(reverted ? { reverted } : {}), ...(noSend ? { noSend: true as const } : {}), ...(notSent ? { notSent: true as const } : {}), ...(reviewCooldown ? { reviewCooldown: true as const } : {}), ...(Array.isArray(ids) ? { sampleIds: ids.filter((id): id is string => typeof id === "string") } : {}) };
}

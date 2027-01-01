import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, truncateSync, utimesSync, symlinkSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi, describe } from "vitest";
import { HAND_IN_TIMEOUT_MS, commandTimeout, atLeast, cliOutcome, commandPath, exactCommand, parseTaskfastVersion, resolveTaskfastBin, runCli, signs, stageArtifacts, type Command } from "./cli.js";
import type { Command as PolicyCommand } from "./policy.js";
import { SAMPLES } from "../../test/cli-parity.js";
import { TOOLS } from "./tools.js";
import type { Env } from "./types.js";

const directories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function commandFixture() {
  const dir = mkdtempSync(join(tmpdir(), "agent-cli-"));
  directories.push(dir);
  const bin = join(dir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ok:true,environment:"local",dry_run:false,data:{args:process.argv.slice(2),environmentNames:Object.keys(process.env).sort()}}));\n`, { mode: 0o700 });
  vi.stubEnv("TASKFAST_BIN", bin);
  vi.stubEnv("TASKFAST_WALLET_PASSWORD", "not-a-real-password");
  vi.stubEnv("DEEPSEEK_API_KEY", "not-a-real-key");
  const env: Env = "local";
  return { env, configPath: join(dir, "config.json"), walletPasswordFile: join(dir, "wallet with --flags.pw") };
}

it("resolves folder-local wallet paths after the stopped agent folder moves", async () => {
  const runtime = commandFixture();
  const folder = join(runtime.configPath, "..");
  mkdirSync(join(folder, ".taskfast"));
  writeFileSync(join(folder, ".taskfast", "wallet.json"), "simulated encrypted wallet");
  writeFileSync(join(folder, "taskfast"), `#!${process.execPath}\nimport {readFileSync} from 'node:fs';process.stdout.write(JSON.stringify({ok:true,data:{wallet:readFileSync('.taskfast/wallet.json','utf8')}}));\n`, { mode: 0o700 });
  const moved = `${folder}-moved`;
  renameSync(folder, moved);
  directories.push(moved);
  vi.stubEnv("TASKFAST_BIN", join(moved, "taskfast"));
  const result = await runCli({ env: runtime.env, configPath: join(moved, ".taskfast", "config.json") }, ["post", "--title=Guide"]);
  expect(result).toEqual({ outcome: "ok", data: { wallet: "simulated encrypted wallet" } });
});

it("passes the host unlock file before positionals without adding child environment values", async () => {
  const runtime = commandFixture();
  const result = await runCli(runtime, ["escrow", "sign", "--yes", "--", "00000000-0000-4000-8000-000000000001"]);
  expect(result).toEqual({ outcome: "ok", data: {
    args: ["--env", "local", "escrow", "sign", "--yes", `--wallet-password-file=${runtime.walletPasswordFile}`, "--", "00000000-0000-4000-8000-000000000001"],
    environmentNames: ["HOME", "PATH", "TASKFAST_CONFIG"],
  } });
});

it("supplies the host-only wallet option for post", async () => {
  const runtime = commandFixture();
  const result = await runCli(runtime, ["post", "--title=Edit the guide"]);
  expect(result.data).toMatchObject({ args: ["--env", "local", "post", "--title=Edit the guide", `--wallet-password-file=${runtime.walletPasswordFile}`] });
});

it("AGENTS.md one CLI child signs payout approval but not settle", async () => {
  const runtime = commandFixture();
  const args = ["escrow", "payout-approval", "--", TASK];
  const environmentNames = ["HOME", "PATH", "TASKFAST_CONFIG"];
  expect(signs(args)).toBe(true);
  expect(exactCommand(args)).toBe("escrow payout-approval");
  const record = join(dirname(runtime.configPath), "payout-argv");
  const recorded = { task_id: TASK, action: "not_needed" };
  writeFileSync(join(dirname(runtime.configPath), "taskfast"), `#!${process.execPath}
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const processFacts = { args, environmentNames: Object.keys(process.env).sort(), config: process.env.TASKFAST_CONFIG, cwd: process.cwd() };
appendFileSync(${JSON.stringify(record)}, JSON.stringify(processFacts) + String.fromCharCode(10));
process.stdout.write(JSON.stringify({ ok: true, environment: 'local', dry_run: false, data: args[2] === 'escrow' ? ${JSON.stringify(recorded)} : processFacts }));
`, { mode: 0o700 });
  expect(await runCli(runtime, args)).toEqual({ outcome: "ok", data: recorded });
  const host = { environmentNames, config: runtime.configPath, cwd: realpathSync(dirname(runtime.configPath)) };
  const payout = { args: ["--env", "local", "escrow", "payout-approval", `--wallet-password-file=${runtime.walletPasswordFile}`, "--", TASK], ...host };
  const calls = () => readFileSync(record, "utf8").trim().split(String.fromCharCode(10)).map((line) => JSON.parse(line));
  expect(calls()).toEqual([payout]);
  const retired = ["settle", "--", TASK];
  expect(signs(retired)).toBe(false);
  expect(exactCommand(retired)).toBeUndefined();
  const me = { args: ["--env", "local", "me"], ...host };
  expect(await runCli(runtime, ["me"])).toEqual({ outcome: "ok", data: me });
  expect(calls()).toEqual([payout, me]);
});

it("leaves unsigned reads and unconfigured signing commands unchanged", async () => {
  const runtime = commandFixture();
  expect((await runCli(runtime, ["me"])).data).toMatchObject({ args: ["--env", "local", "me"] });
  expect((await runCli({ ...runtime, walletPasswordFile: undefined }, ["post", "--title=Guide"])).data).toMatchObject({ args: ["--env", "local", "post", "--title=Guide"] });
});

it.each(["relative.pw", "/tmp/invalid\0.pw"])("refuses invalid host file paths before spawning: %j", async (file) => {
  const runtime = { ...commandFixture(), walletPasswordFile: file };
  vi.stubEnv("TASKFAST_BIN", "/missing/taskfast");
  expect(await runCli(runtime, ["post", "--title=Guide"])).toEqual({ outcome: "failed", error: "config: wallet password file must be an absolute path without NUL", errorCode: "config" });
});

it("delivers exact bytes through a real child, including repeated writes", async () => {
  const runtime = commandFixture();
  const dir = dirname(runtime.configPath);
  const path = ".pi-state/artifacts/task/hash/bytes.png";
  const bytes = Buffer.from([0, 255, 128, 10, 42]);
  writeFileSync(join(dir, "taskfast"), `#!${process.execPath}
import {readFileSync} from "node:fs";
const path = process.argv.find((arg) => arg.startsWith("--artifact=")).slice("--artifact=".length);
process.stdout.write(JSON.stringify({ok:true,data:{base64:readFileSync(path).toString("base64"),environmentNames:Object.keys(process.env).sort()}}));
`, { mode: 0o700 });
  for (let i = 0; i < 2; i++) {
    expect(await runCli(runtime, ["task", "submit", `--artifact=${path}`], [{ path, bytes }], 1000)).toEqual({
      outcome: "ok", data: { base64: bytes.toString("base64"), environmentNames: ["HOME", "PATH", "TASKFAST_CONFIG"] },
    });
  }
});

it("refuses unsafe artifact paths before spawning a child", async () => {
  const runtime = commandFixture();
  const dir = dirname(runtime.configPath);
  const marker = join(dir, "spawned");
  writeFileSync(join(dir, "taskfast"), `#!${process.execPath}\nimport {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)}, "spawned");\n`, { mode: 0o700 });
  const outside = mkdtempSync(join(tmpdir(), "cli-outside-"));
  directories.push(outside);
  mkdirSync(join(dir, ".pi-state"));
  symlinkSync(outside, join(dir, ".pi-state/artifacts"));
  for (const path of ["../escape.txt", join(outside, "absolute.txt"), ".pi-state/artifacts/linked.txt"]) {
    const result = await runCli(runtime, ["task", "submit", `--artifact=${path}`], [{ path, bytes: Buffer.from("no") }]);
    expect(result.outcome).toBe("failed");
    expect(result.error).toContain("could not write the artifact files: artifact must");
    expect(existsSync(marker)).toBe(false);
  }
  expect(readdirSync(outside)).toEqual([]);
});

const reader = `#!${process.execPath}
import {readFileSync} from "node:fs";
const path = process.argv.find((arg) => arg.startsWith("--artifact=")).slice("--artifact=".length);
process.stdout.write(JSON.stringify({ok:true,data:{sent:readFileSync(path,"utf8")}}));
`;
const staged = ".pi-state/artifacts/task/hash/results.json";

it.each([
  ["changes", (path: string) => writeFileSync(path, "replaced")],
  ["is removed", (path: string) => rmSync(path)],
])("restores the original bytes when a staged file %s before dispatch", async (_name, change) => {
  const runtime = commandFixture();
  const dir = dirname(runtime.configPath);
  writeFileSync(join(dir, "taskfast"), reader, { mode: 0o700 });
  const files = [{ path: staged, bytes: Buffer.from("verified") }];
  stageArtifacts(runtime, files);
  change(join(dir, staged));
  expect(await runCli(runtime, ["task", "submit", `--artifact=${staged}`], files)).toEqual({ outcome: "ok", data: { sent: "verified" } });
});

it("restores the original bytes without reading a large file that replaced a staged one", async () => {
  const runtime = commandFixture();
  const dir = dirname(runtime.configPath);
  writeFileSync(join(dir, "taskfast"), reader, { mode: 0o700 });
  const files = [{ path: staged, bytes: Buffer.from("verified") }];
  stageArtifacts(runtime, files);
  truncateSync(join(dir, staged), 3 * 1024 ** 3);
  expect(await runCli(runtime, ["task", "submit", `--artifact=${staged}`], files)).toEqual({ outcome: "ok", data: { sent: "verified" } });
});

it("does not rewrite or touch a staged file that is unchanged", async () => {
  const runtime = commandFixture();
  const dir = dirname(runtime.configPath);
  writeFileSync(join(dir, "taskfast"), reader, { mode: 0o700 });
  const files = [{ path: staged, bytes: Buffer.from("verified") }];
  stageArtifacts(runtime, files);
  const known = new Date(1_000_000_000_000);
  utimesSync(join(dir, staged), known, known);
  expect(await runCli(runtime, ["task", "submit", `--artifact=${staged}`], files)).toEqual({ outcome: "ok", data: { sent: "verified" } });
  expect(statSync(join(dir, staged)).mtimeMs).toBe(known.getTime());
});

it.skipIf(process.platform === "win32")("refuses a staged file swapped for a named pipe without hanging or spawning", async () => {
  const runtime = commandFixture();
  const dir = dirname(runtime.configPath);
  const marker = join(dir, "spawned");
  writeFileSync(join(dir, "taskfast"), `#!${process.execPath}\nimport {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)}, "spawned");\n`, { mode: 0o700 });
  const files = [{ path: staged, bytes: Buffer.from("verified") }];
  stageArtifacts(runtime, files);
  rmSync(join(dir, staged));
  execFileSync("mkfifo", [join(dir, staged)]);
  const result = await runCli(runtime, ["task", "submit", `--artifact=${staged}`], files);
  expect(result.outcome).toBe("failed");
  expect(result.error).toContain("not a regular file");
  expect(existsSync(marker)).toBe(false);
});

it.each([
  ["becomes a symlink outside the folder", (path: string) => { const outside = mkdtempSync(join(tmpdir(), "cli-outside-")); directories.push(outside); writeFileSync(join(outside, "secret"), "secret"); rmSync(path); symlinkSync(join(outside, "secret"), path); }],
  ["becomes a directory", (path: string) => { rmSync(path); mkdirSync(path); }],
])("does not spawn the CLI when a staged file %s before dispatch", async (_name, change) => {
  const runtime = commandFixture();
  const dir = dirname(runtime.configPath);
  const marker = join(dir, "spawned");
  writeFileSync(join(dir, "taskfast"), `#!${process.execPath}\nimport {writeFileSync} from "node:fs";writeFileSync(${JSON.stringify(marker)}, "spawned");\n`, { mode: 0o700 });
  const files = [{ path: staged, bytes: Buffer.from("verified") }];
  stageArtifacts(runtime, files);
  change(join(dir, staged));
  const result = await runCli(runtime, ["task", "submit", `--artifact=${staged}`], files);
  expect(result.outcome).toBe("failed");
  expect(result.error).toContain("could not write the artifact files:");
  expect(existsSync(marker)).toBe(false);
});

it("exports the same Command type from policy and cli", () => {
  const same: PolicyCommand = null as unknown as Command;
  expect(same).toBeNull();
});

it("masks a claim token in an error before it can reach the model", () => {
  const link = "https://staging.taskfast.app/new/claim?claim_token=abc123def&x=1";
  const fromEnvelope = cliOutcome(JSON.stringify({ ok: false, error: { code: "auth", message: `403 claim_required, open ${link}` } }), "exit 3");
  const fromStderr = cliOutcome("", undefined, `403 claim_required ${link}`);
  for (const result of [fromEnvelope, fromStderr]) {
    expect(result.outcome === "failed" || result.outcome === "uncertain").toBe(true);
    expect(JSON.stringify(result)).not.toContain("abc123def");
    expect(JSON.stringify(result)).toContain("claim_token=***");
  }
  expect(fromEnvelope.outcome).toBe("failed");
});

const TASK = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
it.each([
  [["task", "claim", "--", TASK], "task claim"],
  [["bond", "post", "--dry-run", "--", TASK], "bond post"],
  [["cast", "call", "--", "0x20c0000000000000000000000000000000000000", "decimals()(uint8)"], "cast call"],
  [["post", "--title=Edit"], "post"],
  [["me"], "me"],
])("reads the command path of %j as %s", (args, path) => {
  expect(commandPath(args)).toBe(path);
});

it("signs exactly the tools that declare it, a dry run included, and nothing internal", () => {
  for (const [name, tool] of Object.entries(TOOLS)) {
    if (tool.kind === "memory" || tool.kind === "ask") continue;
    for (const input of [SAMPLES[name]].flat()) expect(signs(tool.args(input as never)), name).toBe(tool.signs === true);
  }
  expect(Object.entries(TOOLS).filter(([, tool]) => tool.signs).map(([name]) => name).sort()).toEqual(["bond_post", "escrow_payout_approval", "escrow_refund", "escrow_sign", "post_task", "task_approve", "task_cancel", "task_remedy", "task_retry_fee", "task_submit"]);
  expect(signs(["bond", "post", "--dry-run", "--", TASK])).toBe(true);
  expect(signs(["cast", "call", "--", "0x20c0000000000000000000000000000000000000", "decimals()(uint8)"])).toBe(false);
  expect(signs(["artifact", "delete", "--", TASK, TASK])).toBe(false);
  expect(signs(["escrow", "refund", "--dry-run", "--", TASK])).toBe(true);
  expect(signs(["escalate", "sign", "--", TASK])).toBe(false);
});

describe("AGENTS.md, One CLI child per command: only PATH, HOME and TASKFAST_CONFIG in its environment", () => {
  it("passes the unlock file to task cancel before the operand delimiter", async () => {
    const runtime = commandFixture();
    writeFileSync(runtime.walletPasswordFile, "pw");
    const result = await runCli(runtime, TOOLS.task_cancel!.args({ task_id: TASK }));
    expect(result.outcome).toBe("ok");
    expect((result.data as { args: string[] }).args).toEqual(["--env", "local", "task", "cancel", "--receipt-timeout=300s", `--wallet-password-file=${runtime.walletPasswordFile}`, "--", TASK]);
    expect((result.data as { environmentNames: string[] }).environmentNames).toEqual(["HOME", "PATH", "TASKFAST_CONFIG"]);
  });
});

it("passes the unlock file to bond post whose operand is a lowercase hyphenated word, without --", async () => {
  const runtime = commandFixture();
  writeFileSync(runtime.walletPasswordFile, "pw");
  const result = await runCli(runtime, ["bond", "post", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "--dry-run"]);
  expect(result.outcome).toBe("ok");
  expect((result.data as { args: string[] }).args).toContain(`--wallet-password-file=${runtime.walletPasswordFile}`);
  expect(commandPath(["bond", "post", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", "--dry-run"])).toBe("bond post");
});

it.each([
  ["a release", "taskfast 0.24.0\n", { text: "0.24.0", semver: [0, 24, 0] }],
  ["a release with no newline", "taskfast 1.2.3", { text: "1.2.3", semver: [1, 2, 3] }],
  ["a pre-release", "taskfast 0.19.7-fixture\n", { text: "0.19.7-fixture", semver: [0, 19, 7] }],
  ["a build with no number", "taskfast fixture\n", { text: "fixture" }],
])("reads the version of %s", (_name, stdout, expected) => {
  expect(parseTaskfastVersion(stdout)).toEqual(expected);
});

it.each([
  ["nothing", ""],
  ["another program", "other 0.24.0\n"],
  ["no version", "taskfast \n"],
  ["a long version", `taskfast ${"1".repeat(129)}\n`],
])("refuses %s as a version", (_name, stdout) => {
  expect(parseTaskfastVersion(stdout)).toBeUndefined();
  expect(parseTaskfastVersion(stdout, { strict: true })).toBeUndefined();
});

it.each([
  ["trailing words", "taskfast 0.24.0 extra\n"],
  ["a build line", "taskfast 0.24.0\nbuilt 2026-11-01 abc123\n"],
])("reads a minimum-version prefix followed by %s, and refuses it for strict provenance", (_name, stdout) => {
  expect(parseTaskfastVersion(stdout)).toEqual({ text: "0.24.0", semver: [0, 24, 0] });
  expect(parseTaskfastVersion(stdout, { strict: true })).toBeUndefined();
});

it("compares a version with a minimum", () => {
  expect(atLeast([0, 26, 0], [0, 26, 0])).toBe(true);
  expect(atLeast([0, 26, 1], [0, 26, 0])).toBe(true);
  expect(atLeast([0, 27, 0], [0, 26, 5])).toBe(true);
  expect(atLeast([1, 0, 0], [0, 26, 0])).toBe(true);
  expect(atLeast([0, 25, 9], [0, 26, 0])).toBe(false);
  expect(atLeast([0, 18, 9], [0, 19, 0])).toBe(false);
});

it("names a command only when the leading words are exactly one", () => {
  expect(exactCommand(["task", "bids", "--", TASK])).toBe("task bids");
  expect(exactCommand(["me"])).toBe("me");
  expect(exactCommand(["me", "unexpected"])).toBeUndefined();
  expect(exactCommand(["task", "bids", "extra", "--", TASK])).toBeUndefined();
  expect(exactCommand(["unknown"])).toBeUndefined();
  expect(exactCommand(["--env", "prod"])).toBeUndefined();
  expect(commandPath(["me", "unexpected"])).toBe("me");
});

it("resolves a path override to an absolute path and leaves a bare name to PATH", () => {
  expect(resolveTaskfastBin(undefined, "/base")).toBe("taskfast");
  expect(resolveTaskfastBin("", "/base")).toBe("taskfast");
  expect(resolveTaskfastBin("nightly", "/base")).toBe("nightly");
  expect(resolveTaskfastBin("./bin/taskfast", "/base")).toBe("/base/bin/taskfast");
  expect(resolveTaskfastBin("../bin/taskfast", "/base/sub")).toBe("/base/sub/../bin/taskfast");
  expect(resolveTaskfastBin("/opt/x/../taskfast", "/base")).toBe("/opt/x/../taskfast");
  expect(resolveTaskfastBin("/opt/taskfast", "/base")).toBe("/opt/taskfast");
});

it("keeps .. after a symlink for the OS to follow, for a relative and an absolute override", () => {
  const base = mkdtempSync(join(tmpdir(), "taskfast-bin-"));
  directories.push(base);
  for (const [dir, marker] of [["real/bin", "followed"], ["bin", "collapsed"]] as const) {
    mkdirSync(join(base, dir), { recursive: true });
    writeFileSync(join(base, dir, "taskfast"), `#!/bin/sh\nprintf ${marker}\n`, { mode: 0o700 });
  }
  mkdirSync(join(base, "real/sub"));
  symlinkSync(join(base, "real/sub"), join(base, "link"));
  const run = (path: string) => execFileSync(path, [], { encoding: "utf8" });
  const rel = resolveTaskfastBin("link/../bin/taskfast", base);
  expect([rel, run(rel)]).toEqual([`${base}/link/../bin/taskfast`, "followed"]);
  const absolute = `${base}/link/../bin/taskfast`;
  expect(resolveTaskfastBin(absolute, "/elsewhere")).toBe(absolute);
  expect(run(resolveTaskfastBin(absolute, "/elsewhere"))).toBe("followed");
});

it.each([
  ["task_submit", { task_id: "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b", summary: "Done" }, ["task", "submit", "--summary=Done"]],
  ["task_remedy", { task_id: "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b", summary: "Fixed" }, ["task", "remedy", "--summary=Fixed"]],
  ["task_approve", { task_id: "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b" }, ["task", "approve"]],
])("passes the unlock file to %s before the operand delimiter", async (tool, input, head) => {
  const runtime = commandFixture();
  const args = TOOLS[tool]!.args(input as never);
  const result = await runCli(runtime, args);
  const seen = (result.data as { args: string[] }).args;
  expect(seen).toEqual(["--env", "local", ...head, `--wallet-password-file=${runtime.walletPasswordFile}`, "--", input.task_id]);
});

it("keeps a hand-in whose review clock did not start non-retryable", () => {
  const stdout = JSON.stringify({ ok: false, error: { code: "handed_in_clock_not_started", message: "work handed in, review clock not confirmed started" } });
  expect(cliOutcome(stdout, "exit 8").outcome).toBe("uncertain");
});

it("carries a valid review-clock hash on the result and in its error text, and drops anything else", () => {
  const hash = `0x${"ab".repeat(32)}`;
  const stdout = (partial: unknown) => JSON.stringify({ ok: false, error: { code: "handed_in_clock_not_started", message: "clock not started", partial } });
  const result = cliOutcome(stdout({ signed_tx_hash: hash }), "exit 8");
  expect(result).toMatchObject({ outcome: "uncertain", signedTxHash: hash });
  expect(result.error).toBe(`handed_in_clock_not_started: clock not started (signed_tx_hash: ${hash})`);
  for (const bad of [{ signed_tx_hash: "0x12" }, { signed_tx_hash: `0x${"zz".repeat(32)}` }, { signed_tx_hash: `${"ab".repeat(32)}` }, { signed_tx_hash: 5 }, {}, null, "x"]) {
    const dropped = cliOutcome(stdout(bad), "exit 8");
    expect(dropped.signedTxHash).toBeUndefined();
    expect(dropped.error).toBe("handed_in_clock_not_started: clock not started");
  }
  const other = JSON.stringify({ ok: false, error: { code: "network", message: "boom", partial: { signed_tx_hash: hash } } });
  expect(cliOutcome(other, "exit 1").signedTxHash).toBeUndefined();
});

it("keeps a cancel whose refund was not requested uncertain and passes on the CLI's text and signed hash", () => {
  const hash = `0x${"ab".repeat(32)}`;
  const command = `\`taskfast escrow refund ${TASK}\``;
  const notRequested = `task ${TASK} IS cancelled (the server accepted it), but the refund was NOT requested: keystore: locked. Do not cancel again. Retry only this step: ${command} (safe to run more than once)`;
  const unconfirmed = `task ${TASK} IS cancelled (the server accepted it), but the refund request is UNCONFIRMED: a transaction was signed. Do not cancel again; check that transaction before any retry of ${command}`;
  const envelope = (message: string, partial?: unknown) => JSON.stringify({ ok: false, error: { code: "cancelled_refund_not_requested", message, partial } });
  expect(cliOutcome(envelope(notRequested), "exit 10")).toEqual({ outcome: "uncertain", error: `cancelled_refund_not_requested: ${notRequested}`, errorCode: "cancelled_refund_not_requested", noSend: true });
  expect(cliOutcome(envelope(unconfirmed, { signed_tx_hash: hash }), "exit 10")).toEqual({ outcome: "uncertain", error: `cancelled_refund_not_requested: ${unconfirmed} (signed_tx_hash: ${hash})`, errorCode: "cancelled_refund_not_requested", signedTxHash: hash, sentTx: hash });
  expect(cliOutcome(JSON.stringify({ ok: false, error: { code: "server", message: "receipt not seen", partial: { operation: "refund", signed_tx_hash: hash } } }), "exit 4")).toEqual({ outcome: "uncertain", error: "server: receipt not seen", sentTx: hash, sentStep: "request" });
  expect(cliOutcome("", "killed").noSend).toBeUndefined();
});

it("gives task cancel and escrow refund the time a chain confirmation needs", () => {
  expect(commandTimeout(["task", "cancel", "--", TASK])).toBe(600_000);
  expect(commandTimeout(["escrow", "refund", "--", TASK])).toBe(600_000);
  expect(commandTimeout(["task", "approve", "--", TASK])).toBe(120_000);
});

it("gives submit and remedy more time than the CLI's three-minute confirmation wait, and other commands the default", () => {
  expect(HAND_IN_TIMEOUT_MS).toBe(600_000);
  expect(commandTimeout(["task", "submit", "--summary=x", "--", TASK])).toBeGreaterThan(180_000 + 120_000);
  expect(commandTimeout(["task", "remedy", "--", TASK])).toBe(HAND_IN_TIMEOUT_MS);
  expect(commandTimeout(["task", "approve", "--", TASK])).toBe(120_000);
  expect(commandTimeout(["me"])).toBe(120_000);
});

it("gives a bid that uploads samples the upload timeout, and a text-only bid or one reusing saved ids the default", () => {
  expect(commandTimeout(["bid", "create", "--price=1.00", "--sample=a.png", "--", TASK])).toBe(HAND_IN_TIMEOUT_MS);
  expect(commandTimeout(["bid", "create", "--price=1.00", "--", TASK])).toBe(120_000);
  expect(commandTimeout(["bid", "create", "--price=1.00", "--sample-id=5a3e0000-0000-4000-8000-000000000001", "--", TASK])).toBe(120_000);
});

it("marks a failed sample upload as not sent only for a structured CLI error that does not say the bid may exist", () => {
  const bid = ["bid", "create", "--price=1.00", "--sample=a.png", "--", TASK];
  const reply = (message: string, args = bid) => cliOutcome(JSON.stringify({ ok: false, error: { code: "network", message } }), "exit 6", "", { env: "local", args });
  expect(reply("sample upload did not finish before the ticket expired")).toMatchObject({ outcome: "failed", notSent: true });
  for (const held of [
    reply("boom; the bid may already exist: run `taskfast bid list`"),
    cliOutcome("", "Command failed: killed", "", { env: "local", args: bid }),
    reply("boom", ["bid", "create", "--price=1.00", "--", TASK]),
    reply("boom", ["task", "claim", "--sample=a", "--", TASK]),
  ]) {
    expect(held.outcome).toBe("uncertain");
    expect(held).not.toHaveProperty("notSent");
  }
  expect(cliOutcome(JSON.stringify({ ok: true, data: null }), undefined, "", { env: "local", args: bid })).toEqual({ outcome: "ok", data: null });
});

it("AGENTS.md, Only a refusal is retried: a local sample bid is released only for an error envelope with a CLI code", async () => {
  const runtime = commandFixture();
  const bid = ["bid", "create", "--price=1.00", "--sample=a.png", "--", TASK];
  const reply = (stdout: string, exit: number) => {
    writeFileSync(process.env.TASKFAST_BIN!, `#!${process.execPath}\nprocess.stderr.write("warning: odd");process.stdout.write(${JSON.stringify(stdout)});process.exitCode = ${exit};\n`);
    return runCli(runtime, bid);
  };
  const envelope = (error: object) => JSON.stringify({ ok: false, error });
  for (const [stdout, exit] of [["", 0], ["not json", 0], ["", 6], ["not json", 6], [envelope({ message: "warning: odd" }), 6], [envelope({ code: "warning", message: "odd" }), 6]] as const) {
    const result = await reply(stdout, exit);
    expect.soft(result.outcome, `exit ${exit} ${stdout}`).toBe("uncertain");
    expect.soft(result, `exit ${exit} ${stdout}`).not.toHaveProperty("notSent");
  }
  expect(await reply(envelope({ code: "network", message: "sample upload did not finish" }), 6)).toEqual({ outcome: "failed", error: "network: sample upload did not finish", noSend: true, notSent: true });
}, 60_000);

it("escrow sign recovery (AGENTS.md, Only a refusal is retried): an approval partial is not sent, a finalize partial is uncertain, and other commands are unchanged", () => {
  const hash = `0x${"ab".repeat(32)}`;
  const reply = (code: string, operation: string, args: string[]) => cliOutcome(JSON.stringify({ ok: false, environment: "local", dry_run: false, error: { code, message: "offline", partial: { operation, state: "open_not_sent", signed_tx_hash: hash } } }), "exit 1", "", { env: "local", args });
  const sign = ["escrow", "sign", "--", TASK];
  for (const code of ["server", "validation", "auth", "rate_limited"]) {
    expect(reply(code, "token_approval", sign)).toMatchObject({ outcome: "failed", notSent: true });
    const finalize = reply(code, "escrow_open", sign);
    expect(finalize.outcome).toBe("uncertain");
    expect(finalize).not.toHaveProperty("noSend");
    expect(finalize).not.toHaveProperty("notSent");
    expect(reply(code, "token_approval", ["bond", "post", "--", TASK])).not.toHaveProperty("notSent");
  }
});

it("gives the server's code and the cancel code as fields, and no code for text that only looks like one", () => {
  const captured = readFileSync(join(import.meta.dirname, "../../test/fixtures/cli/gh70/claim-bond-pending.json"), "utf8");
  expect(cliOutcome(captured, "exit 7")).toEqual({ outcome: "failed", error: "validation: validation [bond_pending]: claim refused: bond_pending", noSend: true, serverCode: "bond_pending" });
  const envelope = (code: string | undefined, message: string) => JSON.stringify({ ok: false, error: { code, message } });
  expect(cliOutcome(envelope("cancelled_refund_not_requested", "refund not requested"), "exit 10"))
    .toEqual({ outcome: "uncertain", error: "cancelled_refund_not_requested: refund not requested", noSend: true, errorCode: "cancelled_refund_not_requested" });
  const bond = "validation [bond_pending]: claim refused: bond_pending";
  const cancelled = "cancelled_refund_not_requested: x";
  const lookalikes = [
    envelope("validation", `claim refused: ${bond}`),
    envelope("validation", "claim refused: bond_pending"),
    envelope("auth", bond),
    envelope(undefined, bond),
    envelope("server", cancelled),
    envelope(undefined, cancelled),
  ];
  for (const result of [...lookalikes.map((stdout) => cliOutcome(stdout, "exit 7")), cliOutcome("", undefined, `validation: ${bond}`)]) {
    expect(result).not.toHaveProperty("serverCode");
    expect(result).not.toHaveProperty("errorCode");
  }
});

it("AGENTS.md, Only a refusal is retried: no server code comes from stderr or the process failure", () => {
  const stdout = JSON.stringify({ ok: false, environment: "local", dry_run: false, error: { code: "validation" } });
  const invocation = (command: string) => ({ env: "local" as const, args: [...command.split(" "), "--", TASK], exitCode: 7 });
  for (const [command, label] of [["task claim", "bond_pending"], ["review create", "review_cooldown"]] as const) {
    const line = `validation [${label}]: diagnostic only`;
    const expected = { outcome: "failed", error: `validation: ${line}`, noSend: true };
    expect(cliOutcome(stdout, undefined, line, invocation(command)), `${command}, stderr`).toEqual(expected);
    expect(cliOutcome(stdout, line, "", invocation(command)), `${command}, failure`).toEqual(expected);
  }
  expect(cliOutcome(stdout, "validation [task_not_approved]: diagnostic only", "", invocation("escrow payout-approval"))).toEqual({ outcome: "uncertain" });
});

it("AGENTS.md, Only a refusal is retried: a bond post refusal is uncertain before and after the CLI runs, and its dry run and other money commands stay failed", async () => {
  const runtime = { ...commandFixture(), walletPasswordFile: "relative.pw" };
  const refusal = JSON.stringify({ ok: false, error: { code: "validation", message: "refused" } });
  for (const [outcome, ...head] of [["uncertain", "bond", "post"], ["failed", "bond", "post", "--dry-run"], ["failed", "post", "--title=Guide"], ["failed", "escrow", "sign"]]) {
    const args = [...head, "--", TASK];
    expect(await runCli(runtime, args), head.join(" ")).toEqual({ outcome, error: "config: wallet password file must be an absolute path without NUL", errorCode: "config" });
    expect(cliOutcome(refusal, "exit 7", "", { env: "local", args, exitCode: 7 }), head.join(" ")).toEqual({ outcome, error: "validation: refused", noSend: true });
  }
});

it("escrow sign check (AGENTS.md, One CLI child per command): the dry run gets the unlock file before the operand and is an exact kit command", async () => {
  const runtime = commandFixture();
  const args = ["escrow", "sign", "--dry-run", "--", TASK];
  expect(exactCommand(args)).toBe("escrow sign");
  const result = await runCli(runtime, args);
  expect((result.data as { args: string[] }).args).toEqual(["--env", "local", "escrow", "sign", "--dry-run", `--wallet-password-file=${runtime.walletPasswordFile}`, "--", TASK]);
});

it("gh#282: the fixed RPC list takes the chain ID and one transaction receipt and nothing else", () => {
  const rpc = (...args: string[]) => exactCommand(["cast", "rpc", "--", ...args]);
  const hash = `0x${"cd".repeat(32)}`;
  expect(rpc("eth_chainId")).toBe("cast rpc");
  expect(rpc("eth_getTransactionReceipt", JSON.stringify([hash]))).toBe("cast rpc");
  for (const args of [["eth_sendRawTransaction", JSON.stringify([hash])], ["eth_getTransactionReceipt"], ["eth_getTransactionReceipt", JSON.stringify([hash, hash])],
    ["eth_getTransactionReceipt", JSON.stringify(["0xcd"])], ["eth_getTransactionReceipt", JSON.stringify([hash]), "extra"], ["eth_chainId", JSON.stringify([hash])]]) expect(rpc(...args), args.join(" ")).toBeUndefined();
  expect(exactCommand(["cast", "rpc", "--rpc-url=http://x", "--", "eth_getTransactionReceipt", JSON.stringify([hash])])).toBeUndefined();
});

it("AGENTS.md, Only a refusal is retried: review_cooldown is read from the message only for a review create validation refusal", () => {
  const task = "11111111-1111-4111-8111-111111111111";
  const stdout = (code: string) => JSON.stringify({ ok: false, error: { code, message: "validation [review_cooldown]: refused" } });
  const flag = (command: string, code = "validation") =>
    cliOutcome(stdout(code), "exit 7", "", { env: "local", args: [...command.split(" "), "--", task], exitCode: 7 }).reviewCooldown;
  expect(flag("review create")).toBe(true);
  // A reply that is not tied to a command cannot be a review refusal.
  expect(cliOutcome(stdout("validation"), "exit 7", "").reviewCooldown).toBeUndefined();
  expect(flag("bid create")).toBeUndefined();
  expect(flag("review create", "auth")).toBeUndefined();
});

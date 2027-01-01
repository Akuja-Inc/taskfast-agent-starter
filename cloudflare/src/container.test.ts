import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { artifacts } from "../../src/core/artifacts.js";
import { amountOf } from "../../src/core/money.js";
import { TOOLS } from "../../src/core/tools.js";
import { dispatched, SAMPLES } from "../../test/cli-parity.js";
import { timeoutFor, valid } from "../cli/server.mjs";
import { exactCommand, runCli, signs } from "../../src/core/cli.js";
import { COMMANDS, containerCommand, type ContainerCall } from "./container.js";

const runtime = { env: "staging" as const, configPath: "/bundle/agent/.taskfast/config.json" };
const capture = (path: string) => readFileSync(join(import.meta.dirname, "../../test/fixtures/cli", path), "utf8");
const TASK = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const wallet = { keystore: '{"version":3}', password: "correct horse battery" };
const ARTIFACT = `.pi-state/artifacts/${TASK}/abc123/results.json`;

describe("COMMANDS", () => {
  const internal = ["artifact delete", "bid escrow-quote", "cast call", "cast rpc"];
  it("holds exactly every tool's command and policy's own", () => {
    const toolPaths = new Set(Object.entries(TOOLS).filter(([, tool]) => tool.kind !== "memory" && tool.kind !== "ask").map(([, tool]) => tool.command));
    expect([...COMMANDS].sort()).toEqual([...new Set([...toolPaths, ...internal])].sort());
  });
  it("is what each tool's arguments actually run", () => {
    for (const [name, tool] of Object.entries(TOOLS)) {
      if (tool.kind === "memory" || tool.kind === "ask") continue;
      const samples = SAMPLES[name];
      for (const input of Array.isArray(samples) ? samples : [samples]) expect(exactCommand(dispatched(tool, input as never)), name).toBe(tool.command);
    }
  });
});

describe("containerCommand", () => {
  function command(reply: (request: ContainerCall) => Promise<Response>, o: { ready?: () => Promise<boolean>; wallet?: typeof wallet | null; secrets?: null } = {}) {
    const sent: ContainerCall[] = [];
    let checks = 0;
    const run = containerCommand({
      secrets: () => o.secrets === null ? undefined : { config: '{"api_key":"k"}', ...(o.wallet === null ? {} : { wallet: o.wallet ?? wallet }) },
      ready: async () => { checks++; return o.ready ? o.ready() : true; },
      call: async (body) => { sent.push(body); return reply(body); },
    });
    return { sent, run, checks: () => checks };
  }
  const ok = async () => Response.json({ stdout: capture("task-bids.json"), stderr: "", exitCode: 0 });

  it("sends the env first, then the command, with the config and no wallet for a read", async () => {
    const { sent, run } = command(ok);
    const result = await run(runtime, ["task", "bids", "--", TASK]);
    expect(sent).toEqual([{ args: ["--env", "staging", "task", "bids", "--", TASK], config: '{"api_key":"k"}' }]);
    expect(result.outcome).toBe("ok");
    expect(result.data).toEqual(JSON.parse(capture("task-bids.json")).data);
  });
  it("AGENTS.md Cloudflare host: permits only the fixed chain ID and receipt RPCs", async () => {
    const { sent, run } = command(ok);
    const allowed = ["cast", "rpc", "--", "eth_chainId"];
    const receipt = ["cast", "rpc", "--", "eth_getTransactionReceipt", JSON.stringify([`0x${"cd".repeat(32)}`])];
    for (const args of [allowed, receipt]) expect(await run(runtime, args)).toHaveProperty("outcome", "ok");
    for (const args of [["cast", "rpc", "--", "eth_blockNumber"], [...allowed, "[]"], ["cast", "rpc", "--rpc-url=http://127.0.0.1:1", "--", "eth_chainId"]]) {
      expect(await run(runtime, args)).toHaveProperty("outcome", "failed");
    }
    expect(sent).toEqual([allowed, receipt].map((args) => ({ args: ["--env", "staging", ...args], config: '{"api_key":"k"}' })));
  });
  it("refuses before anything leaves when the secrets are not loaded", async () => {
    const { sent, run, checks } = command(ok, { secrets: null });
    const result = await run(runtime, ["task", "bids", "--", TASK]);
    expect(result).toEqual({ outcome: "failed", error: "config: the agent's secrets are not loaded", errorCode: "config" });
    expect(sent).toEqual([]);
    expect(checks()).toBe(0);
  });
  it("sends a write that does not sign without the wallet", async () => {
    const { sent, run } = command(ok);
    await run(runtime, ["bid", "create", "--price=10.00", "--", TASK]);
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]).sort()).toEqual(["args", "config"]);
  });
  it.each([["post", "--title=Edit"], ["escrow", "sign"], ["bond", "post"]])("sends the wallet only with a signing command: %s %s", async (...head) => {
    const { sent, run } = command(ok);
    await run(runtime, [...head, "--", TASK]);
    expect(sent[0]).toMatchObject({ keystore: wallet.keystore, password: wallet.password });
  });
  it("AGENTS.md sends only payout approval with the poster wallet instead of settle", async () => {
    const data = { task_id: TASK, action: "not_needed" };
    const { run, sent } = command(async ({ args }) => args[3] === "payout-approval"
      ? Response.json({ stdout: JSON.stringify({ ok: true, environment: "staging", dry_run: false, data }), stderr: "", exitCode: 0 })
      : ok());
    const args = ["escrow", "payout-approval", "--", TASK];
    expect(await run(runtime, args)).toEqual({ outcome: "ok", data });
    expect((await run(runtime, ["settle", "--", TASK])).outcome).toBe("failed");
    expect((await run(runtime, ["escrow", "payout-approval", "extra", "--", TASK])).outcome).toBe("failed");
    expect((await run(runtime, ["task", "bids", "--", TASK])).outcome).toBe("ok");
    expect(sent).toEqual([
      { args: ["--env", "staging", ...args], config: '{"api_key":"k"}', ...wallet },
      { args: ["--env", "staging", "task", "bids", "--", TASK], config: '{"api_key":"k"}' },
    ]);
    const withoutWallet = command(ok, { wallet: null });
    expect(await withoutWallet.run(runtime, args)).toEqual({ outcome: "failed", error: "keystore: the WALLET_KEYSTORE and WALLET_PASSWORD secrets are not set", errorCode: "keystore" });
    expect(withoutWallet.sent).toEqual([]);
    expect(withoutWallet.checks()).toBe(0);
  });
  it("sends the wallet with a bond stake dry run, which still decrypts the keystore", async () => {
    const { sent, run } = command(ok);
    await run(runtime, ["bond", "post", "--dry-run", "--", TASK]);
    expect(sent[0]).toMatchObject({ keystore: wallet.keystore, password: wallet.password });
  });
  it.each([["task", "submit", "--summary=x"], ["task", "remedy", "--summary=x"], ["task", "approve"]])("sends %s %s with the wallet, and without it when none is set", async (...head) => {
    const withWallet = command(ok);
    await withWallet.run(runtime, [...head, "--", TASK]);
    expect(withWallet.sent[0]).toMatchObject({ args: ["--env", runtime.env, ...head, "--", TASK], keystore: wallet.keystore, password: wallet.password });
    const bare = command(ok, { wallet: null });
    expect((await bare.run(runtime, [...head, "--", TASK])).outcome).toBe("ok");
    expect(bare.sent).toHaveLength(1);
    expect(Object.keys(bare.sent[0]).sort()).toEqual(["args", "config"]);
  });
  it("refuses a signing command before anything leaves the DO when no wallet is set", async () => {
    const { sent, run, checks } = command(ok, { wallet: null });
    expect(await run(runtime, ["bond", "post", "--", TASK])).toEqual({ outcome: "uncertain", error: "keystore: the WALLET_KEYSTORE and WALLET_PASSWORD secrets are not set", errorCode: "keystore" });
    expect([sent.length, checks()]).toEqual([0, 0]);
  });
  it.each(["submit", "remedy"])("ships only explicit bytes for %s, without reading a folder or parsing argv", async (kind) => {
    const { sent, run } = command(ok);
    const bytes = Buffer.from([0, 255, 1, 128, 10]);
    const path = artifacts([{ name: "out.txt", content: "the delivery" }], TASK)[0]!.path;
    await run(runtime, ["task", kind, "--summary=Done", `--artifact=${ARTIFACT}`, "--", TASK], [{ path, bytes }]);
    expect(run.bytesOnly).toBe(true);
    expect(sent[0].args).toContain(`--artifact=${ARTIFACT}`);
    expect(sent[0].files).toEqual([{ path, base64: bytes.toString("base64") }]);
    expect(Buffer.from(sent[0].files![0].base64, "base64")).toEqual(bytes);
  });
  it("ships a call body the Container's own validator accepts", async () => {
    const { sent, run } = command(ok);
    const path = artifacts([{ name: "out.txt", content: "the delivery" }], TASK)[0]!.path;
    const bytes = Buffer.from([0, 255, 1, 128, 10]);
    await run(runtime, ["task", "submit", "--summary=Done", `--artifact=${ARTIFACT}`, "--", TASK], [{ path, bytes }]);
    expect(valid(sent[0])).toBe(true);
    // The Container only takes the kit's own layout; a drifted path answers 400, which
    // the DO records as uncertain and never retries.
    expect(valid({ ...sent[0], files: [{ path: ".pi-state/artifacts/other/bytes.png", base64: bytes.toString("base64") }] })).toBe(false);
  });
  it("does not recover files from argv when no bytes were supplied", async () => {
    const { sent, run } = command(ok);
    await run(runtime, ["task", "submit", "--artifact=/no/such/file", "--", TASK]);
    expect(sent[0].files).toBeUndefined();
  });
  it("refuses a command the kit never sends", async () => {
    const { sent, run } = command(ok);
    expect((await run(runtime, ["webhook", "register"])).outcome).toBe("failed");
    expect((await run(runtime, ["config", "set", "environment", "prod"])).outcome).toBe("failed");
    expect(sent).toEqual([]);
  });
  it.each([
    ["answers not ready", async () => false],
    ["fails to start", async () => { throw new Error("Container failed to start"); }],
  ])("is a known refusal, with nothing sent, when the Container %s", async (_name, ready) => {
    const { sent, run } = command(ok, { ready });
    expect(await run(runtime, ["bid", "create", "--price=10.00", "--", TASK])).toEqual({ outcome: "failed", error: "unavailable: the CLI Container did not start", errorCode: "unavailable" });
    expect(sent).toEqual([]);
  });
  type Row = [args: string[], stdout: string, expected: object, end?: string, stderr?: string];
  async function bothHosts(rows: (failed: (args: string[], stderr?: string) => string) => Row[]) {
    const dir = mkdtempSync(join(tmpdir(), "agent-cli-"));
    const bin = join(dir, "taskfast");
    const failed = (args: string[], stderr = "") => `Command failed: ${bin} --env ${runtime.env} ${args.join(" ")}\n${stderr}`;
    vi.stubEnv("TASKFAST_BIN", bin);
    try {
      for (const [args, stdout, expected, end = "process.exitCode = 11", stderr = ""] of rows(failed)) {
        const row = `${args.join(" ")} | ${stdout} | ${stderr} | ${end}`;
        const { run } = command(async () => Response.json({ stdout, stderr, ...(end ? { failure: failed(args, stderr) } : {}) }));
        expect.soft(await run(runtime, args), `Cloudflare ${row}`).toEqual(expected);
        writeFileSync(bin, `#!${process.execPath}\nconst fs = require("node:fs");fs.writeSync(2, ${JSON.stringify(stderr)});fs.writeSync(1, ${JSON.stringify(stdout)});${end}\n`, { mode: 0o700 });
        expect.soft(await runCli({ env: runtime.env, configPath: join(dir, "config.json") }, args), `local ${row}`).toEqual(expected);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const envelope = (code: string, message: string, partial?: object) => JSON.stringify({ ok: false, error: { code, message, partial } });
  const submit = ["task", "submit", "--summary=Done", "--", TASK];
  const sample = ["bid", "create", "--price=1.00", "--sample=a.png", "--", TASK];
  it("AGENTS.md, Only a refusal is retried: an unfinished upload of a submit, a remedy or a bid sample is failed and not sent on both hosts", async () => {
    const handIn = { outcome: "failed", error: "upload_not_completed: upload did not finish", notSent: true };
    await bothHosts(() => [
      [submit, envelope("upload_not_completed", "upload did not finish"), handIn],
      [["task", "remedy", "--summary=Fixed", "--", TASK], envelope("upload_not_completed", "upload did not finish"), handIn],
      [sample, envelope("network", "sample upload did not finish"), { outcome: "failed", error: "network: sample upload did not finish", noSend: true, notSent: true }],
    ]);
  });
  it("AGENTS.md, Only a refusal is retried: both hosts give one answer, with the same text, for a reply that is not an unfinished upload", async () => {
    const hash = `0x${"ab".repeat(32)}`;
    await bothHosts((failed) => [
      [submit, envelope("network", "down"), { outcome: "uncertain", error: "network: down", noSend: true }],
      [submit, envelope("upload_not_completed", "upload did not finish", { signed_tx_hash: hash }), { outcome: "uncertain", error: "upload_not_completed: upload did not finish", sentTx: hash }],
      [sample, envelope("network", "boom; the bid may already exist"), { outcome: "uncertain", error: "network: boom; the bid may already exist", noSend: true }],
      [sample, "", { outcome: "uncertain", error: failed(sample) }, `process.kill(process.pid, "SIGKILL")`],
      [sample, "not json", { outcome: "uncertain", error: failed(sample) }],
      [submit, envelope("validation", "refused"), { outcome: "failed", error: "validation: refused", noSend: true }],
      [sample, envelope("validation", "refused"), { outcome: "failed", error: "validation: refused", noSend: true }],
      [submit, JSON.stringify({ ok: true, data: { id: "s1" } }), { outcome: "ok", data: { id: "s1" } }, ""],
    ]);
  });
  it("AGENTS.md, Only a refusal is retried: a reply with no CLI error code never releases a sample bid, a submit or a remedy on either host", async () => {
    const line = "warning: odd";
    const lookalike = "upload_not_completed: upload did not finish";
    const noCode = (message: string) => JSON.stringify({ ok: false, error: { message } });
    const held = (error: string) => ({ outcome: "uncertain", error });
    await bothHosts((failed) => [sample, submit, ["task", "remedy", "--summary=Fixed", "--", TASK]].flatMap((args): Row[] => [
      ...["", "not json"].flatMap((stdout) => [0, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 70].map((exit): Row =>
        [args, stdout, held(exit ? failed(args, line) : line), exit ? `process.exitCode = ${exit}` : "", line])),
      [args, "", held("taskfast gave no readable result"), ""],
      [args, "", held(lookalike), "", lookalike],
      [args, noCode(line), held(line), ""],
      [args, noCode(line), held(line)],
      [args, noCode(lookalike), held(lookalike)],
      [args, envelope("warning", "odd"), held(line)],
      [args, '{"ok":false,"error":{"code":"network"', held(failed(args, line)), `process.kill(process.pid, "SIGKILL")`, line],
    ]));
  }, 60_000);
  it("AGENTS.md, Only a refusal is retried: a sample bid is released for an upload error with a CLI code, also beside a warning line, on both hosts", async () => {
    const placed = ["network", "server", "decode", "cancelled_refund_not_requested"];
    await bothHosts(() => [...placed, "handed_in_clock_not_started", "approved_payout_not_signed", "upload_not_completed"].map((code): Row => [
      sample, envelope(code, "sample upload did not finish"),
      { outcome: "failed", error: `${code}: sample upload did not finish`, notSent: true, ...(placed.includes(code) ? { noSend: true } : {}), ...(code === "cancelled_refund_not_requested" ? { errorCode: code } : {}) },
      "process.exitCode = 6", "warning: odd",
    ]));
  }, 60_000);
  it("AGENTS.md, Only a refusal is retried: a bond post refused before the Container runs is uncertain, and a post is failed", async () => {
    const refusals: Array<[Parameters<typeof command>[1], object, string, ...string[]]> = [
      [{ secrets: null }, { errorCode: "config" }, "config: the agent's secrets are not loaded"],
      [{ wallet: null }, { errorCode: "keystore" }, "keystore: the WALLET_KEYSTORE and WALLET_PASSWORD secrets are not set"],
      [{ ready: async () => false }, { errorCode: "unavailable" }, "unavailable: the CLI Container did not start"],
      [{}, {}, "unsupported: invalid command header", "extra"],
    ];
    for (const [options, code, error, ...extra] of refusals) {
      for (const [outcome, ...head] of [["uncertain", "bond", "post"], ["failed", "post"]]) {
        const { sent, run } = command(ok, options);
        expect(await run(runtime, [...head, ...extra, "--", TASK]), error).toEqual({ outcome, error, ...code });
        expect(sent).toEqual([]);
      }
    }
  });
  it("AGENTS.md, Only a refusal is retried: both hosts give the same settled codes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-cli-"));
    const bin = join(dir, "taskfast");
    vi.stubEnv("TASKFAST_BIN", bin);
    const claim = ["task", "claim", "--", TASK];
    const cancel = ["task", "cancel", "--", TASK];
    const rows: Array<[args: string[], localArgs: string[], stdout: string, expected: object]> = [
      [claim, claim, capture("gh70/claim-bond-pending.json"), { outcome: "failed", error: "validation: validation [bond_pending]: claim refused: bond_pending", noSend: true, serverCode: "bond_pending" }],
      [cancel, ["task", "cancel", "--receipt-timeout=300s", "--", TASK], envelope("cancelled_refund_not_requested", "refund not requested"), { outcome: "uncertain", error: "cancelled_refund_not_requested: refund not requested", noSend: true, errorCode: "cancelled_refund_not_requested" }],
      [claim, claim, envelope("network", "down"), { outcome: "uncertain", error: "network: down", noSend: true }],
    ];
    try {
      for (const [args, localArgs, stdout, expected] of rows) {
        const { sent, run } = command(async () => Response.json({ stdout, stderr: "", failure: "exit 7" }));
        expect(await run(runtime, args), stdout).toEqual(expected);
        expect(sent).toEqual([{ args: ["--env", "staging", ...args], config: '{"api_key":"k"}', ...(signs(args) ? wallet : {}) }]);
        const argv = JSON.stringify(JSON.stringify(["--env", "staging", ...localArgs]));
        writeFileSync(bin, `#!${process.execPath}\nif (JSON.stringify(process.argv.slice(2)) !== ${argv}) process.exit(99);process.stdout.write(${JSON.stringify(stdout)});process.exitCode = 7;\n`, { mode: 0o700 });
        expect(await runCli({ env: runtime.env, configPath: join(dir, "config.json") }, args), stdout).toEqual(expected);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
    const { sent, run, checks } = command(ok, { wallet: null });
    expect(await run(runtime, ["escrow", "payout-approval", "--", TASK])).toEqual({ outcome: "failed", error: "keystore: the WALLET_KEYSTORE and WALLET_PASSWORD secrets are not set", errorCode: "keystore" });
    expect([sent.length, checks()]).toEqual([0, 0]);
  }, 60_000);
  it("keeps a captured refusal a known refusal", async () => {
    const { sent, run } = command(async () => Response.json({ stdout: capture("gh70/claim-bond-pending.json"), stderr: "", failure: "exit 7" }));
    const result = await run(runtime, ["task", "claim", "--", TASK]);
    expect(sent).toHaveLength(1);
    expect(result.outcome).toBe("failed");
    expect(result.error).toMatch(/^validation: /);
  });
  it.each([
    [["me", "unexpected"]],
    [["task", "bids", "extra", "--", TASK]],
    [["cast", "call", "x"]],
    [["wallet", "balance", "me"]],
  ])("refuses %j, whose leading words are not exactly one command", async (args) => {
    const { sent, run, checks } = command(ok);
    const result = await run(runtime, args);
    expect(result.outcome).toBe("failed");
    expect(result.error).toBe("unsupported: invalid command header");
    expect(sent).toEqual([]);
    expect(checks()).toBe(0);
  });
  it("dispatches the bond token's decimals read, without the wallet", async () => {
    const { sent, run } = command(async () => Response.json({ stdout: capture("gh70/cast-decimals.json"), stderr: "" }));
    const result = await run(runtime, ["cast", "call", "--", "0x20c0000000000000000000000000000000000000", "decimals()(uint8)"]);
    expect(result.outcome).toBe("ok");
    expect(sent).toHaveLength(1);
    expect(Object.keys(sent[0]!).sort()).toEqual(["args", "config"]);
  });
  it("prices bond_post end to end: the dry run quote with the wallet, then the decimals without it", async () => {
    const { sent, run } = command(async () => Response.json({ stdout: capture(sent.at(-1)!.args.includes("cast") ? "gh70/cast-decimals.json" : "gh70/bond-dry-run.json"), stderr: "" }));
    const stake = TOOLS.bond_post!;
    expect(await amountOf(stake.amount as "bondStake", { task_id: TASK }, (args) => run(runtime, args))).toBe(2.5);
    expect(sent.map((call) => call.args.slice(2, 4).join(" "))).toEqual(["bond post", "cast call"]);
    expect(sent.map((call) => call.keystore !== undefined)).toEqual([true, false]);
  });
  it.each([
    ["the request fails after the health check", async () => { throw new Error("connection reset"); }],
    ["the Container answers 500", async () => new Response("boom", { status: 500 })],
    ["the reply is not JSON", async () => new Response("<html>", { status: 200 })],
    ["the CLI cannot reach the server", async () => Response.json({ stdout: '{"ok":false,"error":{"code":"network","message":"down"}}', stderr: "", failure: "exit 6" })],
    ["the CLI prints nothing", async () => Response.json({ stdout: "", stderr: "killed", failure: "timeout" })],
  ])("is uncertain when %s", async (_name, reply) => {
    const { run } = command(reply);
    expect((await run(runtime, ["bid", "create", "--price=10.00", "--", TASK])).outcome).toBe("uncertain");
  });
});

describe("the Container's command time limit", () => {
  it("gives task submit and task remedy 600 s and every other command 120 s", () => {
    expect(timeoutFor(["--env", "staging", "task", "submit", "--summary=x", "--", TASK])).toBe(600_000);
    expect(timeoutFor(["--env", "staging", "task", "remedy", "--", TASK])).toBe(600_000);
    expect(timeoutFor(["--env", "staging", "task", "approve", "--", TASK])).toBe(120_000);
    expect(timeoutFor(["--env", "staging", "bid", "create", "--", TASK])).toBe(120_000);
  expect(timeoutFor(["--env", "staging", "task", "cancel", "--", TASK])).toBe(600_000);
  expect(timeoutFor(["--env", "staging", "escrow", "refund", "--", TASK])).toBe(600_000);
    expect(timeoutFor(["task", "submit"])).toBe(600_000);
  });
});

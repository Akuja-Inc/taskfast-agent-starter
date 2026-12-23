import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run, timeoutFor, valid } from "../cloudflare/cli/server.mjs";
import { containerCommand, type ContainerCall } from "../cloudflare/src/container.js";
import { cliOutcome, commandTimeout, runCli } from "../src/core/cli.js";
import { TOOLS } from "../src/core/tools.js";

const task = "11111111-1111-4111-8111-111111111111";
const wallet = { keystore: "{\"version\":3}", password: "pw" };
const config = "{}";
const runtime = { env: "staging" as const, configPath: "/bundle/agent/.taskfast/config.json" };

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});

function container(withWallet: boolean) {
  const sent: ContainerCall[] = [];
  const command = containerCommand({
    ready: async () => true,
    secrets: () => ({ config, ...(withWallet ? { wallet } : {}) }),
    call: async (body) => { sent.push(body); return Response.json({ stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" }); },
  });
  return { sent, command };
}

it("Container (AGENTS.md, Only the commands signs() names get the wallet): sends task cancel and escrow refund with the wallet, and without one sends only the cancel", async () => {
  const cancel = TOOLS.task_cancel!.args({ task_id: task });
  const refund = TOOLS.escrow_refund!.args({ task_id: task, attempt: 1 });
  const signed = container(true);
  expect((await signed.command(runtime, cancel)).outcome).toBe("ok");
  expect((await signed.command(runtime, refund)).outcome).toBe("ok");
  expect(signed.sent).toEqual([
    { args: ["--env", "staging", "task", "cancel", "--", task], config, ...wallet },
    { args: ["--env", "staging", "escrow", "refund", "--", task], config, ...wallet },
  ]);
  expect(signed.sent.map((body) => valid(body))).toEqual([true, true]);

  const bare = container(false);
  expect((await bare.command(runtime, cancel)).outcome).toBe("ok");
  expect(await bare.command(runtime, refund)).toMatchObject({ outcome: "failed", error: expect.stringMatching(/^keystore:/) });
  expect(bare.sent).toEqual([{ args: ["--env", "staging", "task", "cancel", "--", task], config }]);
});

describe("AGENTS.md, One CLI child per command: only PATH, HOME and TASKFAST_CONFIG in its environment", () => {
  it("cancels an unfunded task on a host with no wallet password file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cancel-refund-"));
    dirs.push(dir);
    const bin = join(dir, "taskfast");
    writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ok:true,data:{args:process.argv.slice(2),environmentNames:Object.keys(process.env).sort(),refund:{action:"refund_not_pending"}}}));\n`, { mode: 0o700 });
    vi.stubEnv("TASKFAST_BIN", bin);
    vi.stubEnv("TASKFAST_WALLET_PASSWORD", "not-a-real-password");
    const result = await runCli({ env: "local", configPath: join(dir, "config.json") }, TOOLS.task_cancel!.args({ task_id: task }));
    expect(result).toEqual({ outcome: "ok", data: { args: ["--env", "local", "task", "cancel", "--receipt-timeout=300s", "--", task], environmentNames: ["HOME", "PATH", "TASKFAST_CONFIG"], refund: { action: "refund_not_pending" } } });
  });
});

describe("the CLI reports an unconfirmed refund before its parent kills it", () => {
  const hash = `0x${"ab".repeat(32)}`;
  const slow = (parentMs: string) => `#!${process.execPath}
const bound = Number(/^--receipt-timeout=(\\d+)s$/.exec(process.argv.find((arg) => arg.startsWith("--receipt-timeout=")) ?? "")?.[1]) * 1000;
if (!(bound > 0 && bound < ${parentMs})) setTimeout(() => {}, 60_000);
else setTimeout(() => {
  process.stdout.write(JSON.stringify({ ok: false, error: { code: "server", message: "receipt not observed", partial: { operation: "refund", signed_tx_hash: "${hash}" } } }));
  process.exit(4);
}, Math.min(bound, 200));
`;
  function stub(parentMs: number) {
    const dir = mkdtempSync(join(tmpdir(), "cancel-refund-"));
    dirs.push(dir);
    const bin = join(dir, "taskfast");
    writeFileSync(bin, slow(String(parentMs)), { mode: 0o700 });
    return { dir, bin };
  }
  const commands = () => [TOOLS.task_cancel!.args({ task_id: task }), TOOLS.escrow_refund!.args({ task_id: task, attempt: 1 })];

  it("on the local host, for task cancel and escrow refund", async () => {
    for (const args of commands()) {
      const { dir, bin } = stub(commandTimeout(args));
      vi.stubEnv("TASKFAST_BIN", bin);
      expect(await runCli({ env: "local", configPath: join(dir, "config.json") }, args)).toMatchObject({ outcome: "uncertain", sentTx: hash, sentStep: "request" });
    }
  });

  it("in the Container, for task cancel and escrow refund", async () => {
    for (const args of commands()) {
      const argv = ["--env", "staging", ...args];
      const { bin } = stub(timeoutFor(argv));
      const reply = await run({ args: argv, config }, bin);
      expect(cliOutcome(reply.stdout, reply.failure)).toMatchObject({ outcome: "uncertain", sentTx: hash });
    }
  });
});

describe("AGENTS.md, Only a refusal is retried: a refund transaction that was sent and reverted is told apart from one that was never sent", () => {
  const capture = (name: string) => readFileSync(join(import.meta.dirname, "fixtures", "cli", "gh1002", `${name}.json`), "utf8");
  const commands = [
    ["reverted-refund", "request", 4, TOOLS.escrow_refund!.args({ task_id: task, attempt: 1 })],
    ["reverted-execute-refund", "execute", 4, TOOLS.escrow_refund!.args({ task_id: task, attempt: 1 })],
    ["reverted-cancel", "request", 10, TOOLS.task_cancel!.args({ task_id: task })],
  ] as const;

  it.each(commands)("%s through both adapters: names the hash and step and never claims nothing was sent", async (name, step, code, args) => {
    const stdout = capture(name);
    const sent = /tx (0x[0-9a-f]{64}) reverted/.exec(stdout)![1]!;
    const dir = mkdtempSync(join(tmpdir(), "cancel-refund-"));
    dirs.push(dir);
    const bin = join(dir, "taskfast");
    writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(stdout)});process.exitCode=${code};\n`, { mode: 0o700 });
    vi.stubEnv("TASKFAST_BIN", bin);
    const local = await runCli({ env: "local", configPath: join(dir, "config.json") }, args);
    const contained = await containerCommand({ ready: async () => true, secrets: () => ({ config, wallet }), call: async () => Response.json({ stdout, stderr: "", failure: `exit ${code}` }) })(runtime, args);
    for (const result of [local, contained]) {
      expect(result).toMatchObject({ outcome: "uncertain", reverted: { tx: sent, step } });
      expect(result.noSend).toBeUndefined();
    }
  });

  it.each([
    ["a revert in another form", "server", "server: the transaction reverted on-chain"],
    ["a code the kit does not know", "quantum", "quantum: flux"],
    ["an unconfirmed send with no hash", "cancelled_refund_not_requested", "the refund request is UNCONFIRMED"],
  ])("claims no missing send for %s", (_name, code, message) => {
    const result = cliOutcome(JSON.stringify({ ok: false, error: { code, message } }), "exit 1");
    expect(result.outcome).toBe("uncertain");
    expect(result.noSend).toBeUndefined();
    expect(result).not.toHaveProperty("reverted");
  });

  it.each(["server: chain read `getEscrow` failed: timeout", "server: refund broadcast failed: execution reverted"])("still knows nothing was sent for %s", (message) => {
    expect(cliOutcome(JSON.stringify({ ok: false, error: { code: "server", message } }), "exit 4")).toMatchObject({ noSend: true });
  });
});

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { valid } from "../cloudflare/cli/server.mjs";
import { containerCommand, type ContainerCall } from "../cloudflare/src/container.js";
import { runCli } from "../src/core/cli.js";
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

  const receipt = ["cast", "rpc", "--", "eth_getTransactionReceipt", JSON.stringify([`0x${"cd".repeat(32)}`])];
  const read = container(true);
  expect((await read.command(runtime, receipt)).outcome).toBe("ok");
  expect(read.sent).toEqual([{ args: ["--env", "staging", ...receipt], config }]);
  expect(valid(read.sent[0])).toBe(true);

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
    expect(result).toEqual({ outcome: "ok", data: { args: ["--env", "local", "task", "cancel", "--", task], environmentNames: ["HOME", "PATH", "TASKFAST_CONFIG"], refund: { action: "refund_not_pending" } } });
  });
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { valid } from "../cloudflare/cli/server.mjs";
import { containerCommand, type ContainerCall } from "../cloudflare/src/container.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "../src/core/agent.js";
import { cliOutcome, runCli, type CliResult, type Command } from "../src/core/cli.js";
import { skillsPrompt } from "../src/core/skills.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { TOOLS } from "../src/core/tools.js";
import { parityProblems, parseSurface } from "./cli-parity.js";
import { example } from "./example.js";

const task = "11111111-1111-4111-8111-111111111111";
const bid = "22222222-2222-4222-8222-222222222222";
const hash = `0x${"ab".repeat(32)}`;
const post = { title: "Edit the guide", description: "Copy edit the short guide.", budget: "10.00", pickup_deadline_hours: 24 };
const dirs: string[] = [];
const unexpected: unknown[] = [];
const opened: MarketplaceAgent[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(opened.splice(0).map((agent) => agent.close()));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  // The code under test catches a thrown error, so a fake records instead and every case checks here.
  expect(unexpected.splice(0)).toEqual([]);
});

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "fee-retry-"));
  dirs.push(dir);
  return dir;
}
function stubCli(script: string) {
  const dir = folder();
  const bin = join(dir, "taskfast");
  writeFileSync(bin, `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
  vi.stubEnv("TASKFAST_BIN", bin);
  return { env: "local" as const, configPath: join(dir, "config.json"), walletPasswordFile: join(dir, "wallet.pw") };
}
const refusal = (code: string, extra: object = {}) => cliOutcome(JSON.stringify({ ok: false, error: { code, message: "refused", ...extra } }), "exit 1");
const sentFee = { partial: { operation: "fee_transfer", state: "voucher_submit_failed", signed_tx_hash: hash } };
const accepted: CliResult = { outcome: "ok", data: { accepted: true } };

const ok = (data: NonNullable<CliResult["data"]>): CliResult => ({ outcome: "ok", data });
const retryFee = ["fee", "retry", "--", task];
const signEscrow = ["escrow", "sign", "--", bid];
const me = ["me"];
const config = ["platform", "config"];
const bids = ["task", "bids", "--limit=100", "--", task];
// The tool reply for a write whose earlier outcome is unknown.
const held = { skipped: "outcome unknown; read the current state", at: expect.any(String) };
const posting = (title: string) => ["post", `--title=${title}`, `--description=${post.description}`, `--budget=${post.budget}`, `--pickup-deadline-hours=${post.pickup_deadline_hours}`, "--yes"];

// Answers only the whole requests the kit may send: runtime, argv and no files. Each case compares
// `requests` with its own list, so an answered read that the case does not expect fails it too.
function marketplace(writable: string[][], answer: (args: string[]) => CliResult | Promise<CliResult> = () => accepted, dir = folder()) {
  const reads: [string[], CliResult][] = [
    [me, ok({ profile: { id: "33333333-3333-4333-8333-333333333333" } })],
    [config, ok({ config: { submission_fee: "3.00" } })],
    [bids, ok({ bids: [{ id: bid, price: "2.00" }] })],
  ];
  const requests: string[][] = [];
  const command: Command = async (runtime, args, files): Promise<CliResult> => {
    const request = JSON.stringify([runtime, args, files ?? null]);
    const is = (argv: string[]) => request === JSON.stringify([{ env: "staging", configPath: join(dir, "config.json") }, argv, null]);
    const read = reads.find(([argv]) => is(argv));
    if (!read && !writable.some(is)) {
      unexpected.push({ runtime, args, files });
      return { outcome: "failed", error: "validation: unexpected request" };
    }
    requests.push(args);
    return read ? read[1] : answer(args);
  };
  return { dir, requests, command };
}
async function open({ command, dir }: ReturnType<typeof marketplace>) {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test", limits: { dailyUsd: 20, perJobUsd: 4 } };
  const agent = await openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), spec, runtime: { env: "staging", configPath: join(dir, "config.json") }, models, command });
  opened.push(agent);
  const replies = async () => (await agent.transcript(100)).flatMap((message) => message.role === "toolResult" ? message.content.flatMap((part) => part.type === "text" ? [JSON.parse(part.text) as unknown] : []) : []);
  // Submits the call itself: a check-in does not open while an earlier one waits on its owner.
  const call = async (name: string, input: Record<string, string | number>) => {
    const before = (await replies()).length;
    faux.setResponses([fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" }), fauxAssistantMessage("Done")]);
    await agent.conversation.submit({ type: "input", content: `Call ${name}.` }, BACKGROUND_CONTEXT);
    await agent.waitForIdle();
    return (await replies()).slice(before);
  };
  const action = async (key: string) => (await agent.status()).actions[key];
  const spent = async () => Object.values((await agent.status()).spend).reduce((sum, amount) => sum + amount, 0);
  return { agent, dir, call, action, spent };
}

it("tool text (server contract, submission_fee_status): tells the model to wait while a submission fee confirms, in post_task and in task_retry_fee", () => {
  for (const name of ["post_task", "task_retry_fee"]) {
    const text = TOOLS[name]!.description;
    expect(text, name).toContain("pending_confirmation");
    expect(text, name).toMatch(/\bwait\b/i);
    expect(text, name).toMatch(/do not cancel/i);
  }
  const retry = TOOLS.task_retry_fee!.description;
  expect(retry).toContain("submission_fee_status failed and next_action retry_submission_fee");
  expect(retry).toContain("retry_not_needed");
  expect(retry).toContain("fee_executed_unmatched");
});

it("wallet (AGENTS.md, One table says what a tool runs and whether it signs): passes the unlock file to fee retry before the operand delimiter, as it does for post", async () => {
  const runtime = stubCli("process.stdout.write(JSON.stringify({ok:true,data:{args:process.argv.slice(2)}}));");
  const unlock = `--wallet-password-file=${runtime.walletPasswordFile}`;
  const retry = await runCli(runtime, TOOLS.task_retry_fee!.args({ task_id: task }));
  expect(retry.data).toEqual({ args: ["--env", "local", "fee", "retry", unlock, "--", task] });
  const posted = await runCli(runtime, TOOLS.post_task!.args(post));
  expect((posted.data as { args: string[] }).args).toContain(unlock);
});

it("ledger (AGENTS.md, Only a refusal is retried): releases the fee and allows a later retry when the server refuses before anything is signed", async () => {
  const answers = [refusal("validation", { message: "validation [retry_not_needed]" }), accepted];
  const market = marketplace([retryFee], () => answers.shift()!);
  const kit = await open(market);
  await kit.call("task_retry_fee", { task_id: task });
  expect(await kit.action(`retry-fee:${task}`)).toMatchObject({ status: "failed" });
  expect(await kit.spent()).toBe(0);
  await kit.call("task_retry_fee", { task_id: task });
  expect(market.requests).toEqual([me, config, retryFee, config, retryFee]);
  expect(await kit.action(`retry-fee:${task}`)).toMatchObject({ status: "done" });
  expect(await kit.spent()).toBe(3);
});

it("ledger (AGENTS.md, Only a refusal is retried): keeps a fee retry uncertain, spent and never repeated when the refusal reports a sent fee transfer, across a reopen", async () => {
  for (const code of ["validation", "rate_limited"]) {
    const market = marketplace([retryFee], () => refusal(code, sentFee));
    const kit = await open(market);
    await kit.call("task_retry_fee", { task_id: task });
    expect(await kit.action(`retry-fee:${task}`), code).toMatchObject({ status: "uncertain", amount: 3 });
    expect(await kit.spent(), code).toBe(3);
    await kit.agent.close();
    const reopened = await open(market);
    expect(await reopened.call("task_retry_fee", { task_id: task }), code).toEqual([held]);
    expect(market.requests, code).toEqual([me, config, retryFee, me]);
    expect(await reopened.action(`retry-fee:${task}`), code).toMatchObject({ status: "uncertain", amount: 3 });
    expect(await reopened.spent(), code).toBe(3);
  }
});

it("ledger (AGENTS.md, Only a refusal is retried): retries a task whose stored retry-fee action failed with usage, once, after a reopen", async () => {
  const before = marketplace([retryFee], () => refusal("usage"));
  const kit = await open(before);
  await kit.call("task_retry_fee", { task_id: task });
  expect(await kit.action(`retry-fee:${task}`)).toMatchObject({ status: "failed" });
  await kit.agent.close();
  const after = marketplace([retryFee], () => accepted, before.dir);
  const reopened = await open(after);
  await reopened.call("task_retry_fee", { task_id: task });
  await reopened.call("task_retry_fee", { task_id: task });
  expect(before.requests).toEqual([me, config, retryFee]);
  expect(after.requests).toEqual([me, config, retryFee]);
  expect(await reopened.action(`retry-fee:${task}`)).toMatchObject({ status: "done" });
  expect(await reopened.spent()).toBe(3);
});

it("ledger (AGENTS.md, Only a refusal is retried): keeps a post uncertain and spent when its refusal reports a sent fee transfer, and still retries one that reports none", async () => {
  const other = { ...post, title: "Edit the other guide" };
  const market = marketplace([posting(post.title), posting(other.title)], (args) => args.includes(`--title=${post.title}`) ? refusal("validation", sentFee) : refusal("validation"));
  const kit = await open(market);
  await kit.call("post_task", post);
  await kit.call("post_task", post);
  expect(market.requests).toEqual([me, config, posting(post.title)]);
  expect(Object.values((await kit.agent.status()).actions)).toMatchObject([{ status: "uncertain", amount: 3 }]);
  expect(await kit.spent()).toBe(3);
  await kit.call("post_task", other);
  expect(await kit.spent()).toBe(3);
  await kit.call("post_task", other);
  expect(market.requests).toEqual([me, config, posting(post.title), config, posting(other.title), config, posting(other.title)]);
});

it("Container (AGENTS.md, Only the commands signs() names get the wallet): sends fee retry with the wallet, and refuses it before sending when no wallet is set", async () => {
  const wallet = { keystore: "{\"version\":3}", password: "correct horse battery" };
  const sent: ContainerCall[] = [];
  const request: ContainerCall = { args: ["--env", "staging", "fee", "retry", "--", task], config: "{}", ...wallet };
  const container = (withWallet: boolean) => containerCommand({
    secrets: () => ({ config: "{}", ...(withWallet ? { wallet } : {}) }),
    ready: async () => true,
    call: async (body) => {
      sent.push(body);
      // The whole body: another config or any file is refused.
      if (!isDeepStrictEqual(body, request)) {
        unexpected.push(body);
        return new Response(null, { status: 400 });
      }
      return Response.json({ stdout: JSON.stringify({ ok: true, data: {} }), stderr: "" });
    },
  });
  const runtime = { env: "staging" as const, configPath: "/bundle/agent/.taskfast/config.json" };
  const args = TOOLS.task_retry_fee!.args({ task_id: task });
  expect((await container(true)(runtime, args)).outcome).toBe("ok");
  expect(sent).toEqual([request]);
  expect(valid(sent[0])).toBe(true);
  const refused = await container(false)(runtime, args);
  expect(refused).toMatchObject({ outcome: "failed", error: expect.stringMatching(/^keystore:/) });
  expect(sent).toHaveLength(1);
});

it("skills (AGENTS.md, One table says what a tool runs): maps taskfast fee retry to task_retry_fee in the prompt and calls task retry-fee unsupported", () => {
  const prompt = skillsPrompt([]);
  expect(prompt).toContain("`taskfast fee retry` is task_retry_fee");
  const unsupported = prompt.split("\n").find((line) => line.startsWith("No tool runs "))!.split(". ")[0]!;
  expect(unsupported).toContain("`taskfast task retry-fee`");
  expect(unsupported).not.toContain("`taskfast fee retry`");
  const capture: { help: Record<string, string> } = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "cli", "surface.json"), "utf8"));
  expect(parityProblems(TOOLS, parseSurface(capture.help))).toEqual([]);
});

it("ledger (AGENTS.md, Only a refusal is retried): keeps a fee retry stopped by the command timeout spent and never sends it again, across a reopen", async () => {
  const sends = join(folder(), "sends");
  // Records the send, then stays silent for a minute. The command timeout stops it with SIGTERM,
  // which the child records before it dies of it.
  const runtime = stubCli(`const record = (line) => require("node:fs").appendFileSync(${JSON.stringify(sends)}, line + "\\n");
process.once("SIGTERM", () => { record("timed out"); process.kill(process.pid, "SIGTERM"); });
record("sent");
setTimeout(() => process.stdout.write('{"ok":true,"data":{}}'), 60000);`);
  // Long enough for a slow Node start to reach the send.
  const market = marketplace([retryFee], (args) => runCli(runtime, args, [], 5000));
  const kit = await open(market);
  await kit.call("task_retry_fee", { task_id: task });
  expect(readFileSync(sends, "utf8")).toBe("sent\ntimed out\n");
  expect(await kit.action(`retry-fee:${task}`)).toMatchObject({ status: "uncertain", amount: 3 });
  expect(await kit.spent()).toBe(3);
  await kit.agent.close();
  const reopened = await open(market);
  expect(await reopened.call("task_retry_fee", { task_id: task })).toEqual([held]);
  expect(market.requests).toEqual([me, config, retryFee, me]);
  expect(readFileSync(sends, "utf8")).toBe("sent\ntimed out\n");
  expect(await reopened.action(`retry-fee:${task}`)).toMatchObject({ status: "uncertain", amount: 3 });
  expect(await reopened.spent()).toBe(3);
}, 30_000);

it("ledger (AGENTS.md, Only a refusal is retried): still retries an escrow_sign whose refusal reports only a token approval", async () => {
  const answers = [refusal("validation", { partial: { operation: "token_approval", state: "open_not_sent", signed_tx_hash: hash } }), accepted];
  const market = marketplace([signEscrow], () => answers.shift()!);
  const kit = await open(market);
  const input = { task_id: task, bid_id: bid };
  await kit.call("escrow_sign", input);
  expect(await kit.action(`escrow:${bid}`)).toMatchObject({ status: "failed" });
  expect(await kit.spent()).toBe(0);
  await kit.call("escrow_sign", input);
  expect(market.requests).toEqual([me, bids, signEscrow, bids, signEscrow]);
  expect(await kit.action(`escrow:${bid}`)).toMatchObject({ status: "done" });
  expect(await kit.spent()).toBe(2);
});

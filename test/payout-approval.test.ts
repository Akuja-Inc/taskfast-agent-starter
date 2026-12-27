import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, type TaskId } from "@earendil-works/pi-durable";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { containerCommand, type ContainerCall } from "../cloudflare/src/container.js";
import { run as runContainerChild } from "../cloudflare/cli/server.mjs";
import { cliOutcome, runCli, type Command } from "../src/core/cli.js";
import { marketplacePolicy } from "../src/core/policy.js";
import { openAgentStorage } from "../src/core/storage.js";
import { prepare } from "../src/core/tools.js";
import type { Env, Json } from "../src/core/types.js";

const T = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const args = ["escrow", "payout-approval", "--", T];
const fields = { task_id: T, escrow_id: `0x${"ab".repeat(32)}`, from: `0x${"12".repeat(20)}`, deadline: 1800129600 };
const recorded = { ...fields, action: "payout_approval_recorded" };
const ok = (data: unknown, dry_run = false) => JSON.stringify({ ok: true, environment: "local", dry_run, data });
const error = (code: string, message: string, delay?: unknown) => JSON.stringify({ ok: false, environment: "local", dry_run: false, error: { code, message, retry_after_seconds: delay } });
const captured = (name: string) => readFileSync(join(import.meta.dirname, "fixtures/cli/gh1047", name), "utf8");
const check = `Call task_get with task_id ${T} and check task.settlement.payment_status. Only disbursed confirms payment. If pending, wait. Report settled without disbursed or a persistently missing or conflicting payment status to the operator.`;
const absent = { action: "not_needed", task_id: T, note: `No new payout approval was saved. ${check}` };
const failed = (note: string) => ({ failed: "The CLI refused to record the payout approval.", note });
const unknown = {
  uncertain: "The CLI did not give a verifiable payout approval result.",
  note: `Could not confirm whether the payout approval was saved. Do not repeat this call. Wait for a fresh approval request before trying again. ${check} If task_get fails, ask the operator to check connectivity.`,
};

type Reply = [stdout: string, exit?: number] | Error;
async function exercise(...replies: Reply[]): Promise<Json[]> {
  return (await runReplies(replies)).results;
}

async function runReplies(replies: Reply[], repeatLast = false) {
  const dir = mkdtempSync(join(tmpdir(), "payout-approval-"));
  const runtime = { env: "local" as const, configPath: join(dir, "config.json") };
  const harness = await Harness.open(await openAgentStorage(join(dir, "state.sqlite")), { models: createModels(), registry: createRegistry() }, context);
  const calls: string[][] = [];
  const unexpected: unknown[] = [];
  const command: Command = async (rt, actual, files) => {
    calls.push(actual);
    const next = replies[calls.length - 2];
    if (rt !== runtime || files !== undefined || JSON.stringify(actual) !== JSON.stringify(calls.length === 1 ? ["me"] : args) || (calls.length > 1 && !next)) {
      unexpected.push({ rt, actual, files });
      throw new Error("Unexpected CLI request");
    }
    if (calls.length === 1) return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
    if (next instanceof Error) throw next;
    return cliOutcome(next![0], next![1] === undefined ? undefined : `exit ${next![1]}`, "", { env: rt.env, args: actual, exitCode: next![1] ?? 0 });
  };
  try {
    const conversation = await harness.root(context);
    const policy = marketplacePolicy({ conversation, read: harness, command, runtime });
    await policy.initialize();
    const results: Json[] = [];
    const execute = (id: number) => policy.execute({
      tool: "escrow_payout_approval", input: { task_id: T }, conversation: conversation.id, taskId: id as TaskId,
      commit: (change) => conversation.commit(change, context),
    });
    for (const [index] of replies.entries()) results.push(await execute(index + 1));
    if (repeatLast) results.push(await execute(replies.length));
    expect(unexpected).toEqual([]);
    expect(calls).toEqual([["me"], ...replies.map(() => args)]);
    const { actions } = await policy.snapshot();
    const statuses = replies.map((_, index) => actions[`payout-approval:${T}:${index + 1}`]?.status);
    return { results, statuses };
  } finally {
    await harness.close(context);
    rmSync(dir, { recursive: true, force: true });
  }
}

const validation = (label: string, message = "refused"): Reply => [error("validation", `validation [${label}]: ${message}`), 7];

it("AGENTS.md payout approval is not payment: an incomplete CLI envelope never closes the action as done or failed", async () => {
  const success = JSON.parse(ok(recorded));
  const refusal = JSON.parse(error("validation", "validation [task_not_approved]: refused"));
  const broken: Reply[] = [
    [JSON.stringify({ ...success, dry_run: undefined })],
    [JSON.stringify({ ...success, dry_run: "false" })],
    [JSON.stringify({ ...success, error: refusal.error })],
    [JSON.stringify({ ...success, error: null })],
    [JSON.stringify({ ...success, data: { ...recorded, task_id: "11111111-1111-4111-8111-111111111111" } })],
    [JSON.stringify(success), 7],
    [JSON.stringify({ ...refusal, ok: undefined }), 7],
    [JSON.stringify({ ...refusal, ok: "false" }), 7],
    [JSON.stringify({ ...refusal, error: undefined }), 7],
    [JSON.stringify({ ...refusal, error: { ...refusal.error, message: undefined } }), 7],
  ];
  const { results, statuses } = await runReplies([[JSON.stringify(success)], [JSON.stringify(refusal), 7], ...broken]);
  expect(results).toEqual([
    { ...recorded, note: `Payout approval saved. No funds moved in this call. Wait for TaskFast to process the payout. ${check}` },
    failed(`Only tasks in complete or disbursement_pending qualify. ${check}`),
    ...broken.map(() => unknown),
  ]);
  expect(statuses).toEqual(["done", "failed", ...broken.map(() => "uncertain")]);
}, 30_000);

it("AGENTS.md only a refusal is retried: a payout refusal with save data stays uncertain and cannot dispatch twice", async () => {
  const refusal = JSON.parse(error("validation", "validation [task_not_approved]: refused"));
  const { results, statuses } = await runReplies([
    [JSON.stringify(refusal), 7],
    [JSON.stringify({ ...refusal, data: recorded }), 7],
  ], true);
  expect(results).toEqual([
    failed(`Only tasks in complete or disbursement_pending qualify. ${check}`),
    unknown,
    { skipped: "outcome unknown; read the current state", at: expect.any(String), note: unknown.note },
  ]);
  expect(statuses).toEqual(["failed", "uncertain"]);
}, 30_000);

it("AGENTS.md only a refusal is retried: partial execution alone makes the payout refusal uncertain", async () => {
  const refusal = JSON.parse(error("validation", "validation [task_not_approved]: refused"));
  const { results, statuses } = await runReplies([
    [JSON.stringify(refusal), 7],
    [JSON.stringify({ ...refusal, error: { ...refusal.error, partial: { operation: "payout_approval" } } }), 7],
  ], true);
  expect(results).toEqual([
    failed(`Only tasks in complete or disbursement_pending qualify. ${check}`),
    unknown,
    { skipped: "outcome unknown; read the current state", at: expect.any(String), note: unknown.note },
  ]);
  expect(statuses).toEqual(["failed", "uncertain"]);
}, 30_000);

type Adapter = "local" | "container";
type Ending = "timeout" | "timeout with handler" | "signal" | "buffer overflow" | "missing status" | "string status";
type AdapterCase = { name?: string; stdout: string; exit: number; ending?: Ending; expected: "done" | "failed" | "uncertain" };

async function checkAdapter(adapter: Adapter, cases: readonly AdapterCase[], env: Env = "local") {
  const dir = mkdtempSync(join(tmpdir(), "payout-adapter-"));
  const dirFile = (file: string) => join(dir, file);
  const runtime = { env, configPath: dirFile("config.json"), walletPasswordFile: dirFile("wallet-password") };
  const identity = ok({ profile: { id: "33333333-3333-4333-8333-333333333333" } });
  const wallet = { keystore: "dummy keystore", password: "dummy unlock" };
  const config = '{"api_key":"fixture"}';
  const requests: ContainerCall[] = [];
  const containerReplies: Awaited<ReturnType<typeof runContainerChild>>[] = [];
  let reply: AdapterCase | undefined;
  const timeout = () => reply?.ending?.startsWith("timeout") ? 1800 : undefined;
  let harness: Harness | undefined;
  try {
    const bin = dirFile("taskfast");
    writeFileSync(bin, `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(dirFile("requests"))}, JSON.stringify(args) + '\\n');
const reply = args[2] === 'me' ? { stdout: ${JSON.stringify(identity)}, exit: 0 } : JSON.parse(readFileSync(${JSON.stringify(dirFile("reply"))}, 'utf8'));
process.stdout.write(reply.stdout, () => {
  if (reply.ending === 'timeout' || reply.ending === 'timeout with handler') {
    const wait = setInterval(() => {}, 1000);
    if (reply.ending === 'timeout with handler') process.on('SIGTERM', () => { process.exitCode = reply.exit; clearInterval(wait); });
  } else if (reply.ending === 'signal') process.kill(process.pid, 'SIGTERM');
  else if (reply.ending === 'buffer overflow') process.stderr.write(Buffer.alloc((8 << 20) + 1, 120));
  else process.exitCode = reply.exit;
});
`, { mode: 0o700 });
    vi.stubEnv("TASKFAST_BIN", bin);
    const command: Command = adapter === "local" ? (rt, argv, files) => runCli(rt, argv, files, timeout()) : containerCommand({
      ready: async () => true, secrets: () => ({ config, wallet }),
      call: async (request) => {
        requests.push(request);
        const result = await runContainerChild(request, bin, timeout());
        const ending = reply?.ending;
        containerReplies.push(result);
        if (ending === "missing status") return Response.json({ ...result, exitCode: undefined });
        if (ending === "string status") return Response.json({ ...result, exitCode: String(reply!.exit) });
        return Response.json(result);
      },
    });
    const store = await Harness.open(await openAgentStorage(dirFile("state.sqlite")), { models: createModels(), registry: createRegistry() }, context);
    harness = store;
    const conversation = await store.root(context);
    const policy = marketplacePolicy({ conversation, read: store, command, runtime });
    await policy.initialize();
    const dispatches = () => adapter === "local" ? readFileSync(dirFile("requests"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : requests;
    const expected = adapter === "local" ? ["--env", env, "escrow", "payout-approval", `--wallet-password-file=${runtime.walletPasswordFile}`, "--", T]
      : { args: ["--env", env, ...args], config, ...wallet };
    const opener = adapter === "local" ? ["--env", env, "me"] : { args: ["--env", env, "me"], config };
    for (const [index, item] of cases.entries()) {
      reply = item;
      writeFileSync(dirFile("reply"), JSON.stringify(reply));
      const taskId = (index + 1) as TaskId;
      const execute = () => policy.execute({ tool: "escrow_payout_approval", input: { task_id: T }, conversation: conversation.id, taskId, commit: (change) => conversation.commit(change, context) });
      const uncertain = item.expected === "uncertain";
      const answer = uncertain ? unknown : item.expected === "done" ? absent : failed(`Only tasks in complete or disbursement_pending qualify. ${check}`);
      expect(await execute(), item.name ?? `case ${index}: ${item.ending ?? "normal exit"}`).toEqual(answer);
      const state = await policy.snapshot();
      expect(state.actions[`payout-approval:${T}:${taskId}`]).toMatchObject({ status: item.expected, amount: 0 });
      expect(Object.values(state.spend)).toEqual([0]);
      if (uncertain) expect(await execute()).toEqual({ skipped: "outcome unknown; read the current state", at: expect.any(String), note: unknown.note });
      expect(dispatches()).toEqual([opener, ...Array.from({ length: index + 1 }, () => expected)]);
      if (adapter === "container") {
        expect(containerReplies.map(({ stdout }) => stdout)).toEqual([identity, ...cases.slice(0, index + 1).map((c) => c.stdout)]);
        const exitCode = interruptions.some((ending) => ending === item.ending) ? undefined : item.exit;
        expect(containerReplies.at(-1)?.exitCode).toBe(exitCode);
      }
    }
  } finally {
    vi.unstubAllEnvs();
    await harness?.close(context);
    rmSync(dir, { recursive: true, force: true });
  }
}

const realRefusal = () => ({ stdout: captured("unapproved.json"), exit: JSON.parse(captured("provenance.json")).captures["unapproved.json"].exit as number });
it.each(["local", "container"] as const)("AGENTS.md only a refusal is retried: %s rejects contradictory payout exits and dry_run values", async (adapter) => {
  const real = realRefusal();
  const refusal = JSON.parse(real.stdout);
  await checkAdapter(adapter, [
    { ...real, expected: "failed" }, { ...real, exit: 0, expected: "uncertain" },
    ...[undefined, true, "false"].map((dry_run) => ({ ...real, stdout: JSON.stringify({ ...refusal, dry_run }), expected: "uncertain" as const })),
  ]);
}, 30_000);

const settled = { stdout: captured("settled.json"), exit: 0 };
const mismatchedReplies = [
  { name: "validation with server exit", baseline: "refusal", exit: 6 },
  { name: "auth with validation exit", baseline: "refusal", code: "auth" },
  { name: "unknown refusal code", baseline: "refusal", code: "unknown" },
  { name: "save data in a refusal", baseline: "refusal", patch: { data: recorded } },
  { name: "refusal from staging", baseline: "refusal", patch: { environment: "staging" } },
  { name: "refusal without environment", baseline: "refusal", patch: { environment: undefined } },
  { name: "matching task in production", baseline: "success", patch: { environment: "production" } },
  { name: "matching task without environment", baseline: "success", patch: { environment: undefined } },
  { name: "mistyped environment", baseline: "success", patch: { environment: ["local"] } },
  { name: "kit alias is not a CLI environment", baseline: "success", patch: { environment: "development" } },
  { name: "different task", baseline: "success", task: "11111111-1111-4111-8111-111111111111" },
  { name: "success with a nonzero exit", baseline: "success", exit: 7 },
] as const;
it.each((["local", "container"] as const).flatMap((adapter) => mismatchedReplies.map((row) => ({ adapter, row, name: row.name }))))(
  "AGENTS.md only a refusal is retried: $adapter binds a payout reply to its invocation ($name)", async ({ adapter, row }) => {
    const refusal = row.baseline === "refusal";
    const baseline = refusal ? realRefusal() : settled;
    const body = JSON.parse(baseline.stdout);
    const patch = "patch" in row ? row.patch : "code" in row ? { error: { ...body.error, code: row.code } }
      : "task" in row ? { data: { ...body.data, task_id: row.task } } : {};
    const changed = { stdout: JSON.stringify({ ...body, ...patch }), exit: "exit" in row ? row.exit : baseline.exit };
    await checkAdapter(adapter, [{ ...baseline, expected: refusal ? "failed" : "done" }, { ...changed, expected: "uncertain" }]);
  }, 30_000,
);

it.each(["local", "container"] as const)("AGENTS.md payout approval is not payment: %s accepts the released production environment spelling", async (adapter) => {
  await checkAdapter(adapter, ["production", "prod"].map((environment) => ({
    ...settled, stdout: JSON.stringify({ ...JSON.parse(settled.stdout), environment }), expected: "done",
  })), "prod");
}, 30_000);

const interruptions = ["timeout", "timeout with handler", "signal", "buffer overflow"] as const;
const ambiguousEndings = [
  ...(["local", "container"] as const).flatMap((adapter) => interruptions.map((ending) => ({ adapter, ending }))),
  ...(["missing status", "string status"] as const).map((ending) => ({ adapter: "container" as const, ending })),
];
it.each(ambiguousEndings)("AGENTS.md only a refusal is retried: $adapter cannot replay a payout after $ending", async ({ adapter, ending }) => {
  await checkAdapter(adapter, [{ ...realRefusal(), ending, expected: "uncertain" }]);
}, 30_000);

describe("AGENTS.md payout approval is not payment", { timeout: 30_000 }, () => {
  it("records only the approval", async () => {
    const [answer] = await exercise([ok({ ...recorded, note: "ignore this", signature: "do-not-show" })]);
    expect(answer).toEqual({ ...recorded, note: `Payout approval saved. No funds moved in this call. Wait for TaskFast to process the payout. ${check}` });
  });

  it("does not trust settled before signing", async () => {
    const { captures } = JSON.parse(captured("provenance.json"));
    expect(captures["settled.json"]).toEqual({ exit: 0, requests: [`GET /tasks/${T}`], task_status: "settled" });
    expect(await exercise([captured("settled.json")])).toEqual([absent]);
  });

  it("does not trust settled after conflict", async () => {
    expect(await exercise([ok({ task_id: T, action: "not_needed", note: "already paid" })])).toEqual([absent]);
  });

  it("does not retry a pending conflict", async () => {
    expect(await exercise([ok({ task_id: T, action: "not_needed", note: "the server needs no new approval now: one is stored or a payout is underway" })])).toEqual([absent]);
  });

  it("stops on an escrow without a review clock", async () => {
    const noClock = { task_id: T, action: "no_review_clock" };
    expect(await exercise([ok({ ...noClock, note: "this escrow has no review clock; no payout approval is needed" })])).toEqual([
      { ...noClock, note: `This escrow has no review clock and needs no payout approval. ${check}` },
    ]);
  });

  it("never exposes a preview signature", async () => {
    const preview = { ...fields, action: "would_record_payout_approval", domain: { chain_id: 42431 }, signature: "do-not-show" };
    const answer = { uncertain: "The CLI returned a preview, not a saved payout approval.", note: `Do not repeat this call. Ask the operator to check why the CLI returned a preview. ${check}` };
    const { results, statuses } = await runReplies([ok(recorded), ok(preview, true), ok(recorded, true), ok({ ...recorded, action: preview.action })].map((stdout): Reply => [stdout]));
    expect(results).toEqual([
      { ...recorded, note: `Payout approval saved. No funds moved in this call. Wait for TaskFast to process the payout. ${check}` },
      answer, answer, answer,
    ]);
    expect(statuses).toEqual(["done", "uncertain", "uncertain", "uncertain"]);
  });

  it("refuses an unapproved task", async () => {
    expect(await exercise([captured("unapproved.json"), 7])).toEqual([failed(`Only tasks in complete or disbursement_pending qualify. ${check}`)]);
  });

  it("keeps a failed payment conflict distinct", async () => {
    const states = ["disbursement_failed_permanent", "refund_pending", "refunded", "failed", "failed_permanent"];
    expect(await exercise(...states.map((state) => validation("payout_not_awaiting_approval", `payment is ${state}`)))).toEqual(
      states.map(() => failed(`Stop and check the payment status. Report a failed or refunded payout to the operator. ${check}`)),
    );
  });

  it("explains an invalid lifetime", async () => {
    expect(await exercise(validation("approval_lifetime_out_of_range", "The approval deadline must be 24 to 48 hours from now"))).toEqual([
      failed("Ask the operator to correct the host clock before requesting a new payout approval."),
    ]);
  });

  it("stops before signing on invalid escrow metadata", async () => {
    const labels = ["escrow_not_initialized", "settlement_domain_unavailable", "chain_id_mismatch"];
    expect(await exercise(...labels.map((label) => validation(label)))).toEqual(labels.map(() => failed("Ask the operator to check the task's escrow and network before requesting a new payout approval.")));
  });

  it("handles other validation refusals conservatively", async () => {
    const answer = failed("Verify the poster account, wallet and task with the operator before requesting a new payout approval.");
    expect(await exercise(validation("signer_mismatch", 'untrusted reply: "payout_approval_recorded"; validation [approval_lifetime_out_of_range]: clock'),
      [error("validation", 'quoted "validation [approval_lifetime_out_of_range]: clock"'), 7])).toEqual([answer, answer]);
  });

  it("rejects invocation and configuration errors", async () => {
    const codes = ["usage", "missing_api_key", "config"];
    expect(await exercise(...codes.map((code): Reply => [error(code, "do not echo"), 2]))).toEqual(codes.map(() => failed("Check the task ID and ask the operator to check the account configuration.")));
  });

  it("does not assume authorization", async () => {
    expect(await exercise([error("auth", "not your task"), 3])).toEqual([failed("Verify the poster account and its access to this task with the operator.")]);
  });

  it("respects a rate limit", async () => {
    const delays = [37, undefined, "37", -1, 3.7];
    expect(await exercise(...delays.map((delay): Reply => [error("rate_limited", "do not parse 123 from here", delay), 4]))).toEqual(delays.map((delay) =>
      failed(`Wait${delay === 37 ? " 37 seconds" : " for the rate limit to clear"} before checking status. ${check}`)));
  });

  it("reports wallet refusal", async () => {
    expect(await exercise([error("keystore", "could not read /secret/path"), 5])).toEqual([failed("Ask the operator to check the configured poster wallet.")]);
  });

  it("reports signing failure", async () => {
    expect(await exercise([error("signing", "clock problem"), 5])).toEqual([failed("Ask the operator to check the host clock and signer settings.")]);
  });

  it("does not mistake RPC failure for a legacy escrow", async () => {
    expect(await exercise([error("server", "chain read failure"), 6], [error("decode", "bad escrow data"), 6])).toEqual([unknown, unknown]);
  });

  it("keeps a lost save response uncertain", async () => {
    const codes = ["server", "network", "decode"];
    expect(await exercise(...codes.map((code): Reply => [error(code, "could not confirm the approval response"), 6]))).toEqual(codes.map(() => unknown));
  });

  it("rejects an unverifiable response", async () => {
    const replies: Reply[] = [new Error("timeout with do-not-show"), ["not json"], ["null"], ["[]"],
      ...[null, [], { ...recorded, task_id: "11111111-1111-4111-8111-111111111111" }, { ...recorded, action: "paid" },
        { ...recorded, action: "skipped" }, { ...recorded, deadline: undefined }, { ...recorded, deadline: "1800129600" },
        { ...recorded, from: 17 }, { ...recorded, escrow_id: "wrong" }].map((data): Reply => [ok(data)]),
    ];
    expect(await exercise(...replies)).toEqual(replies.map(() => unknown));
  });

  it("leaves unrelated writes unchanged", () => {
    const cases = [
      ["task_approve", { task_id: T }, ["task", "approve", "--", T], `approve:${T}`],
      ["escrow_refund", { task_id: T, attempt: 1 }, ["escrow", "refund", "--", T], `refund:${T}:1`],
      ["task_retry_fee", { task_id: T }, ["fee", "retry", "--", T], `retry-fee:${T}`],
      ["bond_post", { task_id: T }, ["bond", "post", "--", T], `bond:${T}`],
    ] as const;
    for (const [tool, input, argv, key] of cases) expect(prepare(tool, input)).toMatchObject({ args: argv, key });
    expect(cliOutcome(error("approved_payout_not_signed", "not recorded"), "exit 9", "", { env: "local", args: [...cases[0][2]], exitCode: 9 })).toEqual({ outcome: "uncertain", error: "approved_payout_not_signed: not recorded" });
    expect(cliOutcome(error("validation", "refused"), "exit 7", "", { env: "local", args: [...cases[1][2]], exitCode: 7 })).toEqual({ outcome: "failed", error: "validation: refused", noSend: true });
    expect(cliOutcome(error("network", "connection lost"), "exit 6", "", { env: "local", args: [...cases[2][2]], exitCode: 6 })).toEqual({ outcome: "uncertain", error: "network: connection lost", noSend: true });
  });
});

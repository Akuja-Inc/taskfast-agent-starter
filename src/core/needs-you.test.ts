import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import type { HeldFact, Index, Needs } from "./conversation-list.js";
import type { Action } from "./money.js";
import { answerNeeds, clearNeeds, releaseKeys, setNeeds, updateHeld, type Happened, type NeedsLedger } from "./needs-you.js";

// The note alone, on a transaction that holds only the conversation list in memory.
const NOTE = "needs (AGENTS.md, A question or a refusal for the operator is a note)";
const at = "2026-06-20T12:00:00.000Z";
const first = 1 as ConversationId, second = 2 as ConversationId;
function memory() {
  const row = { kind: "operator" as const, title: "Chat", createdAt: at, activityAt: at };
  const index: Index = { initialized: true, open: { 1: { ...row }, 2: { ...row } }, revision: 0 };
  const tx = { doc: async () => index } as unknown as Tx;
  return { tx, needs: (id: ConversationId): Needs | undefined => index.open[String(id)]!.needs };
}
const ledgerOf = (actions: Record<string, Partial<Action>>): NeedsLedger => ({
  identity: { env: "staging" },
  actions: Object.fromEntries(Object.entries(actions).map(([key, action]) => [key, { status: "uncertain", at, day: "2026-06-20", amount: 0, ...action } as Action])),
});

const task = "11111111-1111-4111-8111-111111111111";
const bid = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const hash = `0x${"cd".repeat(32)}`;
const link = `${hash} (https://explore.testnet.tempo.xyz/tx/${hash})`;
const readRefund = `\`taskfast --env staging task get -- ${task}\` in the agent folder (it sends nothing) and read data.refund`;
const check = `Call task_get with task_id ${task} and check task.settlement.payment_status. Only disbursed confirms payment. If pending, wait. Report settled without disbursed or a persistently missing or conflicting payment status to the operator.`;
const general = "the command may have reached the server. Counted, never retried.";

const rows: [name: string, key: string, fact: HeldFact, action: Partial<Action> | undefined, text: string][] = [
  ["a refund with a hash", `refund:${task}:1`, { tool: "escrow_refund", chainId: 42431 }, { unresolved: { task, tx: hash, step: "execute" } },
    `escrow_refund: This call may have sent a transaction. The refund execution for task ${task} is not confirmed: transaction ${link}. Next: later, call escrow_refund with task_id ${task} and attempt 2. The kit reads the chain first and sends nothing until the chain shows the refund paid, or shows that this transaction failed. Operator: if this repeats, run ${readRefund}, and look up the transaction on the explorer. If it is pending, wait. If it failed, the next call reads its receipt and sends one new attempt. If it is not there, or it failed and the kit still sends nothing, do not send it again by hand; report the task and hash to TaskFast support.`],
  ["a refund with no hash", `refund:${task}:1`, { tool: "escrow_refund" }, { unresolved: { task } },
    `escrow_refund: This call may have sent a transaction. The refund of task ${task} has no transaction hash saved, so the kit cannot check it. Do not call escrow_refund or task_cancel for this task again. Operator: run ${readRefund}. No data.refund means no refund is waiting, and next_step wait or execute means it is requested: nothing to do. If next_step is request, look on the explorer for a transaction from the agent's wallet. Do not send it again by hand; report the task to TaskFast support.`],
  ["a reverted refund", `refund:${task}:1`, { tool: "escrow_refund", chainId: 42431, refund: { tool: "escrow_refund", task, reverted: { tx: hash, step: "request" } } }, {},
    `escrow_refund: A refund request transaction was sent and reverted: ${link}. It changed nothing on chain. Next: call escrow_refund with task_id ${task} and attempt 2. Operator: if it reverts again, run ${readRefund}, and report the task and hash to TaskFast support.`],
  ["a cancelled task with no refund sent", `cancel:${task}`, { tool: "task_cancel", refund: { tool: "task_cancel", task, cancelled: true } }, {},
    `task_cancel: Task ${task} IS cancelled. No refund transaction was sent. Do not call task_cancel again. Next: call escrow_refund with task_id ${task} and attempt 1.`],
  ["an escrow at one try", `escrow:${bid}`, { tool: "escrow_sign", task }, { amount: 2, funding: { tries: 1 } },
    "escrow_sign: the escrow funding may have reached the server. It stays counted. escrow_sign checks before it sends again, and never sends a second deposit."],
  ["an escrow at five tries", `escrow:${bid}`, { tool: "escrow_sign", task }, { amount: 2, funding: { tries: 5 } },
    `escrow_sign: Escrow funding for task ${task}, bid ${bid} is not confirmed after 5 tries, so the kit sends no more. Run \`taskfast task get -- ${task}\` in the agent folder and read data.task.settlement.`],
  ["an unclear payout", `payout-approval:${task}:7`, { tool: "escrow_payout_approval" }, {},
    `escrow_payout_approval: Could not confirm whether the payout approval was saved. Do not repeat this call. Wait for a fresh approval request before trying again. ${check} If task_get fails, ask the operator to check connectivity.`],
  ["a payout preview", `payout-approval:${task}:7`, { tool: "escrow_payout_approval", preview: true }, {},
    `escrow_payout_approval: Do not repeat this call. Ask the operator to check why the CLI returned a preview. ${check}`],
  ["a bond", `bond:${task}`, { tool: "bond_post" }, { amount: 2 }, `bond_post: ${general}`],
  ["a submit", `submit:${task}`, { tool: "task_submit" }, {}, `task_submit: ${general}`],
  ["an abandoned event", "event:evt-1", { event: { name: "message_received", runs: 6 } }, undefined, "Event message_received failed 6 model runs and was abandoned."],
];

it(`${NOTE}: each kind of held key reads the same fresh, behind a question and after another key leaves`, async () => {
  for (const [name, key, fact, action, text] of rows) {
    const ledger = ledgerOf({ ...(action ? { [key]: action } : {}), "message:other": {} });
    const held: Happened = { kind: "held", key, fact };
    const kind = key.startsWith("event:") ? "abandoned" : "uncertain";
    const note = { kind, text, at, keys: [key] };

    const fresh = memory();
    await setNeeds(fresh.tx, ledger, first, held, at);
    expect(fresh.needs(first), `${name}, fresh`).toMatchObject(note);

    const asked = memory();
    await setNeeds(asked.tx, ledger, first, { kind: "question", text: "Which?" }, at);
    await setNeeds(asked.tx, ledger, first, held, at);
    await answerNeeds(asked.tx, ledger, first, at);
    expect(asked.needs(first), `${name}, behind a question`).toMatchObject(note);

    const beside = memory();
    await setNeeds(beside.tx, ledger, first, { kind: "held", key: "message:other", fact: { tool: "message_send" } }, at);
    await setNeeds(beside.tx, ledger, first, held, at);
    await releaseKeys(beside.tx, ledger, ["message:other"]);
    expect(beside.needs(first), `${name}, after another key leaves`).toMatchObject(note);
  }
});

// Each key's line starts with words that name the key's fact, and a fact has two versions, so the text shows which
// keys it stands for and from which facts. The two approvals of task-a share a line while their facts agree.
const keys: { key: string; mark: (v: number) => string; fact: (v: number) => HeldFact }[] = [
  ...["a", "b", "c"].map((n) => ({ key: `message:${n}`, mark: (v: number) => `tool_${n}${v}:`, fact: (v: number) => ({ tool: `tool_${n}${v}` }) })),
  ...["d", "e"].map((n) => ({ key: `event:${n}`, mark: (v: number) => `Event name_${n}${v} `, fact: (v: number) => ({ event: { name: `name_${n}${v}`, runs: 6 } }) })),
  ...[["a", 1], ["b", 1], ["a", 2]].map(([n, attempt]) => ({ key: `payout-approval:task-${n}:${attempt}`, mark: (v: number) => `pay_${n}${v}:`, fact: (v: number) => ({ tool: `pay_${n}${v}` }) })),
];
const marks = [...new Set(keys.flatMap((key) => [key.mark(0), key.mark(1)]))];
type Step =
  | { op: "question" | "refusal" | "answer" | "clear"; row: ConversationId; n: number }
  | { op: "hold"; row: ConversationId; key: number; v: number }
  | { op: "update"; key: number; v: number }
  | { op: "release"; released: number[] };
// `keys` is each held key with the version of its fact.
type Row = { own?: { kind: "question" | "refused"; text: string; options?: string[] }; keys: Map<string, number>; shown: boolean };

// Runs the steps against the module and a model of it. Returns the first broken rule.
async function broken(steps: readonly Step[]): Promise<string | undefined> {
  const ledger = ledgerOf({});
  const store = memory();
  const model = new Map<ConversationId, Row>([first, second].map((id) => [id, { keys: new Map<string, number>(), shown: false }]));
  for (const [index, step] of steps.entries()) {
    if (step.op === "question" || step.op === "refusal") {
      const what: Happened = step.op === "question" ? { kind: "question", text: `Which ${step.n}?`, options: [`A${step.n}`] } : { kind: "refused", text: `Refused ${step.n}.` };
      await setNeeds(store.tx, ledger, step.row, what, at);
      const row = model.get(step.row)!;
      if (row.own?.kind !== "question") Object.assign(row, { own: what, shown: true });
    } else if (step.op === "hold") {
      const { key, fact } = keys[step.key]!;
      await setNeeds(store.tx, ledger, step.row, { kind: "held", key, fact: fact(step.v) }, at);
      const row = model.get(step.row)!;
      row.keys.set(key, step.v);
      row.shown = true;
      if (row.own?.kind !== "question") delete row.own;
    } else if (step.op === "answer") {
      await answerNeeds(store.tx, ledger, step.row, at);
      const row = model.get(step.row)!;
      delete row.own;
      row.shown = row.keys.size > 0;
    } else if (step.op === "clear") {
      const cleared = await clearNeeds(store.tx, step.row, at);
      const row = model.get(step.row)!;
      const want = row.own?.kind === "question" ? "question" : [...row.keys.keys()];
      if (JSON.stringify(Array.isArray(cleared) ? [...cleared].sort() : cleared) !== JSON.stringify(Array.isArray(want) ? want.sort() : want)) return `step ${index}: clear returned ${JSON.stringify(cleared)}`;
      if (want !== "question") model.set(step.row, { keys: new Map(), shown: false });
    } else if (step.op === "update") {
      const { key, fact } = keys[step.key]!;
      await updateHeld(store.tx, ledger, key, fact(step.v));
      for (const row of model.values()) if (row.keys.has(key)) row.keys.set(key, step.v);
    } else if (step.op === "release") {
      const released = step.released.map((n) => keys[n]!.key);
      await releaseKeys(store.tx, ledger, released);
      for (const row of model.values()) {
        const before = row.keys.size;
        for (const key of released) row.keys.delete(key);
        if (before && !row.keys.size && !row.own) row.shown = false;
      }
    }
    for (const [id, row] of model) {
      const needs = store.needs(id);
      const fail = (what: string) => `step ${index}, row ${id}: ${what}: ${JSON.stringify(needs)}`;
      if (!!needs !== row.shown) return fail(row.shown ? "the note is gone" : "a note stayed");
      if (!needs) continue;
      if (row.own && (needs.kind !== row.own.kind || needs.text !== row.own.text || JSON.stringify(needs.options) !== JSON.stringify(row.own.options))) return fail("its own words changed");
      if (JSON.stringify([...(needs.keys ?? [])].sort()) !== JSON.stringify([...row.keys.keys()].sort())) return fail(`keys are not ${[...row.keys.keys()].join(", ")}`);
      if (row.own) continue;
      const expected = new Set(keys.flatMap(({ key, mark }) => (row.keys.has(key) ? [mark(row.keys.get(key)!)] : [])));
      for (const mark of marks) {
        const shown = needs.text.split(mark).length - 1;
        if (shown !== (expected.has(mark) ? 1 : 0)) return fail(`${mark} is shown ${shown} times`);
      }
    }
  }
  return undefined;
}

// mulberry32: a small seeded generator, so a failing run can be repeated.
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    let t = (state = (state + 0x6d2b79f5) | 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % below);
  };
}
function sequence(seed: number): Step[] {
  const next = random(seed);
  return Array.from({ length: 30 }, (_, n): Step => {
    const row = next(2) ? first : second;
    const op = (["question", "refusal", "answer", "clear", "hold", "hold", "hold", "update", "release", "release"] as const)[next(10)]!;
    if (op === "hold") return { op, row, key: next(keys.length), v: next(2) };
    if (op === "update") return { op, key: next(keys.length), v: next(2) };
    if (op === "release") return { op, released: Array.from({ length: next(3) }, () => next(keys.length)) };
    return { op, row, n };
  });
}

it(`${NOTE}: any order of events keeps an unanswered question and each key that is not released`, async () => {
  let failure: string | undefined;
  for (let seed = 1; seed <= 500 && !failure; seed++) {
    let steps = sequence(seed);
    if (!(await broken(steps))) continue;
    // Drop each step whose removal still fails, to report the smallest sequence.
    for (let n = steps.length - 1; n >= 0; n--) {
      const without = steps.filter((_, other) => other !== n);
      if (await broken(without)) steps = without;
    }
    failure = `seed ${seed}: ${await broken(steps)}\n${JSON.stringify(steps)}`;
  }
  expect(failure).toBeUndefined();
});

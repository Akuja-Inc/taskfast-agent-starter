import type { Action } from "./money.js";
import type { Env } from "./types.js";
import { onChain, record, type WalletRead } from "./wallet-quote.js";

export type Unresolved = NonNullable<Action["unresolved"]>;
export type Reverted = { tx: string; step: "request" | "execute" };
const MODERATO = 42431;
const SUPPORT = "Do not send it again by hand; report the task to TaskFast support.";

export function nextAttempt(actions: Record<string, Action>, task: string): number {
  let attempt = 1;
  for (;;) {
    const used = actions[`refund:${task}:${attempt}`];
    if (!used || used.status === "failed" || used.reusable) return attempt;
    attempt++;
  }
}

const call = (task: string, attempt: number) => `call escrow_refund with task_id ${task} and attempt ${attempt}`;
const explorer = (chainId: unknown, tx: string) => (chainId === MODERATO ? ` (https://explore.testnet.tempo.xyz/tx/${tx})` : "");
const read = (task: string, env: Env) => `\`taskfast --env ${env} task get -- ${task}\` in the agent folder (it sends nothing) and read data.refund`;

export async function minedRevert(read: WalletRead, chainId: number, tx: string): Promise<boolean> {
  if (!Number.isSafeInteger(chainId) || !(await onChain(read, chainId))) return false;
  const reply = await read(["cast", "rpc", "--", "eth_getTransactionReceipt", JSON.stringify([tx])]);
  const node = record(reply.data), receipt = record(node?.result);
  return reply.outcome === "ok" && node?.method === "eth_getTransactionReceipt" && receipt?.status === "0x0" &&
    receipt.transactionHash === tx && typeof receipt.blockNumber === "string" && /^0x[0-9a-fA-F]+$/.test(receipt.blockNumber);
}

export const revertedText = ({ tx, step }: Reverted, chainId: unknown): string =>
  `A refund ${step === "execute" ? "execution" : "request"} transaction was sent and reverted: ${tx}${explorer(chainId, tx)}. It changed nothing on chain.`;

export function openText(o: { task: string; open: Unresolved; env: Env; attempt: number; sent: boolean; chainId?: unknown }): string {
  const { task, open, env } = o;
  const lead = o.sent ? "This call may have sent a transaction." : "Nothing was sent by this call.";
  if (open.tx && open.step) {
    const where = explorer(o.chainId, open.tx);
    const shows = open.step === "execute" ? "paid" : "requested or paid";
    return `${lead} The refund ${open.step === "execute" ? "execution" : "request"} for task ${task} is not confirmed: transaction ${open.tx}${where}. Next: later, ${call(task, o.attempt)}. The kit reads the chain first and sends nothing until the chain shows the refund ${shows}, or shows that this transaction failed. Operator: if this repeats, run ${read(task, env)}, and look up the transaction on the explorer. If it is pending, wait. If it failed, the next call reads its receipt and sends one new attempt. If it is not there, or it failed and the kit still sends nothing, do not send it again by hand; report the task and hash to TaskFast support.`;
  }
  const hash = open.tx ? `an unconfirmed transaction ${open.tx} of an unknown step` : "no transaction hash saved";
  return `${lead} The refund of task ${task} has ${hash}, so the kit cannot check it. Do not call escrow_refund or task_cancel for this task again. Operator: run ${read(task, env)}. No data.refund means no refund is waiting, and next_step wait or execute means it is requested: nothing to do. If next_step is request, look on the explorer for a transaction from the agent's wallet. ${SUPPORT}`;
}

// A later check found no refund waiting, which settles nothing. The ledger drops the transaction so that calls go on as
// before, and this line keeps it for the operator.
export function notPendingText({ task, tx, step }: { task: string; tx: string; step: "request" | "execute" }, env: Env, chainId?: unknown): string {
  return `An earlier call may have sent a transaction. The refund ${step === "execute" ? "execution" : "request"} for task ${task} was not confirmed: transaction ${tx}${explorer(chainId, tx)}. A later check found no refund waiting for this task, which does not confirm that this transaction paid it. Do not call escrow_refund or task_cancel for this task again. Operator: run ${read(task, env)}, and look up the transaction on the explorer. Do not send it again by hand; if the deposit has not come back, report the task and hash to TaskFast support.`;
}

export function noteFor(o: { tool: "task_cancel" | "escrow_refund"; task: string; attempt: number; next: number; outcome: "ok" | "failed" | "uncertain"; data?: unknown; error?: string; reverted?: Reverted; env: Env; chainId?: unknown }): string | undefined {
  const { task, next } = o;
  const cancel = o.tool === "task_cancel";
  if (o.reverted) return `${revertedText(o.reverted, o.chainId)}${cancel ? ` Task ${task} IS cancelled. Do not call task_cancel again.` : ""} Next: ${call(task, next)}. Operator: if it reverts again, run ${read(task, o.env)}, and report the task and hash to TaskFast support.`;
  if (o.outcome === "failed") return cancel
    ? `Nothing was cancelled and nothing was sent. Fix the error, then call task_cancel with task_id ${task} again.`
    : `Nothing was sent. Fix the error, then ${call(task, o.attempt)}.`;
  if (o.outcome === "uncertain") {
    if (!cancel) return `No refund transaction was sent. Next: ${call(task, next)}.`;
    return o.error?.startsWith("cancelled_refund_not_requested")
      ? `Task ${task} IS cancelled. No refund transaction was sent. Do not call task_cancel again. Next: ${call(task, next)}.`
      : `No refund transaction was sent. It is not known if task ${task} was cancelled. Do not call task_cancel again. Next: call task_get with task_id ${task}; if it shows cancelled, ${call(task, next)}.`;
  }
  const data = o.data as { action?: unknown; executable_at?: unknown; refund?: { action?: unknown; executable_at?: unknown } } | null | undefined;
  const step = cancel ? data?.refund : data;
  const after = typeof step?.executable_at === "number" ? `after ${new Date(step.executable_at * 1000).toISOString()}` : "after executable_at";
  const stop = "Do not call escrow_refund again for this task.";
  switch (step?.action) {
    case "waiting": return `Nothing was sent, and attempt ${o.attempt} is not used. Next: ${after}, ${call(task, o.attempt)}.`;
    case "refund_submitted": return `The refund request was sent and confirmed. TaskFast executes it after the delay. Next: ${after}, ${call(task, next)} to check.`;
    case "refund_already_requested": return `No refund transaction was sent. The refund is already requested. Next: ${after}, ${call(task, next)}.`;
    case "execute_refund_submitted": return `The refund was executed and confirmed. ${stop}`;
    case "already_refunded": return `Nothing was sent. The deposit is already refunded. ${stop}`;
    case "refund_not_pending": return `No refund transaction was sent. No refund is waiting for task ${task}. ${stop}`;
    default: return undefined;
  }
}

export function skippedNote(tool: "task_cancel" | "escrow_refund", task: string, attempt: number, next: number): string {
  return tool === "task_cancel"
    ? `Nothing was sent by this call. task_cancel already ran for task ${task}; do not call it again. To check or finish the refund, ${call(task, next)}.`
    : `Nothing was sent by this call. Attempt ${attempt} for task ${task} is used. Next: ${call(task, next)}. The kit sends nothing while an earlier transaction is unconfirmed.`;
}

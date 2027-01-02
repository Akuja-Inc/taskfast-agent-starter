import type { HeldFact } from "./conversation-list.js";
import type { Action } from "./money.js";
import { minedRevert, nextAttempt, noteFor, openText, revertedText, skippedNote, type Reverted, type Unresolved } from "./refund.js";
import type { Env, Json } from "./types.js";
import { skipped, type Actions, type Change, type ProtocolCall, type WriteProtocol } from "./write-protocol.js";

const EXECUTE_REFUND = "0xe1dca587";
const REFUND_CONFIRMED = new Set<unknown>(["refund_submitted", "refund_already_requested", "execute_refund_submitted", "already_refunded"]);

const toolOf = (key: string) => (key.startsWith("cancel:") ? "task_cancel" as const : "escrow_refund" as const);
const openRefunds = (actions: Actions, task: string) => Object.values(actions).flatMap(({ unresolved }) => (unresolved?.task === task ? [unresolved] : []));
const settledRefunds = (actions: Actions, task: string): Record<string, Change> => Object.fromEntries(Object.entries(actions)
  .filter(([key, action]) => action.status === "uncertain" && !action.unresolved && (key === `cancel:${task}` || key.startsWith(`refund:${task}:`)))
  .map(([key]) => [key, { done: true }]));

export function refundProtocol({ input, read, key, env, reread }: Pick<ProtocolCall, "input" | "read"> & { key: string; env: Env; reread(): Promise<Actions> }): WriteProtocol {
  const tool = toolOf(key);
  const cancel = tool === "task_cancel";
  const task = (input.task_id as string).toLowerCase();
  const attempt = cancel ? 1 : input.attempt as number;
  const started: Unresolved = { task, ...(cancel ? { step: "request" as const } : {}) };
  let chainId: unknown;
  let earlier: Reverted | undefined;
  const actionOf = (result: { outcome: string; data?: unknown }) => (!cancel && result.outcome === "ok" ? (result.data as { action?: unknown } | null)?.action : undefined);
  return {
    async before(prior, actions) {
      if (prior && prior.status !== "failed" && !prior.reusable) return { reply: () => ({ ...skipped(prior), note: skippedNote(tool, task, attempt, nextAttempt(actions(), task)) }) };
      const unchecked = openRefunds(await reread(), task).filter(({ tx, step }) => tx && step);
      if (!unchecked.length) return;
      const result = await read(["escrow", "refund", "--dry-run", "--", task]);
      const data = result.outcome === "ok" ? result.data as { action?: unknown; chain_id?: unknown; calldata?: unknown } | null : null;
      const state = data?.action;
      chainId = data?.chain_id;
      const requested = state === "waiting" || (state === "would_refund" && typeof data?.calldata === "string" && data.calldata.startsWith(EXECUTE_REFUND));
      const paid = state === "already_refunded" || state === "refund_not_pending";
      const landed = (step: string) => paid || (requested && step === "request");
      if ((state === "waiting" || state === "would_refund") && typeof chainId === "number") {
        const open = unchecked.find(({ step }) => !landed(step!));
        if (open && await minedRevert(read, chainId, open.tx!)) earlier = { tx: open.tx!, step: open.step! };
      }
      if (!paid && !requested && !earlier) return;
      const chain = typeof chainId === "number" ? chainId : undefined;
      return { others(ledger) {
        const changes: Record<string, Change> = {};
        for (const [key, action] of Object.entries(ledger)) {
          const { task: of, tx, step } = action.unresolved ?? {};
          if (of !== task || !tx || !step) continue;
          const tool = toolOf(key);
          if (landed(step)) {
            // Not pending confirms nothing, so the key stays held and its note keeps what the ledger just dropped.
            changes[key] = state === "refund_not_pending" ? { held: { tool, chainId: chain, notPending: { task, tx, step } } } : { done: state !== "already_refunded" };
          } else if (tx === earlier?.tx) changes[key] = { held: { tool, chainId: chain, refund: { tool, task, reverted: earlier } } };
          if (changes[key]) delete action.unresolved;
        }
        return state === "already_refunded" ? { ...changes, ...settledRefunds(ledger, task) } : changes;
      } };
    },
    reserved(_prior, actions) {
      const now = actions();
      const open = openRefunds(now, task);
      if (!open.length) return { unresolved: started };
      const worst = open.find(({ tx, step }) => !tx || !step) ?? open[0]!;
      return { refused: openText({ task, open: worst, env, attempt: nextAttempt(now, task), sent: false, chainId }) };
    },
    settled(_funding, result, actions) {
      const { sentTx: tx, sentStep: step, reverted } = result;
      const open = tx ? { ...started, tx, ...(step ? { step } : {}) } : result.outcome === "uncertain" && !result.noSend && !reverted ? started : undefined;
      const held: HeldFact = {
        chainId: typeof chainId === "number" ? chainId : undefined,
        // A refund with an unconfirmed transaction is described by the ledger's own record of it.
        refund: open ? undefined : { tool, task, cancelled: result.errorCode === "cancelled_refund_not_requested", reverted },
      };
      return {
        unresolved: open,
        ...(!tx && actionOf(result) === "waiting" ? { reusable: true as const } : {}),
        ...(REFUND_CONFIRMED.has(actionOf(result)) ? { others: settledRefunds(actions(), task) } : {}),
        ...(result.outcome === "uncertain" ? { held } : {}),
      };
    },
    reply(result, body, action, actions) {
      const next = nextAttempt(actions(), task);
      const { outcome, reverted } = result;
      const note = action.unresolved && outcome === "uncertain"
        ? openText({ task, open: action.unresolved, env, attempt: next, sent: true })
        : noteFor({ tool, task, attempt, next, outcome, data: result.data, error: result.errorCode, reverted, env, chainId });
      const told = note && earlier ? `Earlier: ${revertedText(earlier, chainId)} This call: ${note}` : note;
      const answer = body ?? {};
      return told && typeof answer === "object" && !Array.isArray(answer) ? { ...answer, note: told } as Json : answer;
    },
  };
}

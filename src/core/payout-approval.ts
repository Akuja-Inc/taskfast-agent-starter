import type { CliResult } from "./cli.js";
import { PAYOUT_APPROVAL_KEY_PREFIX } from "./tools.js";

export const payoutTaskFromKey = (key: string) => key.startsWith(PAYOUT_APPROVAL_KEY_PREFIX) ? key.split(":")[1] : undefined;

export function payoutPaymentCheck(task: string): string {
  return `Call task_get with task_id ${task} and check task.settlement.payment_status. Only disbursed confirms payment. If pending, wait. Report settled without disbursed or a persistently missing or conflicting payment status to the operator.`;
}

export function payoutUncertain(task: string): string {
  return `Could not confirm whether the payout approval was saved. Do not repeat this call. Wait for a fresh approval request before trying again. ${payoutPaymentCheck(task)} If task_get fails, ask the operator to check connectivity.`;
}

function refusal(task: string, result: CliResult): string {
  switch (result.errorCode ?? /^(config|keystore|unavailable): /.exec(result.error ?? "")?.[1]) {
    case "validation": {
      switch (/^validation: validation \[([a-z_]+)\]: /.exec(result.error ?? "")?.[1]) {
        case "task_not_approved":
          return `Only tasks in complete or disbursement_pending qualify. ${payoutPaymentCheck(task)}`;
        case "payout_not_awaiting_approval":
          return `Stop and check the payment status. Report a failed or refunded payout to the operator. ${payoutPaymentCheck(task)}`;
        case "approval_lifetime_out_of_range":
          return "Ask the operator to correct the host clock before requesting a new payout approval.";
        case "escrow_not_initialized":
        case "settlement_domain_unavailable":
        case "chain_id_mismatch":
          return "Ask the operator to check the task's escrow and network before requesting a new payout approval.";
        default:
          return "Verify the poster account, wallet and task with the operator before requesting a new payout approval.";
      }
    }
    case "usage":
    case "config":
    case "missing_api_key":
      return "Check the task ID and ask the operator to check the account configuration.";
    case "auth":
      return "Verify the poster account and its access to this task with the operator.";
    case "rate_limited":
      return `Wait${result.retryAfterSeconds === undefined ? " for the rate limit to clear" : ` ${result.retryAfterSeconds} seconds`} before checking status. ${payoutPaymentCheck(task)}`;
    case "keystore":
      return "Ask the operator to check the configured poster wallet.";
    case "signing":
      return "Ask the operator to check the host clock and signer settings.";
    case "unavailable":
      return "Ask the operator to check the CLI Container before requesting a new payout approval.";
    default:
      return `Verify the task and configuration with the operator. ${payoutPaymentCheck(task)}`;
  }
}

type PayoutResult =
  | { outcome: "ok"; body: { task_id: string; action: "not_needed" | "no_review_clock"; note: string } }
  | { outcome: "ok"; body: { task_id: string; action: "payout_approval_recorded"; escrow_id: string; from: string; deadline: number; note: string } }
  | { outcome: "failed"; body: { failed: string; note: string } }
  | { outcome: "uncertain"; body: { uncertain: string; note: string } };

export function payoutResult(task: string, result: CliResult): PayoutResult {
  if (result.outcome === "failed") return { outcome: "failed", body: { failed: "The CLI refused to record the payout approval.", note: refusal(task, result) } };
  const data = result.data;
  const check = payoutPaymentCheck(task);
  const accepted = result.outcome === "ok" && data && typeof data === "object" && !Array.isArray(data) && data.task_id === task ? data : undefined;
  if (result.dryRun || accepted?.action === "would_record_payout_approval") return { outcome: "uncertain", body: {
    uncertain: "The CLI returned a preview, not a saved payout approval.",
    note: `Do not repeat this call. Ask the operator to check why the CLI returned a preview. ${check}`,
  } };
  if (accepted) {
    const { action, escrow_id, from, deadline } = accepted;
    if (action === "not_needed") return { outcome: "ok", body: { action, task_id: task, note: `No new payout approval was saved. ${check}` } };
    if (action === "no_review_clock") return { outcome: "ok", body: { action, task_id: task, note: `This escrow has no review clock and needs no payout approval. ${check}` } };
    if (action === "payout_approval_recorded" && typeof escrow_id === "string" && /^0x[a-f0-9]{64}$/i.test(escrow_id) &&
        typeof from === "string" && /^0x[a-f0-9]{40}$/i.test(from) && typeof deadline === "number" && Number.isSafeInteger(deadline) && deadline > 0) {
      return { outcome: "ok", body: { action, task_id: task, escrow_id, from, deadline, note: `Payout approval saved. No funds moved in this call. Wait for TaskFast to process the payout. ${check}` } };
    }
  }
  return { outcome: "uncertain", body: { uncertain: "The CLI did not give a verifiable payout approval result.", note: payoutUncertain(task) } };
}

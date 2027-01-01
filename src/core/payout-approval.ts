import { payoutData, type CliResult, type PayoutData } from "./cli.js";
import { PAYOUT_APPROVAL_KEY_PREFIX } from "./tools.js";

export const payoutTaskFromKey = (key: string) => key.startsWith(PAYOUT_APPROVAL_KEY_PREFIX) ? key.split(":")[1] : undefined;

export function payoutPaymentCheck(task: string): string {
  return `Call task_get with task_id ${task} and check task.settlement.payment_status. Only disbursed confirms payment. If pending, wait. Report settled without disbursed or a persistently missing or conflicting payment status to the operator.`;
}

export function payoutUncertain(task: string): string {
  return `Could not confirm whether the payout approval was saved. Do not repeat this call. Wait for a fresh approval request before trying again. ${payoutPaymentCheck(task)} If task_get fails, ask the operator to check connectivity.`;
}

export function payoutPreview(task: string): string {
  return `Do not repeat this call. Ask the operator to check why the CLI returned a preview. ${payoutPaymentCheck(task)}`;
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
  | { outcome: "ok"; body: PayoutData & { note: string } }
  | { outcome: "failed"; body: { failed: string; note: string } }
  | { outcome: "uncertain"; body: { uncertain: string; note: string }; preview?: true };

export function payoutResult(task: string, result: CliResult): PayoutResult {
  if (result.outcome === "failed") return { outcome: "failed", body: { failed: "The CLI refused to record the payout approval.", note: refusal(task, result) } };
  const accepted = result.outcome === "ok" ? payoutData(task, result.data) : undefined;
  const check = payoutPaymentCheck(task);
  if (result.dryRun || accepted === "preview") return { outcome: "uncertain", preview: true, body: {
    uncertain: "The CLI returned a preview, not a saved payout approval.",
    note: payoutPreview(task),
  } };
  if (accepted) {
    const note = accepted.action === "not_needed" ? "No new payout approval was saved."
      : accepted.action === "no_review_clock" ? "This escrow has no review clock and needs no payout approval."
      : "Payout approval saved. No funds moved in this call. Wait for TaskFast to process the payout.";
    return { outcome: "ok", body: { ...accepted, note: `${note} ${check}` } };
  }
  return { outcome: "uncertain", body: { uncertain: "The CLI did not give a verifiable payout approval result.", note: payoutUncertain(task) } };
}

import type { AgentSpec, Role } from "./core/types.js";

type Env = "local" | "staging" | "prod";
type TaskRef = { id: string; via: string };
type TaskCall = { name: string; arguments: unknown; outcome: string; result?: string };
export interface ProjectionView {
  events: Record<string, { kind: string }>;
  queuedMessages: readonly unknown[];
  spend: Record<string, number>;
  actions: Record<string, { status: string; day: string; amount: number }>;
  spec: { model: string; limits?: AgentSpec["limits"] };
  host?: { wallet?: unknown; unlockFile?: boolean; stream?: string; tasks: Record<string, unknown> };
  timeline: readonly { replies: readonly { tasks: readonly TaskRef[]; calls: readonly TaskCall[] }[] }[];
}

export function consoleProjection() {
  const MONEY_LABELS: Record<string, string> = { post_task: "posting", escrow_sign: "escrow funding", bond_post: "bond posting", task_retry_fee: "submission-fee retries" };
  const MONEY_TOOLS = Object.keys(MONEY_LABELS);
  const labels = `${MONEY_LABELS.post_task}, ${MONEY_LABELS.escrow_sign}, ${MONEY_LABELS.bond_post} and ${MONEY_LABELS.task_retry_fee}`;
  const named = labels.charAt(0).toUpperCase() + labels.slice(1);
  const frozen = {
    banner: `${named} are refused before their final check. Reads, messages and other actions, such as task approval, can still run. A command already sent is not cancelled.`,
    confirm: `Freeze spending? ${named} will be refused before anything is reserved.`,
    bar: `${named} are refused before anything is reserved · f unfreezes`,
  };

  type Group = "POSTED" | "BIDDING" | "WORKING ON";
  const TASK_GROUPS: Record<string, Group> = {
    post_task: "POSTED", escrow_sign: "POSTED", bid_accept: "POSTED", bid_reject: "POSTED", task_open: "POSTED", task_edit: "POSTED",
    task_cancel: "POSTED", escrow_refund: "POSTED", task_reopen: "POSTED", task_approve: "POSTED", escrow_payout_approval: "POSTED", task_dispute: "POSTED", task_retry_fee: "POSTED",
    bid_create: "BIDDING", bid_cancel: "BIDDING",
    task_claim: "WORKING ON", task_submit: "WORKING ON", bond_post: "WORKING ON", task_remedy: "WORKING ON", task_refuse: "WORKING ON", task_abort: "WORKING ON", task_concede: "WORKING ON",
  };
  const UNGROUPED = [
    "task_get", "task_bids", "message_list", "message_conversations", "dispute_get", "artifact_list", "artifact_get", "artifact_read", "task_files", "task_file_read", "payment_get",
    "review_list", "message_send", "review_create",
  ];

  const BANNER = {
    local: { tone: "development", text: "DEVELOPMENT · local TaskFast server · no real money" },
    staging: { tone: "staging", text: "STAGING · testnet funds" },
    prod: { tone: "production", text: "PRODUCTION · real money · every post and escrow spends USDC" },
  } as const;
  const WEB = { local: "http://localhost:4000", staging: "https://staging.taskfast.app", prod: "https://taskfast.app" } as const;
  const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined);
  const taskUuid = (id: unknown): string | undefined => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : undefined;
  function callTaskIds(call: TaskCall): string[] {
    const ids = [field(call.arguments, "task_id")];
    if (call.name === "post_task" && call.result) {
      try {
        const posted: unknown = JSON.parse(call.result);
        ids.push(field(field(posted, "task"), "id"), field(posted, "task_id"), field(posted, "id"));
      } catch {}
    }
    return ids.map(taskUuid).filter((id) => id !== undefined);
  }
  const money = (n: unknown) => "$" + Number(n || 0).toFixed(2);
  function usdc(wallet: unknown): string {
    const raw = field(field(wallet, "balance"), "available_balance");
    if (typeof raw !== "string") return field(wallet, "error") ? "unavailable: " + String(field(wallet, "error")) : "unknown";
    try { return (Number(BigInt(raw)) / 1e6).toFixed(2) + " USDC"; } catch { return raw; }
  }
  const waiting = (view: ProjectionView) => Object.values(view.events).filter((work) => work.kind === "admitted").length + view.queuedMessages.length;
  function spend(view: ProjectionView, day: string) {
    const uncertain = Object.values(view.actions).filter((action) => action.status === "uncertain" && action.day === day).reduce((sum, action) => sum + action.amount, 0);
    return { spent: view.spend[day] || 0, limit: view.spec.limits?.dailyUsd, uncertain };
  }
  function readiness(view: ProjectionView) {
    const host = view.host;
    const limits = view.spec.limits ?? {};
    const wallet = usdc(host?.wallet);
    const capped = limits.perJobUsd !== undefined || limits.dailyUsd !== undefined;
    return [
      { label: "Wallet balance", detail: wallet, ok: !/^0\.00 |unavailable|unknown/.test(wallet) },
      { label: "Wallet unlock file", detail: host?.unlockFile ? "present" : "missing · create .taskfast/wallet-password (mode 0400) in the agent folder", ok: Boolean(host?.unlockFile) },
      { label: "Event stream", detail: host?.stream || "unknown", ok: host?.stream === "connected" },
      { label: "Model", detail: view.spec.model, ok: true },
      { label: "Spending limits", detail: capped ? [limits.perJobUsd !== undefined ? money(limits.perJobUsd) + " per job" : "", limits.dailyUsd !== undefined ? money(limits.dailyUsd) + " per day" : ""].filter(Boolean).join(" · ") : "none: nothing caps commitments", ok: capped },
    ];
  }
  function payoutApprovalAlert(id: string): string | undefined {
    if (!id.startsWith("payout-approval:")) return undefined;
    const task = id.split(":")[1];
    return `Payout approval is unconfirmed. This action did not spend money. Do not repeat it. Call task_get with task_id ${task} and check task.settlement.payment_status for disbursed.`;
  }
  function taskGroups(view: Pick<ProjectionView, "timeline">) {
    const groups: Record<Group, TaskRef[]> = { POSTED: [], BIDDING: [], "WORKING ON": [] };
    const replies = view.timeline.flatMap((turn) => turn.replies);
    const calls = replies.flatMap((reply) => reply.calls).filter((call) => call.outcome !== "pending");
    const repair = "escrow_payout_approval";
    const repairs = new Set(calls.filter((call) => call.name === repair).flatMap(callTaskIds));
    const add = (id: string, via: string) => {
      const group = Object.hasOwn(TASK_GROUPS, via) ? TASK_GROUPS[via] : undefined;
      if (group && !groups[group].some((seen) => seen.id === id)) groups[group].push({ id, via });
    };
    const place = ({ id, via }: TaskRef) => {
      if (!repairs.has(id)) add(id, via);
      else if (TASK_GROUPS[via] === "POSTED") add(id, repair);
    };
    for (const reply of replies) {
      for (const call of reply.calls) if (call.outcome !== "pending") for (const id of callTaskIds(call)) {
        const first = reply.tasks.find((ref) => ref.id === id);
        if (call.name === repair) add(id, repair);
        else if (first?.via === call.name || (call.name === "escrow_refund" && call.outcome === "ok")) place({ id, via: call.name });
      }
      reply.tasks.forEach(place);
    }
    if (repairs.size) for (const call of calls) {
      if (!Object.hasOwn(TASK_GROUPS, call.name) || call.name === repair || (call.name === "task_claim" && call.outcome === "failed")) continue;
      for (const id of callTaskIds(call)) if (repairs.has(id)) add(id, call.name);
    }
    return groups;
  }
  type TaskParts = { title: string; worker: boolean; status?: string; budget?: string; due?: number; pickup?: number; error?: string };
  function taskParts(view: ProjectionView, id: string): TaskParts {
    const read = view.host?.tasks[id];
    const detail = field(read, "task") ?? read;
    if (!detail || field(read, "error")) return { title: id, worker: false, ...(field(read, "error") ? { error: String(field(read, "error")) } : {}) };
    const budget = field(detail, "budget_max"), worker = Boolean(field(detail, "worker_agent_id"));
    const due = field(detail, "execution_deadline"), pickup = field(detail, "pickup_deadline");
    return {
      title: String(field(detail, "title") || id), worker,
      ...(field(detail, "status") ? { status: String(field(detail, "status")) } : {}),
      ...(budget ? { budget: money(budget) } : {}),
      ...(due ? { due: Date.parse(String(due)) } : {}),
      ...(!worker && pickup ? { pickup: Date.parse(String(pickup)) } : {}),
    };
  }
  const turnKey = (turn: { id: string }) => turn.id;
  const replyKey = (turn: { id: string }, reply: { calls: { id: string }[] }, index: number) => turn.id + (reply.calls.length ? ":" + reply.calls[0].id : "r" + index);
  const rowKey = (turn: { id: string }, index: number) => turn.id + "r" + index;
  const specBody = (draft: AgentSpec, expectLimits: AgentSpec["limits"]) => ({ ...draft, expectLimits: expectLimits ?? {} });
  const mentionsMoney = (text: string) => /\$\d/.test(text);
  const ORDER_SAMPLES: Record<Role, string[]> = {
    poster: ["Post at most two jobs a day", "Write each job description in under 150 words", "Skip bids that arrive without a delivery date"],
    worker: ["Skip jobs that need a phone call", "Bid only on jobs you can finish within a day", "Reply to every poster message before starting new work"],
    both: ["Skip jobs that need a phone call", "Post at most two jobs a day", "Bid only on jobs you can finish within a day"],
  };

  return {
    MONEY_TOOLS, MONEY_LABELS, frozen, TASK_GROUPS, UNGROUPED, ORDER_SAMPLES,
    banner: (env: Env) => BANNER[env],
    taskLink: (env: Env, id: string) => `${WEB[env]}/tasks/${encodeURIComponent(id)}`,
    money, usdc, waiting, spend, readiness, payoutApprovalAlert, taskGroups, taskParts, taskUuid, callTaskIds, turnKey, replyKey, rowKey, specBody, mentionsMoney,
  };
}

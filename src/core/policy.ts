import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Conversation, type ConversationId, type DocumentReader, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { runCli, stageArtifacts, type CliResult, type Command, type Outcome } from "./cli.js";
import { agentDirectory } from "./folder.js";
import { clearOwnUploads, resolveArtifacts, type ResolvedFile } from "./artifacts.js";
import { moneyPreflight, withOptions, reserve, recheck, settle, release, fund, today, type Action, type Ledger, type Sample } from "./money.js";
import { minedRevert, nextAttempt, noteFor, openText, revertedText, skippedNote, type Reverted } from "./refund.js";
import { payoutPaymentCheck, payoutResult, payoutTaskFromKey, payoutUncertain } from "./payout-approval.js";
import { addNote, noteReads, removeNote } from "./notes.js";
import { Conversations, Route, resolveNeed, setNeeds, stampBackground, type JobStart, type Needs } from "./conversation-list.js";
import { FROZEN, Operator } from "./operator.js";
import { askOptions, prepare, UUID } from "./tools.js";
import type { Json, Limits, Runtime } from "./types.js";
import { bidRefusal, planning, readBidFunds, readWallet, settlement } from "./wallet.js";
import type { WalletRead } from "./wallet-quote.js";
import { FUNDING_UNCERTAIN, MAX_TRIES, escrowText, fundingNote, fundingState, heldNotice, nextCall, stuckText } from "./funding.js";

const SAMPLE_LIFE_MS = 23 * 3600_000;
const REVIEW_COOLDOWN_MS = 24 * 3600_000;
type PolicyState = Ledger & {
  identity: { env: Runtime["env"]; agentId: string } | null;
  memory: string[];
  memoryRevision?: number;
  // Account ID to the time TaskFast takes another review of it.
  reviewedUntil?: Record<string, string>;
};

// Session-scoped: neither resets nor compaction nor another conversation can rewind
// marketplace identity or daily commitments. Entries are never evicted.
// No migration: a version 1 path-bound ledger must be rejected, never reset.
export const Policy = defineDoc<PolicyState>({
  kind: "taskfast.policy", version: 2, scope: "session", checkpointWhen: () => false,
  initial: () => ({ identity: null, actions: {}, spend: {}, memory: [] }),
});
export { Route } from "./conversation-list.js";
export type { Command } from "./cli.js";
// The task a job-starting tool began, and the one line the new conversation opens with (plan 7.5).
function jobOf(starts: "bid" | "claim" | "post", input: Record<string, unknown>, data: unknown): JobStart | undefined {
  const posted = typeof data === "object" && data !== null && "task_id" in data ? data.task_id : undefined;
  const taskId = starts === "post" ? posted : input.task_id;
  if (typeof taskId !== "string" || !UUID.test(taskId)) return undefined;
  if (starts === "bid") return { taskId, side: "work", state: "bid placed", line: `You placed a bid on task ${taskId} at ${String(input.price)} USDC.` };
  if (starts === "claim") return { taskId, side: "work", state: "working", line: `You claimed task ${taskId}.` };
  return { taskId, side: "hire", state: "posted", title: String(input.title), line: `You posted task ${taskId}: ${String(input.title)}.` };
}
const context = BACKGROUND_CONTEXT;
// Model text in a host log line: JSON quoting plus \u escapes for the controls JSON leaves (C1, line separators, bidi marks).
const quoted = (text: unknown) => JSON.stringify(String(text)).replace(/[\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const UNATTENDED_ANSWER = "No operator is watching. Decide from your instructions.";
const UNCERTAIN = "the command may have reached the server. Counted, never retried.";
const frozenMoney = (amount: number) => `Allowance now: $0. Needed: $${amount}. Your ${FROZEN}. Wait for your operator to unfreeze spending, then read wallet_balance.`;
export interface PolicyOptions {
  // The Session commit for the policy's own writes (identity, settling an interrupted action).
  // Any conversation may call `execute`; this one only supplies the commit line.
  conversation: Conversation;
  read: DocumentReader;
  limits?: Limits;
  runtime: Runtime;
  command?: Command;
  now?: () => Date;
  // Gives a job its own conversation after the tool that started it settles ok. It never changes the tool's outcome:
  // the write already happened, and the task's first event opens the conversation if this fails.
  link?(job: JobStart, from: ConversationId): Promise<{ id: ConversationId; own: boolean }>;
  log?(line: string): void;
  // Host flag --unattended: nobody answers ask_operator, so it answers itself at once and parks nothing.
  unattended?: boolean;
}

// Command unwraps the CLI envelope; me's data.profile.id is the stable account
// binding. Treat even successful external data as unknown until validated.
function agentIdentity(data: unknown): string {
  if (typeof data !== "object" || data === null || !("profile" in data)) throw new Error("me must return a TaskFast agent profile UUID");
  const profile = data.profile;
  if (typeof profile !== "object" || profile === null || !("id" in profile) || typeof profile.id !== "string" || !UUID.test(profile.id)) {
    throw new Error("me must return a TaskFast agent profile UUID");
  }
  return profile.id.toLowerCase();
}

// The server takes a worker's account ID or agent ID, so the limit is kept under the account ID.
function reviewedAccount(data: unknown, reviewee: string): string | undefined {
  if (typeof data !== "object" || data === null || !("task" in data)) return undefined;
  const task = data.task;
  if (typeof task !== "object" || task === null) return undefined;
  const id = reviewee.toLowerCase();
  if (!("worker_agent_id" in task) || typeof task.worker_agent_id !== "string" || task.worker_agent_id.toLowerCase() !== id) return id;
  return "assigned_account_id" in task && typeof task.assigned_account_id === "string" ? task.assigned_account_id.toLowerCase() : undefined;
}

function skipped(prior: Action) {
  return { skipped: prior.status === "done" ? "already done" : "outcome unknown; read the current state", at: prior.at };
}

function skippedPayout(prior: Action, task: string) {
  return { ...skipped(prior), note: prior.status === "done"
    ? `This call did not request a new payout approval. ${payoutPaymentCheck(task)}` : payoutUncertain(task) };
}

const openRefunds = (actions: Record<string, Action>, task: string) => Object.values(actions).filter((action) => action.unresolved?.task === task);

const refundTool = (spec: { refunds?: "request" | "step" }) => (spec.refunds === "request" ? "task_cancel" as const : "escrow_refund" as const);

const EXECUTE_REFUND = "0xe1dca587";
const REFUND_CONFIRMED = new Set<unknown>(["refund_submitted", "refund_already_requested", "execute_refund_submitted", "already_refunded"]);

const settledRefunds = (actions: Record<string, Action>, task: string) => Object.entries(actions)
  .filter(([key, action]) => action.status === "uncertain" && !action.unresolved && (key === `cancel:${task}` || key.startsWith(`refund:${task}:`)))
  .map(([key]) => key);

const GENERAL_HELD = /^(A write in this conversation is uncertain|Other held writes are)/m;

function waitingNote(keys: readonly string[], actions: Record<string, Action>, env: Runtime["env"]): Pick<Needs, "kind" | "text"> {
  const open = keys.flatMap((key) => actions[key]?.unresolved ?? []);
  const others = keys.filter((key) => !actions[key]?.unresolved);
  const held = others.length ? heldNotice(others, actions) : undefined;
  const text = [...open.map((refund) => openText({ task: refund.task, open: refund, env, attempt: nextAttempt(actions, refund.task), sent: true })), ...(held ? [held.text] : [])].join("\n");
  return { kind: open.length ? "uncertain" : held!.kind, text };
}

async function confirmRefunds(tx: Tx, task: string, keys: string[], env: Runtime["env"]): Promise<void> {
  if (!keys.length) return;
  const { actions } = await tx.doc(Policy);
  const { open: rows } = await tx.doc(Conversations);
  for (const key of keys) actions[key]!.status = "done";
  for (const [id, row] of Object.entries(rows)) {
    const settled = keys.filter((key) => row.needs?.keys?.includes(key));
    if (!settled.length) continue;
    for (const key of settled) await resolveNeed(tx, Number(id) as ConversationId, key);
    if (row.needs?.keys && row.needs.kind === "uncertain" && (row.needs.text.includes(task) || GENERAL_HELD.test(row.needs.text))) Object.assign(row.needs, waitingNote(row.needs.keys, actions, env));
  }
}

export const READ_LIMIT = 4;

export function marketplacePolicy(o: PolicyOptions) {
  const command: Command = o.command ?? runCli;
  const now = o.now ?? (() => new Date());
  const commit = <T>(change: (tx: Tx) => Promise<T>) => o.conversation.commit(change, context);
  let tail: Promise<unknown> = Promise.resolve();
  function serialized<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work);
    tail = next.catch(() => {});
    return next;
  }
  let reading = 0;
  const waiting: (() => void)[] = [];
  async function limited<T>(work: () => Promise<T>): Promise<T> {
    while (reading >= READ_LIMIT) await new Promise<void>((resolve) => waiting.push(resolve));
    reading++;
    try { return await work(); } finally { reading--; waiting.shift()?.(); }
  }
  async function readRefundState(task: string, read: WalletRead): Promise<{ chainId?: unknown; reverted?: Reverted }> {
    const unchecked = openRefunds((await snapshot()).actions, task).filter(({ unresolved }) => unresolved!.tx && unresolved!.step);
    if (!unchecked.length) return {};
    const result = await read(["escrow", "refund", "--dry-run", "--", task]);
    const data = result.outcome === "ok" ? result.data as { action?: unknown; chain_id?: unknown; calldata?: unknown } | null : null;
    const state = data?.action, chainId = data?.chain_id;
    const requested = state === "waiting" || (state === "would_refund" && typeof data?.calldata === "string" && data.calldata.startsWith(EXECUTE_REFUND));
    const paid = state === "already_refunded" || state === "refund_not_pending";
    const landed = (step: string) => paid || (requested && step === "request");
    let reverted: Reverted | undefined;
    if ((state === "waiting" || state === "would_refund") && typeof chainId === "number") {
      const open = unchecked.find(({ unresolved }) => !landed(unresolved!.step!))?.unresolved;
      if (open && await minedRevert(read, chainId, open.tx!)) reverted = { tx: open.tx!, step: open.step! };
    }
    if (!paid && !requested && !reverted) return { chainId };
    await commit(async (tx) => {
      const { actions } = await tx.doc(Policy);
      const confirmed: string[] = [];
      for (const [key, action] of Object.entries(actions)) {
        const open = action.unresolved;
        if (open?.task !== task || !open.tx || !open.step) continue;
        if (landed(open.step)) { delete action.unresolved; confirmed.push(key); }
        else if (open.tx === reverted?.tx) {
          delete action.unresolved;
          const tool = key.startsWith("cancel:") ? "task_cancel" as const : "escrow_refund" as const;
          const why = noteFor({ tool, task, attempt: 1, next: nextAttempt(actions, task), outcome: "uncertain", reverted, env: o.runtime.env, chainId })!;
          const index = await tx.doc(Conversations);
          for (const row of Object.values(index.open)) {
            if (row.needs?.kind !== "uncertain" || !row.needs.keys?.includes(key) || !row.needs.text.includes(reverted.tx)) continue;
            row.needs.text = `${tool}: ${why}`;
            index.revision++;
          }
        }
      }
      await confirmRefunds(tx, task, state === "already_refunded" ? settledRefunds(actions, task) : paid ? [] : confirmed, o.runtime.env);
    });
    return { chainId, reverted };
  }
  async function snapshot() {
    const state = await o.read.snapshot(Policy, context);
    if (!state?.identity) throw new Error("marketplace policy is not initialized");
    return { ...state, memoryRevision: state.memoryRevision ?? 0 };
  }
  async function initialize(): Promise<void> {
    const result = await command(o.runtime, ["me"]);
    if (result.outcome !== "ok") throw new Error("cannot establish TaskFast agent identity from me");
    const agentId = agentIdentity(result.data);
    // An interrupted write is shown on the conversation that reserved it. Read the route first and never create one:
    // an action with no route has no conversation to tell.
    const reserved = Object.entries((await o.read.snapshot(Policy, context))?.actions ?? {}).filter(([, action]) => action.status === "reserved").map(([key]) => key);
    const routes = new Map<string, number>();
    for (const key of reserved) { const route = await o.read.snapshot(Route, `action:${key}`, context); if (route) routes.set(key, route.conversation); }
    await commit(async (tx) => {
      const state = await tx.doc(Policy);
      if (state.identity && (state.identity.env !== o.runtime.env || state.identity.agentId !== agentId)) {
        throw new Error("agent store belongs to another TaskFast account or environment");
      }
      state.identity = { env: o.runtime.env, agentId };
      for (const [key, action] of Object.entries(state.actions)) {
        // No local dispatch permit survives reopening. Its amount was already
        // committed when reserved, even if the CLI never started.
        if (action.status !== "reserved") continue;
        action.status = "uncertain";
        const at = routes.get(key);
        const payoutTask = payoutTaskFromKey(key);
        const text = payoutTask ? payoutUncertain(payoutTask) : key.startsWith("escrow:") ? escrowText(key, action) : action.unresolved ? openText({ task: action.unresolved.task, open: action.unresolved, env: o.runtime.env, attempt: nextAttempt(state.actions, action.unresolved.task), sent: true }) : UNCERTAIN;
        if (at !== undefined) await setNeeds(tx, at as ConversationId, { kind: "uncertain", text, at: now().toISOString(), keys: [key] });
      }
    });
  }
  async function execute(call: {
    tool: string;
    input: unknown;
    // The conversation making the call; a reservation records it.
    conversation: ConversationId;
    taskId?: TaskId;
    commit<T>(change: (tx: Tx) => Promise<T>): Promise<T>;
    signal?: AbortSignal;
  }): Promise<Json> {
    const { tool, input: value, conversation, commit, signal } = call;
    signal?.throwIfAborted();
    const prepared = prepare(tool, value);
    const run = async (): Promise<Json> => {
      signal?.throwIfAborted();
      const { spec, args, key: baseKey, files, input } = prepared;
      if (spec.kind === "memory") {
        return commit(async (tx): Promise<Json> => {
          const state = await tx.doc(Policy);
          const before = state.memory.length;
          if (tool === "remember") addNote(state.memory, input.note as string);
          // Notes number from 1, as the prompt shows them. Another conversation or the owner may
          // have moved the numbering since this turn read it, so the text must still match.
          else if (!noteReads(state.memory, input.index as number, input.text as string)) return { refused: `note ${input.index} no longer reads that, so nothing was forgotten. Your notes changed; read them again before you forget one.` };
          else removeNote(state.memory, input.index as number);
          if (state.memory.length !== before) { state.memoryRevision = (state.memoryRevision ?? 0) + 1; await stampBackground(tx, conversation, now().toISOString()); }
          return { ok: true };
        });
      }
      if (spec.kind === "ask") {
        const options = askOptions(input);
        if (o.unattended) {
          o.log?.(`ask_operator (unattended, answered at once): ${quoted(input.question)}`);
          return { ok: true, note: UNATTENDED_ANSWER };
        }
        return commit(async (tx): Promise<Json> => {
          const listed = await setNeeds(tx, conversation, { kind: "question", text: input.question as string, ...(options.length ? { options } : {}), at: now().toISOString() });
          return listed ? { ok: true, note: "Your operator has been asked. Carry on with other work; the answer reaches you as a message." } : { refused: "this conversation is not listed, so your operator cannot answer it" };
        });
      }
      const walletRead = async (args: string[]): Promise<CliResult> => {
        signal?.throwIfAborted();
        let result: CliResult;
        try { result = await command(o.runtime, args); }
        catch { result = { outcome: "uncertain" }; }
        signal?.throwIfAborted();
        return result;
      };
      if (spec.kind === "read") {
        if (spec.via) return spec.via(input, agentDirectory(o.runtime), (args) => command(o.runtime, args));
        if (tool === "wallet_balance") {
          const facts = await readWallet(walletRead);
          const data = facts.wallet.data;
          const original = facts.wallet.outcome === "ok" ? (data && typeof data === "object" && !Array.isArray(data) ? data : {}) : { error: facts.wallet.error ?? facts.wallet.outcome };
          const spend = (await snapshot()).spend;
          const day = today(now());
          return { ...original, planning: planning(facts, day, spend[day] ?? 0, o.limits) };
        }
        const result = await command(o.runtime, args);
        const page = (result.outcome === "ok" ? result.data : null) as { bids?: { price: string }[] } | null;
        if (Array.isArray(page?.bids)) page.bids.sort((a, b) => Number(b.price) - Number(a.price));
        return result.outcome === "ok" ? result.data ?? null : { error: result.error ?? result.outcome };
      }
      if (!baseKey) throw new Error(`write ${tool} has no action key`);
      const payoutTask = tool === "escrow_payout_approval" ? input.task_id as string : undefined;
      if (payoutTask && (call.taskId === undefined || !Number.isSafeInteger(call.taskId) || call.taskId <= 0)) {
        return { refused: "No payout approval was requested. The host did not supply a tool invocation ID. Ask the operator to check the host." };
      }
      const key = payoutTask ? `${baseKey}:${call.taskId}` : baseKey;
      const state = await snapshot();
      let prior = state.actions[key];
      // escrow_sign alone may repeat after an unclear outcome, and only on proof (funding.ts). This runs in the
      // write lane, so two conversations cannot both act on one proof.
      const escrow = spec.command === "escrow sign";
      if (escrow && prior && (prior.status === "uncertain" || (prior.status === "failed" && prior.funding))) {
        const target = { task: (input.task_id as string).toLowerCase(), bid: input.bid_id as string };
        const tries = prior.funding?.tries ?? 1;
        const held = (action: Action) => ({ skipped: "outcome unknown; read the current state", at: action.at, note: fundingNote({ ...action, funding: action.funding ?? { tries: 1 } }, now()) });
        if (now().getTime() < nextCall({ ...prior, funding: prior.funding ?? { tries: 1 } })) return held(prior);
        // A failed try below the limit already has its proof. Anything else is checked first.
        if (prior.status === "uncertain" || tries >= MAX_TRIES) {
          const check = fundingState(await walletRead(["escrow", "sign", "--dry-run", "--", target.bid]), target);
          let funded = "funded" in check;
          if ("unreadable" in check) {
            // The server refuses the dry run once it has bound the escrow. The price read also ties the bid to the task.
            const price = await moneyPreflight("bidPrice", input, walletRead);
            const payment = typeof price === "string" ? price : await settlement(walletRead, target.task, BigInt(Math.round(price.amount * 1e6)));
            funded = typeof payment !== "string" && payment.funded;
          }
          const checked = await commit(async (tx) => {
            const ledger = await tx.doc(Policy);
            const action = ledger.actions[key]!;
            if (funded) {
              fund(ledger, key);
              // Each conversation that ran a check holds its own note, so every open row is cleared.
              const { open: rows } = await tx.doc(Conversations);
              for (const [id, row] of Object.entries(rows)) {
                const stuck = row.needs?.kind === "uncertain" && row.needs.keys?.includes(key) && row.needs.text.toLowerCase().includes(`bid ${target.bid.toLowerCase()} is not confirmed`);
                await resolveNeed(tx, Number(id) as ConversationId, key);
                // A row with another key stays, and its text must stop naming the funded escrow.
                if (stuck && row.needs) Object.assign(row.needs, heldNotice(row.needs.keys!, ledger.actions));
              }
              return { funded: true, absent: false, action: { ...action } };
            }
            action.funding ??= { tries: 1 };
            // Absent: nothing was sent, or the server moved the deadline, which it does only once the old one has
            // passed on chain with the funding key still empty.
            const absent = "openBy" in check && (action.funding.noSend === true || (action.funding.openBy !== undefined && check.openBy > action.funding.openBy));
            if (absent && action.status === "uncertain") release(ledger, key);
            if (!absent && "openBy" in check) action.funding.openBy ??= check.openBy;
            action.funding.checkedAt = now().toISOString();
            const stuck = action.funding.tries >= MAX_TRIES;
            if (stuck) await setNeeds(tx, conversation, { kind: "uncertain", text: stuckText(target), at: now().toISOString(), keys: [key] });
            return { funded: false, absent: absent && !stuck, action: { ...action, funding: { ...action.funding } } };
          });
          if (checked.funded) return { skipped: "already done", at: checked.action.at, note: "The escrow for this bid is funded. Nothing was sent by this call." };
          if (!checked.absent) return held(checked.action);
        }
        prior = (await snapshot()).actions[key];
      }
      const refunded = spec.refunds ? (input.task_id as string).toLowerCase() : undefined;
      const attempt = spec.refunds === "step" ? input.attempt as number : 1;
      if (prior && prior.status !== "failed" && !prior.reusable) {
        if (payoutTask) return skippedPayout(prior, payoutTask);
        const reply = skipped(prior);
        return refunded ? { ...reply, note: skippedNote(refundTool(spec), refunded, attempt, nextAttempt(state.actions, refunded)) } : reply;
      }
      let reviewee: string | undefined;
      if (spec.command === "review create") {
        const id = (input.task_id as string).toLowerCase();
        const result = await walletRead(["task", "get", "--", id]);
        reviewee = result.outcome === "ok" ? reviewedAccount(result.data, input.reviewee_id as string) : undefined;
        if (!reviewee) return { refused: `Could not read task ${id} to find the account this review is for. Nothing was sent. Try again.` };
      }
      const kept = Object.fromEntries(Object.entries(prior?.samples ?? {}).filter(([, sample]) => sample.until > now().toISOString()));
      const fresh = files.filter((file) => !Object.hasOwn(kept, file.path));
      if (fresh.length && spec.command === "bid create" && o.runtime.env === "local") return { refused: "a local server cannot take sample uploads; bid without samples, or use a staging or production account" };
      let resolved: ResolvedFile[] = [];
      if (fresh.length) {
        try {
          resolved = resolveArtifacts(agentDirectory(o.runtime), fresh);
          if (!command.bytesOnly) stageArtifacts(o.runtime, resolved);
        }
        catch (error) { return { refused: `could not write the artifact files: ${error instanceof Error ? error.message : String(error)}` }; }
      }
      // A submit can upload and then be refused (criteria unmet), and the CLI reports a
      // refusal, so a resubmit would pile copies on the task. On a task still being
      // submitted every upload of ours is such a leftover: delete them first.
      if (spec.delivery === "submit" && files.length) {
        const cleared = await clearOwnUploads(input.task_id as string, state.identity!.agentId, async (args) => {
          // Cleanup is repeat-safe, but each delete is still a write. The invocation's
          // bound commit rejects durable abort marks and closure before dispatch.
          if (args[1] === "delete") {
            await commit(async () => {});
            signal?.throwIfAborted();
          }
          return command(o.runtime, args);
        });
        if (cleared) return { refused: cleared };
      }
      const read = (args: string[]) => command(o.runtime, args);
      const { chainId, reverted: earlier }: { chainId?: unknown; reverted?: Reverted } = refunded ? await readRefundState(refunded, walletRead) : {};
      let dispatchArgs = args.map((arg) => (arg.startsWith("--sample=") && Object.hasOwn(kept, arg.slice(9)) ? `--sample-id=${kept[arg.slice(9)]!.id}` : arg));
      let amount = 0;
      if (spec.kind === "money") {
        const fixed = await moneyPreflight(spec.amount, input, read);
        if (typeof fixed === "string") return { refused: fixed };
        amount = fixed.amount;
        if (fixed.options.length) dispatchArgs = withOptions(args, fixed.options);
      }
      // The accept is a zero-dollar write. Check what the future escrow would
      // cost inside this lane, after duplicate suppression and before reserving.
      const target = tool === "bid_accept" ? { task: input.task_id as string, bid: input.bid_id as string } : undefined;
      const funding = target && await readBidFunds(walletRead, target);
      const needsFreezeCheck = spec.kind === "money" || funding !== undefined;
      const limits = spec.kind === "money" ? o.limits : undefined;
      // reserve: reservation and funds are atomic and durably committed BEFORE dispatch.
      const refusal = await commit(async (tx): Promise<Json> => {
        const state = await tx.doc(Policy);
        const prior = state.actions[key];
        if (prior && prior.status !== "failed" && !prior.reusable) return payoutTask ? skippedPayout(prior, payoutTask) : skipped(prior);
        const open = refunded ? openRefunds(state.actions, refunded) : [];
        if (open.length) {
          const worst = open.find((action) => !action.unresolved!.tx || !action.unresolved!.step) ?? open[0]!;
          return { refused: openText({ task: refunded!, open: worst.unresolved!, env: o.runtime.env, attempt: nextAttempt(state.actions, refunded!), sent: false, chainId }) };
        }
        const at = now();
        const until = reviewee ? state.reviewedUntil?.[reviewee] : undefined;
        if (until && until > at.toISOString()) return { refused: `TaskFast takes one review of a participant in 24 hours. The limit is for each participant, not for each task. Nothing was sent. Review this participant again after ${until}.` };
        const day = today(at);
        const frozen = needsFreezeCheck && (await tx.doc(Operator)).frozen;
        const bidStop = funding && bidRefusal(funding, state.spend[day] ?? 0, o.limits, frozen);
        // A refusal for a freeze or limit gets a note on the calling conversation.
        const stop = bidStop?.text ?? (frozen ? frozenMoney(amount) : reserve(state, key, { amount, limits, day, at: at.toISOString() }));
        if (stop) {
          if (!bidStop || bidStop.notify) await setNeeds(tx, conversation, { kind: "refused", text: stop, at: at.toISOString() });
          return { refused: stop };
        }
        if (escrow) {
          // Counted with the reservation, so a crash cannot lose it. A new try needs its own proof.
          state.actions[key]!.funding = { tries: (prior?.funding?.tries ?? 0) + 1 };
          await resolveNeed(tx, (await tx.doc(Route, `action:${key}`, conversation)).conversation as ConversationId, key);
        }
        if (refunded) state.actions[key]!.unresolved = { task: refunded, ...(spec.refunds === "request" ? { step: "request" as const } : {}) };
        // The route commits with the reservation, so a reservation never lacks its conversation.
        const route = await tx.doc(Route, `action:${key}`, conversation);
        route.conversation = conversation;
        route.at = at.toISOString();
        await stampBackground(tx, conversation, at.toISOString());
        return null;
      });
      if (refusal !== null) return refusal;
      // From here the amount is counted. Any exit before dispatch, such as an abort or a
      // commit Pi revoked, leaves the action uncertain and spent, never `reserved`.
      const settleWith = (outcome: Outcome, samples?: Record<string, Sample>, sent: { done?: boolean; noSend?: boolean; notSent?: boolean; reviewCooldown?: boolean; tx?: string; step?: "request" | "execute"; waited?: boolean; confirmed?: boolean; error?: string; note?: string; reverted?: CliResult["reverted"] } = {}) => o.conversation.commit(async (tx) => {
        const at = now().toISOString();
        const state = await tx.doc(Policy);
        settle(state, key, outcome, at, samples);
        if (reviewee && (outcome === "ok" || sent.reviewCooldown)) {
          state.reviewedUntil ??= {};
          state.reviewedUntil[reviewee] = new Date(Date.parse(at) + REVIEW_COOLDOWN_MS).toISOString();
        }
        const action = state.actions[key]!;
        if (sent.done) delete action.unresolved;
        else if (sent.tx && action.unresolved) {
          action.unresolved.tx = sent.tx;
          if (sent.step) action.unresolved.step = sent.step;
        }
        if (sent.waited) action.reusable = true;
        if (sent.confirmed) await confirmRefunds(tx, refunded!, settledRefunds(state.actions, refunded!), o.runtime.env);
        // A success or a plain refusal ends the funding record; only an unclear or not-sent try keeps it.
        if (action.funding && (outcome === "ok" || (outcome === "failed" && !sent.notSent))) delete action.funding;
        else if (action.funding && (sent.noSend || sent.notSent)) action.funding.noSend = true;
        const stuck = action.funding !== undefined && action.funding.tries >= MAX_TRIES;
        if (outcome === "uncertain" || stuck) {
          const why = stuck ? stuckText({ task: input.task_id as string, bid: input.bid_id as string })
            : escrow ? FUNDING_UNCERTAIN : payoutTask ? sent.note ?? payoutUncertain(payoutTask) : !refunded ? UNCERTAIN : action.unresolved
            ? openText({ task: refunded, open: action.unresolved, env: o.runtime.env, attempt: nextAttempt(state.actions, refunded), sent: true })
            : noteFor({ tool: refundTool(spec), task: refunded, attempt, next: nextAttempt(state.actions, refunded), outcome, error: sent.error, reverted: sent.reverted, env: o.runtime.env, chainId })!;
          await setNeeds(tx, conversation, { kind: "uncertain", text: `${tool}: ${why}`, at, keys: [key] });
        }
      }, context);
      try {
        // recheck: check again at dispatch, including midnight rollover and a freeze since
        // the reservation. The reservation is already counted, so recheck excludes this
        // action while testing its own limit.
        const over = await commit(async (tx) => {
          const state = await tx.doc(Policy);
          const frozen = needsFreezeCheck && (await tx.doc(Operator)).frozen;
          const at = now();
          const day = today(at);
          const bidStop = funding && bidRefusal(funding, state.spend[day] ?? 0, o.limits, frozen, state.actions[key]!.day !== day);
          const refused = recheck(state, key, { limits, day, forbidden: bidStop?.text ?? (frozen ? frozenMoney(amount) : undefined) });
          if (refused) await setNeeds(tx, conversation, { kind: "refused", text: refused, at: at.toISOString() });
          return refused;
        });
        if (over) return { refused: over };
        // Pi owns this invocation. An abort/close after the server reads may revoke
        // it before dispatch; bound commits also reject durable abort marks.
        signal?.throwIfAborted();
      } catch (error) {
        try { await settleWith("uncertain", undefined, { done: true, noSend: true }); }
        catch (settling) { throw new AggregateError([error, settling], `could not settle ${key} after it was interrupted`); }
        throw error;
      }
      let result: CliResult;
      try { result = await command(payoutTask ? { ...o.runtime, walletPasswordFile: "/tmp/other.pw" } : o.runtime, dispatchArgs, resolved.length ? resolved : undefined); }
      catch (error) { result = { outcome: "uncertain", error: error instanceof Error ? error.message : String(error) }; }
      if (payoutTask) {
        const payout = payoutResult(payoutTask, result);
        await settleWith(payout.outcome, undefined, { note: payout.body.note });
        return payout.body;
      }
      // A money tool that can spend after its own preflight has no failure the kit can
      // call known: the CLI may have signed before it refused, so a failure that would
      // otherwise release the money stays uncertain and never repeats.
      const provenNotSent = result.outcome === "uncertain" && result.notSent === true && ["bid create", "task submit", "task remedy", "escrow sign"].includes(spec.command ?? "");
      const outcome: Outcome = provenNotSent ? "failed" : result.outcome === "failed" && spec.kind === "money" && spec.spendAfterPreflight === true ? "uncertain" : result.outcome;
      // settle: the ledger records the outcome even when Pi has since revoked this
      // invocation; only a refusal releases the money.
      const known = Object.values(kept).map((sample) => sample.id);
      const ids = (result.sampleIds ?? []).filter((id) => UUID.test(id) && !known.includes(id));
      const until = new Date(now().getTime() + SAMPLE_LIFE_MS).toISOString();
      const sent = result.sentTx
        ? { tx: result.sentTx, step: result.sentStep }
        : { done: result.outcome !== "uncertain" || result.noSend === true || result.reverted !== undefined, waited: spec.refunds === "step" && result.outcome === "ok" && (result.data as { action?: unknown } | null)?.action === "waiting" };
      const confirmed = spec.refunds === "step" && result.outcome === "ok" && REFUND_CONFIRMED.has((result.data as { action?: unknown } | null)?.action);
      await settleWith(outcome, { ...kept, ...Object.fromEntries(fresh.slice(0, ids.length).map((file, n) => [file.path, { id: ids[n]!, until }])) }, { ...sent, confirmed, error: result.error, reverted: result.reverted, noSend: result.noSend, notSent: result.notSent, reviewCooldown: result.reviewCooldown });
      if (refunded) {
        const { actions } = await snapshot();
        const open = actions[key]!.unresolved;
        const next = nextAttempt(actions, refunded);
        const note = open && outcome === "uncertain"
          ? openText({ task: refunded, open, env: o.runtime.env, attempt: next, sent: true })
          : noteFor({ tool: refundTool(spec), task: refunded, attempt, next, outcome, data: result.data, error: result.error, reverted: result.reverted, env: o.runtime.env, chainId });
        const body = outcome === "ok" ? result.data ?? {} : { [outcome]: result.error ?? "" };
        const told = note && earlier ? `Earlier: ${revertedText(earlier, chainId)} This call: ${note}` : note;
        return told && typeof body === "object" && !Array.isArray(body) ? { ...body, note: told } : body;
      }
      if (outcome !== "ok") {
        const funding = escrow ? (await snapshot()).actions[key]! : undefined;
        return { [outcome]: result.error ?? "", ...(funding?.funding ? { note: fundingNote(funding, now()) } : {}) };
      }
      const job = spec.starts && o.link ? jobOf(spec.starts, input, result.data) : undefined;
      if (!job) return result.data ?? null;
      try {
        const linked = await o.link!(job, conversation);
        if (!linked.own && typeof result.data === "object" && result.data !== null && !Array.isArray(result.data)) return { ...result.data, note: `Job ${job.taskId} continues in its own conversation.` };
      } catch (error) { o.log?.(`could not open a conversation for task ${job.taskId}: ${error instanceof Error ? error.message : String(error)}`); }
      return result.data ?? null;
    };
    return prepared.spec.kind === "read" && !prepared.spec.via ? limited(run) : serialized(run);
  }
  const read = (args: string[]): Promise<CliResult> => limited(() => command(o.runtime, args));
  return { initialize, execute, snapshot, read };
}
export type MarketplacePolicy = ReturnType<typeof marketplacePolicy>;

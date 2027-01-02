import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineDoc, type Conversation, type ConversationId, type DocumentReader, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { replyCodes, runCli, stageArtifacts, type CliResult, type Command, type Outcome } from "./cli.js";
import { agentDirectory } from "./folder.js";
import { clearOwnUploads, resolveArtifacts, type ResolvedFile } from "./artifacts.js";
import { moneyPreflight, withOptions, reserve, recheck, settle, release, fund, today, type Action, type Ledger, type Sample } from "./money.js";
import { payoutPaymentCheck, payoutResult, payoutUncertain } from "./payout-approval.js";
import { addNote, noteReads, removeNote } from "./notes.js";
import { Route, stampBackground, type JobStart } from "./conversation-list.js";
import { releaseKeys, setNeeds, updateHeld } from "./needs-you.js";
import { FROZEN, Operator } from "./operator.js";
import { askOptions, prepare, UUID } from "./tools.js";
import type { Json, Limits, Runtime } from "./types.js";
import { bidRefusal, planning, readBidFunds, readWallet } from "./wallet.js";
import { escrowRepeat } from "./escrow-repeat.js";
import { refundProtocol } from "./refund-protocol.js";
import { proofRead, skipped, type Change } from "./write-protocol.js";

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

function skippedPayout(prior: Action, task: string) {
  return { ...skipped(prior), note: prior.status === "done"
    ? `This call did not request a new payout approval. ${payoutPaymentCheck(task)}` : payoutUncertain(task) };
}

const copy = <T>(value: T): T => value && JSON.parse(JSON.stringify(value)) as T;

async function changeOthers(tx: Tx, changes: Record<string, Change>): Promise<void> {
  const ledger = await tx.doc(Policy);
  for (const [key, { held }] of Object.entries(changes)) {
    delete ledger.actions[key]!.unresolved;
    if (held) await updateHeld(tx, ledger, key, held);
  }
  const done = Object.keys(changes).filter((key) => changes[key]!.done);
  for (const key of done) ledger.actions[key]!.status = "done";
  if (done.length) await releaseKeys(tx, ledger, done);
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
        if (at !== undefined) await setNeeds(tx, state, at as ConversationId, { kind: "held", key, fact: {} }, now().toISOString());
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
          const listed = await setNeeds(tx, await tx.doc(Policy), conversation, { kind: "question", text: input.question as string, ...(options.length ? { options } : {}) }, now().toISOString());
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
      const given = { input: { ...input }, now, read: proofRead(walletRead) };
      const protocol = spec.command === "escrow sign" ? escrowRepeat(given) : spec.refunds ? refundProtocol({ ...given, key, env: o.runtime.env, reread: async () => copy((await snapshot()).actions) }) : undefined;
      const check = await protocol?.before(copy(prior), () => copy(state.actions));
      if (check) {
        let applied = prior!;
        if (check.proof || check.funding) applied = await commit(async (tx) => {
          const ledger = await tx.doc(Policy);
          if (check.proof === "funded") {
            fund(ledger, key);
            await releaseKeys(tx, ledger, [key]);
          } else {
            const action = ledger.actions[key]!;
            if (check.funding) {
              action.funding = check.funding;
              action.funding.checkedAt = now().toISOString();
            }
            if (check.proof === "unsent" && action.status === "uncertain") release(ledger, key);
            if (check.held) await setNeeds(tx, ledger, conversation, { kind: "held", key, fact: { tool, ...check.held } }, now().toISOString());
          }
          return copy(ledger.actions[key])!;
        });
        if (check.reply) return check.reply(applied);
        const { others } = check;
        if (others) await o.conversation.commit(async (tx) => changeOthers(tx, others(copy((await tx.doc(Policy)).actions))), context);
        else prior = (await snapshot()).actions[key];
      }
      if (prior && prior.status !== "failed" && !prior.reusable) return payoutTask ? skippedPayout(prior, payoutTask) : skipped(prior);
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
        const claim = protocol?.reserved(copy(prior), () => copy(state.actions));
        if (claim && "refused" in claim) return claim;
        const at = now();
        const until = reviewee ? state.reviewedUntil?.[reviewee] : undefined;
        if (until && until > at.toISOString()) return { refused: `TaskFast takes one review of a participant in 24 hours. The limit is for each participant, not for each task. Nothing was sent. Review this participant again after ${until}.` };
        const day = today(at);
        const frozen = needsFreezeCheck && (await tx.doc(Operator)).frozen;
        const bidStop = funding && bidRefusal(funding, state.spend[day] ?? 0, o.limits, frozen);
        // A refusal for a freeze or limit gets a note on the calling conversation.
        const stop = bidStop?.text ?? (frozen ? frozenMoney(amount) : reserve(state, key, { amount, limits, day, at: at.toISOString() }));
        if (stop) {
          if (!bidStop || bidStop.notify) await setNeeds(tx, state, conversation, { kind: "refused", text: stop }, at.toISOString());
          return { refused: stop };
        }
        if (claim && "tries" in claim) {
          state.actions[key]!.funding = claim;
          await releaseKeys(tx, state, [key]);
        } else if (claim?.unresolved) state.actions[key]!.unresolved = claim.unresolved;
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
      const settleWith = (outcome: Outcome, samples?: Record<string, Sample>, result: CliResult = { outcome }, preview?: boolean) => o.conversation.commit(async (tx) => {
        const at = now().toISOString();
        const state = await tx.doc(Policy);
        settle(state, key, outcome, at, samples);
        if (reviewee && (outcome === "ok" || result.reviewCooldown)) {
          state.reviewedUntil ??= {};
          state.reviewedUntil[reviewee] = new Date(Date.parse(at) + REVIEW_COOLDOWN_MS).toISOString();
        }
        const action = state.actions[key]!;
        const next = protocol?.settled(copy(action.funding), { ...result }, () => copy(state.actions));
        for (const field of ["funding", "unresolved", "reusable"] as const) {
          if (next?.[field]) Object.assign(action, { [field]: next[field] });
          else if (next) delete action[field];
        }
        if (next?.others) await changeOthers(tx, next.others);
        const held = next?.held;
        if (outcome === "uncertain" || held) {
          await setNeeds(tx, state, conversation, { kind: "held", key, fact: {
            tool,
            ...held,
            preview,
          } }, at);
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
          if (refused) await setNeeds(tx, state, conversation, { kind: "refused", text: refused }, at.toISOString());
          return refused;
        });
        if (over) return { refused: over };
        // Pi owns this invocation. An abort/close after the server reads may revoke
        // it before dispatch; bound commits also reject durable abort marks.
        signal?.throwIfAborted();
      } catch (error) {
        try { await settleWith("uncertain", undefined, { outcome: "uncertain", noSend: true }); }
        catch (settling) { throw new AggregateError([error, settling], `could not settle ${key} after it was interrupted`); }
        throw error;
      }
      let result: CliResult;
      try { result = await command(o.runtime, dispatchArgs, resolved.length ? resolved : undefined); }
      catch (error) { result = { outcome: "uncertain", error: error instanceof Error ? error.message : String(error) }; }
      if (payoutTask) {
        const payout = payoutResult(payoutTask, result);
        await settleWith(payout.outcome, undefined, undefined, "preview" in payout);
        return payout.body;
      }
      const { outcome } = result;
      // settle: the ledger records the outcome even when Pi has since revoked this
      // invocation; only a refusal releases the money.
      const known = Object.values(kept).map((sample) => sample.id);
      const ids = (result.sampleIds ?? []).filter((id) => UUID.test(id) && !known.includes(id));
      const until = new Date(now().getTime() + SAMPLE_LIFE_MS).toISOString();
      await settleWith(outcome, { ...kept, ...Object.fromEntries(fresh.slice(0, ids.length).map((file, n) => [file.path, { id: ids[n]!, until }])) }, result);
      const plain = outcome === "ok" ? result.data ?? null : { [outcome]: result.error ?? "" };
      const after = protocol && (spec.refunds || outcome !== "ok") && (await snapshot()).actions;
      const body = after ? protocol.reply({ ...result }, plain, copy(after[key]!), () => copy(after)) : plain;
      if (outcome !== "ok") {
        if (result.serverCode) replyCodes.set(body as object, result.serverCode);
        return body;
      }
      const job = spec.starts && o.link ? jobOf(spec.starts, input, result.data) : undefined;
      if (!job) return body;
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

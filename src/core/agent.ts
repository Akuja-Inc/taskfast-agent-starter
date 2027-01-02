import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { StringEnum, type Message, type Models } from "@earendil-works/pi-ai";
import { arr, num, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import * as piDurable from "@earendil-works/pi-durable";
import { parseWalletPasswordFile, taskfastBin } from "./cli.js";
import { createRegistry, defineExtension, defineTool, LiveDoc, section, type Conversation, type ConversationId, type SessionEnd, type Storage, type SubmissionId, type ToolRegistration, type Tx } from "@earendil-works/pi-durable";
import { stampJob } from "./conversation-list.js";
import { Conversations, NoConversation, openConversations, type ConversationControls, type RunClass } from "./conversations.js";
import { releaseKeys } from "./needs-you.js";
import { openEventWork, type EventWork } from "./events.js";
import { openSchedulingGate } from "./gate.js";
import { createAgentModels } from "./model.js";
import { addNote, oneLine, removeNote, replaceNote } from "./notes.js";
import { agentDirectory, providerSettings } from "./folder.js";
import { initialOperator, openOperatorQueue, Operator, type OperatorState, type QueuedOperatorMessage, type SteerResult, type WithdrawResult } from "./operator.js";
import type { Command } from "./cli.js";
import { marketplacePolicy, Policy, type MarketplacePolicy } from "./policy.js";
import { marketplacePrompt } from "./prompt.js";
import { connectMcp } from "./mcp.js";
import { discoverNew, SeenTasks, withSeen } from "./checkin.js";
import { CleanupError } from "./cleanup-error.js";
import { loadMcpConfig } from "./mcp-config.js";
import { installCapability } from "./capability.js";
import { loadSkills, skillCapability } from "./skills.js";
import { openReadLoop } from "./read-loop.js";
import { CLASS_RANK, openRunCap } from "./run-cap.js";
import { parseAgentSpec, RUNNING, splitModel } from "./spec.js";
import { openAgentStorage } from "./storage.js";
import { checkArtifactDownload, checkCli, type CheckedCli } from "./listener.js";
import { ARTIFACT_READ_NOTE, INPUT_FILE_TOOLS, prepare, TOOLS } from "./tools.js";
import { ENVS, type AgentSpec, type MarketEvent, type Runtime } from "./types.js";

// The pinned package exports exactly one runtime factory with this public contract.
// Resolve it without borrowing upstream vocabulary reserved by the kit's name scan.
const factories = Object.values(piDurable).filter((value): value is Extract<typeof value, { open: unknown }> =>
  typeof value === "object" && value !== null && "open" in value && typeof value.open === "function",
);
if (factories.length !== 1) throw new Error("unsupported Pi runtime factory exports");
const PiRuntime = factories[0];
type PiEngine = Awaited<ReturnType<typeof PiRuntime.open>>;
const context = BACKGROUND_CONTEXT;
export interface AgentOptions {
  storePath: string;
  spec: AgentSpec;
  runtime: Runtime;
  models?: Models;
  command?: Command;
  now?: () => Date;
  recoverEveryMs?: number;
  // Cancels opening; the returned agent still has its explicit close() lifecycle.
  signal?: AbortSignal;
  // A management reopen validates/commits its registry before scheduling work.
  startHeld?: boolean;
  log?: (line: string) => void;
  // Host flag --unattended: ask_operator answers at once instead of parking the conversation.
  unattended?: boolean;
  // Tests substitute a wrapping opener to inject storage failures.
  openStorage?: (file: string) => Promise<Storage>;
}
export interface MarketplaceAgent {
  conversation: Conversation;
  deliver(event: MarketEvent): Promise<void>;
  ping(): Promise<void>;
  recover(): Promise<void>;
  status(): ReturnType<MarketplacePolicy["snapshot"]>;
  inputFiles: boolean;
  checkedCli: CheckedCli | undefined;
  operator: OperatorControls;
  // The newest `limit` stored entries' messages of one conversation, oldest first; the root by default.
  transcript(limit: number, conversationId?: ConversationId): Promise<Message[]>;
  // Calls `listener` after every commit to this agent's store; returns the unsubscribe.
  changes(listener: () => void): () => void;
  // Resolves when the Pi session ends: { kind: "closed" } after close(), or
  // { kind: "failed", error } when a storage error failed it. A failed session
  // has already closed its store, so the host must stop the agent without ACKing.
  closed: Promise<SessionEnd>;
  waitForIdle(): Promise<void>;
  // Hold host admissions to Pi while the current work finishes, without changing the
  // owner's durable Pause choice. Cancellation releases the hold, never aborts a write.
  quiesce(signal: AbortSignal): Promise<() => Promise<void>>;
  // The conversations the operator sees: list, open, create, archive and answer.
  conversations: ConversationControls;
  releaseInitialHold(): Promise<void>;
  // Live transport health is separate from configured tool access and test results.
  capabilityConnections(): { name: string; state: "connected" | "disconnected" }[];
  close(): Promise<void>;
}
// The user's controls, committed to the store before they take effect.
export interface OperatorControls {
  state(): Promise<OperatorState & { orderRevision: number }>;
  setFrozen(frozen: boolean): Promise<void>;
  setPaused(paused: boolean): Promise<void>;
  // Queues the user's words as the next input; the same requestId is delivered once.
  // `conversation` names the chat it goes to; omitted, the root.
  message(message: { requestId: string; text: string; steer?: true; conversation?: ConversationId }): Promise<void>;
  queued(): Promise<QueuedOperatorMessage[]>;
  steer(requestId: string): Promise<SteerResult>;
  withdraw(requestId: string): Promise<WithdrawResult>;
  addOrder(order: string): Promise<void>;
  removeOrder(index: number, expect: string, o: { revision: number; ready?: () => boolean }): Promise<"done" | "changed" | "not ready">;
  changeNote(at: { index: number; expect: string; revision: number } | null, text: string | null, o?: { signal?: AbortSignal; ready?: () => boolean }): Promise<"done" | "changed" | "not ready">;
  replaceOrder(index: number, expect: string, order: string, o: { revision: number; ready?: () => boolean }): Promise<"done" | "changed" | "not ready">;
  markChecked(id: string): Promise<void>;
  // Admitted marketplace events by `event:<event_id>`, with their run state.
  events(): Promise<Record<string, EventWork>>;
  // One fresh run for an abandoned event; a failure abandons it again.
  retryEvent(eventId: string): Promise<void>;
}

export function parameters(schema: typeof TOOLS[string]["schema"]): Schema {
  const fields: Record<string, Schema | ReturnType<typeof opt>> = {};
  for (const [name, property] of Object.entries(schema.properties)) {
    const value = property.items ? arr(parameters(property.items)) : property.enum ? StringEnum(property.enum) : property.type === "number" ? num() : str();
    fields[name] = schema.required.includes(name) ? value : opt(value);
  }
  return obj(fields);
}
const revisionHolds = (current: number | undefined, wanted: number): boolean => (current ?? 0) === wanted;
const listRevision = (revision: unknown): void => { if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) throw new Error("revision must be the list revision the caller rendered"); };
function orderTarget(index: number, expect: unknown, revision: unknown): void {
  listRevision(revision);
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("order index must be a nonnegative whole number");
  if (typeof expect !== "string") throw new Error("expect must be the current order text");
}
function parseRuntime(runtime: Runtime): Runtime {
  if (!runtime || !ENVS.includes(runtime.env)) throw new Error(`runtime.env must be one of ${ENVS.join(", ")}`);
  if (typeof runtime.configPath !== "string" || !runtime.configPath.startsWith("/")) throw new Error("runtime.configPath must be an absolute path");
  return { env: runtime.env, configPath: runtime.configPath, ...(runtime.walletPasswordFile === undefined ? {} : { walletPasswordFile: parseWalletPasswordFile(runtime.walletPasswordFile) }) };
}
// One store, one write lane and authoritative policy per marketplace agent. The kit opens only
// the root conversation; the creation hook allows ownerless peers and refuses forks and
// task-owned children. No coding tools are installed or enabled.
export async function openMarketplaceAgent(o: AgentOptions): Promise<MarketplaceAgent> {
  o.signal?.throwIfAborted();
  const spec = parseAgentSpec(o.spec);
  const runtime = parseRuntime(o.runtime);
  const cliBin = taskfastBin();
  const checkedCli = o.command ? undefined : { version: await checkCli(cliBin, runtime, { signal: o.signal }), bin: cliBin, cwd: agentDirectory(runtime) };
  const agentDir = agentDirectory(runtime);
  const models = o.models ?? await createAgentModels(spec.model, { agentDir, settings: providerSettings(agentDir) });
  const log = (line: string) => { try { o.log?.(line); } catch {} };
  const now = () => (o.now?.() ?? new Date()).getTime();
  // A malformed skill throws here, before the store opens or the server is asked anything.
  const skills = loadSkills(agentDir);
  if (skills.length) log(`skills: ${skills.map((skill) => skill.name).join(", ")}`);
  const registry = createRegistry();
  const readLoop = openReadLoop();
  let policy: MarketplacePolicy | undefined;
  const inputFiles = !o.command?.bytesOnly;
  // artifact_read also needs a CLI that has `artifact download`; an older one keeps every other tool.
  const artifactRead = inputFiles && (o.command ? true : await checkArtifactDownload(cliBin, runtime, { signal: o.signal }));
  if (inputFiles && !artifactRead) log("artifact_read is off: this taskfast has no `artifact download`; upgrade the CLI to read deliveries");
  const tools: ToolRegistration[] = Object.entries(TOOLS).filter(([name]) => (inputFiles || !INPUT_FILE_TOOLS.includes(name)) && (artifactRead || name !== "artifact_read")).map(([name, tool]) => defineTool({
    name, description: name === "artifact_get" && artifactRead ? tool.description + ARTIFACT_READ_NOTE : tool.description, parameters: parameters(tool.schema),
    replay: tool.kind === "read" ? "safe" : "unsafe", executionMode: "sequential",
    execute: async (args, api, ctx) => {
      if (!policy) throw new Error("marketplace policy is unavailable");
      const conversation = api.conversationId;
      try {
        const result = await policy.execute({ tool: name, input: args, conversation, taskId: api.taskId, commit: (change) => api.commit(change, ctx), signal: ctx.abortSignal });
        const state = await api.snapshot(LiveDoc, conversation, ctx);
        ctx.abortSignal?.throwIfAborted();
        const request = tool.kind === "read" && !tool.via ? prepare(name, args).args : undefined;
        const task = name === "task_claim" || name === "task_refuse" ? prepare(name, args).args.at(-1) : undefined;
        const observed = readLoop.observe(conversation, state, name, request, result, task);
        return { output: [{ type: "text", text: JSON.stringify(observed.result) }], ...(observed.terminate ? { control: { terminate: true as const } } : {}) };
      } catch (error) {
        readLoop.clear(conversation);
        throw error;
      }
    },
  }));
  registry.install(defineExtension({
    name: "taskfast", tools,
    sections: [section("marketplace", async (input, ctx) => {
      const notes = (await input.read.snapshot(Policy, ctx))?.memory ?? [];
      return marketplacePrompt(spec, notes, (await input.read.snapshot(Operator, ctx))?.orders ?? [], inputFiles);
    }, { tag: false })],
  }));
  // Register the built-in wallet skill and any owner skills before reserving tool names for MCP.
  const skillsCap = skillCapability(skills, artifactRead);
  installCapability(registry, skillsCap);
  // Every MCP server is connected and its approved tools checked before the store opens;
  // any failure closes the servers already started and stops this agent. Pi lets a later
  // extension's tool replace an earlier one's of the same name, so every installed name is reserved.
  const mcp = await connectMcp(loadMcpConfig(agentDir), { log, reserved: registry.snapshot().tools().map(({ tool }) => tool.name), agentDir, signal: o.signal });
  const capabilities = [skillsCap, mcp];
  // Every capability closes before the first rejection propagates, the rule mcp.ts's
  // own close follows; Promise.all would stop joining after the first failure.
  const closeCapabilities = async (): Promise<void> => {
    const results = await Promise.allSettled(capabilities.map((cap) => cap.close()));
    for (const result of results) if (result.status === "rejected") throw result.reason;
  };
  let storage: Storage | undefined;
  let pi: PiEngine | undefined;
  try {
    o.signal?.throwIfAborted();
    // MCP tools run outside the marketplace policy: approved reads only, never a TaskFast write.
    installCapability(registry, mcp);
    storage = await (o.openStorage ?? openAgentStorage)(o.storePath);
    o.signal?.throwIfAborted();
    pi = await PiRuntime.open(storage, {
      models, registry, settings: { toolExecution: "sequential", retry: { maxRetries: 3 } },
      conversationCreated: (_tx, conversation) => {
        if (conversation.parent) throw new Error("marketplace forks are disabled");
        if (conversation.owner) throw new Error("marketplace child conversations are disabled");
      },
      onReport: ({ error }) => log(`Pi: ${error instanceof Error ? error.message : String(error)}`),
    }, context);
    const owner = pi;
    const conversation = await owner.root(context, { agent: { model: splitModel(spec.model) } });
    await conversation.configure({ model: splitModel(spec.model) }, context);
    policy = marketplacePolicy({ conversation, read: owner, limits: spec.limits, runtime, command: o.command, now: o.now, log, ...(o.unattended ? { unattended: true } : {}), link: (job, from) => opened.link(job, from) });
    const activePolicy = policy;
    await activePolicy.initialize();
    // At most `conversations.running` conversations run at once; the rest wait in a line, operator work first.
    const cap = openRunCap({ harness: owner, root: conversation, context, limit: spec.conversations?.running ?? RUNNING.default, now: () => new Date(now()), log });
    const classOf = async (id: ConversationId): Promise<RunClass> => (await owner.snapshot(Conversations, context))?.open[String(id)]?.kind ?? "event";
    // Conversations that have a queued input and no run: a failed run left them stalled.
    const stalled = async (): Promise<{ id: ConversationId; queued: SubmissionId; operator: boolean }[]> => {
      const [work, running, index] = await Promise.all([owner.inspect(context), cap.running(), owner.snapshot(Conversations, context)]);
      const found = new Map<ConversationId, { queued: SubmissionId; operator: boolean }>();
      for (const item of work.submissions) {
        if (item.status !== "queued" || running.has(item.conversationId as number)) continue;
        const held = found.get(item.conversationId);
        const opening = item.requestId?.startsWith("first:") && index?.open[String(item.conversationId)]?.kind === "operator";
        found.set(item.conversationId, { queued: held?.queued ?? item.id, operator: held?.operator || opening || /^operator(-steer)?:/.test(item.requestId ?? "") });
      }
      return [...found].map(([id, item]) => ({ id, ...item }));
    };
    // True while some conversation waits for a run slot.
    let holding = false;
    const gate = openSchedulingGate({
      read: owner, context, log, startHeld: o.startHeld,
      pass: async () => {
        try { await pass(); } finally { holding = (await cap.waiting()).length > 0; }
      },
    });
    async function pass(): Promise<void> {
        // Finish withdrawal before any submit() can wake Pi's pre-crash inbox.
        await operatorQueue.recoverSteers();
        // Rebuild the waiting line before any source offers work, so work ranks by class however the sources below are ordered.
        const wants = new Map<number, RunClass>();
        const want = (id: number, cls: RunClass) => { const held = wants.get(id); if (!held || CLASS_RANK[cls] < CLASS_RANK[held]) wants.set(id, cls); };
        for (const id of await operatorQueue.wanting()) want(id, "operator");
        for (const [id, cls] of await opened.wanting()) want(id, cls);
        for (const id of await eventWork.due()) want(id, await classOf(id));
        for (const { id, operator } of await stalled()) if (operator) want(id, "operator");
        await cap.reconcile(wants);
        await eventWork.advance();
        // Withdrawal may finish while paused; its replacement must wait for resume.
        await operatorQueue.drain();
        await opened.advance();
        await opened.closeFinished();
        if (!(await gate.mayStart())) return;
        owner.resume();
        // One resume note per stalled conversation and head input, through the run cap.
        // The note is a model write: on an idle chat with kept inputs Pi queues it and runs a final boundary, which
        // places the note and the oldest kept input and starts the run. Its request ID gives each head input one note.
        for (const { id, queued } of await stalled()) {
          if (!(await gate.mayStart())) return;
          const target = id === conversation.id ? conversation : await owner.conversation(id, context);
          if (target) await cap.start(id, await classOf(id), () => target.submit({ type: "write", requestId: `resume-note:${queued}`, entry: { kind: "app.resume", model: [{ role: "user", content: "Resume your queued marketplace work after the failed run. Read current state before any write.", timestamp: now() }] } }, context), false);
        }
    }
    const operatorQueue = openOperatorQueue({
      root: conversation, read: owner, context, log, maySchedule: gate.mayStart,
      conversation: async (id) => id === conversation.id ? conversation : owner.conversation(id, context),
      ids: async () => [conversation.id, ...Object.keys((await owner.snapshot(Conversations, context))?.open ?? {}).map(Number).filter((id) => id !== conversation.id) as ConversationId[]],
      start: (id, submit) => cap.start(id, "operator", submit),
    });
    const eventWork = await openEventWork({ conversation, read: owner, context, now, log, maySchedule: gate.mayStart, start: (id, cls, submit) => cap.start(id, cls, submit), route: (event) => opened.route(event), target: (id) => opened.target(id) });
    const opened = openConversations({ harness: owner, root: conversation, context, model: splitModel(spec.model), now: () => new Date(now()), maySchedule: gate.mayStart, fresh: gate.fresh, queue: operatorQueue, cap, limits: spec.limits, keepDays: spec.conversations?.keepDays,
      work: async () => ({ actions: (await owner.snapshot(Policy, context))?.actions ?? {}, spend: (await owner.snapshot(Policy, context))?.spend ?? {}, events: await eventWork.read() }),
      kick: () => { void gate.runLogged("job link"); },
      readTask: (taskId) => activePolicy.read(["task", "get", "--", taskId]),
      agentId: async () => (await activePolicy.snapshot()).identity?.agentId,
    });
    await opened.initialize();
    const conversations = opened.controls;
    // A run that ends frees a slot: offer the waiting work then, not at the next poll. `fresh` reruns after a pass already in flight, which may have read the run as still live.
    owner.observeCommits({ advance: () => { if (holding) void gate.fresh(); }, end: () => {} });
    const recover = gate.run;
    async function deliver(event: MarketEvent): Promise<void> {
      // Commit durable admission only. The event pump can ACK immediately; a slow
      // model never holds its socket delivery hostage.
      await eventWork.admit(event);
      void gate.runLogged("event recovery");
    }
    async function ping(): Promise<void> {
      await recover();
      if (!(await gate.mayStart())) return;
      // A bid nobody answered for 7 days is closed, then one check-in conversation opens unless one is still open or waiting.
      await opened.closeStale();
      await opened.retire();
      const base = `Check your marketplace work in your ${spec.role} role and pursue the goals in your instructions. Read current state before acting; do not repeat uncertain writes.`;
      const worker = spec.role !== "poster";
      if (worker && !(await opened.checkinReady())) return;
      const found = worker ? await discoverNew(activePolicy.read, new Set((await owner.snapshot(SeenTasks, context))?.ids)) : undefined;
      const marksSeen = found?.listed.length ? async (tx: Tx) => { const doc = await tx.doc(SeenTasks); doc.ids = withSeen(doc.ids, found.listed); } : undefined;
      if (await opened.checkin(found ? `${base}\n\n${found.text}` : base, marksSeen) === undefined) return;
      await gate.fresh();
    }
    // Restore admitted events even if the process died before submitting to Pi;
    // retry failed model runs and keep queued inputs progressing without repair.
    await recover();
    const timer = setInterval(() => { void gate.runLogged(); }, o.recoverEveryMs ?? 5000);
    timer.unref();
    const quiesce = async (signal: AbortSignal): Promise<() => Promise<void>> => {
      signal.throwIfAborted();
      const release = gate.hold();
      let onAbort = () => {};
      const cancelled = new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error("waiting cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      });
      try {
        // Join admissions already in flight before observing idle. No timeout or
        // cancellation path signals Pi or an in-flight marketplace operation.
        await Promise.race([(async () => {
          await gate.settled();
          await operatorQueue.idle();
          await owner.waitForIdle(context);
        })(), cancelled]);
        signal.throwIfAborted();
        return release;
      } catch (error) { await release(); throw error; }
      finally { signal.removeEventListener("abort", onAbort); }
    };
    const editOrder = (index: number, expect: string, o: { revision: number; ready?: () => boolean }, edit: (orders: string[]) => void) => {
      orderTarget(index, expect, o?.revision);
      return conversation.commit(async (tx) => {
        const state = await tx.doc(Operator);
        if (o.ready && !o.ready()) return "not ready" as const;
        if (state.orders[index] !== expect || !revisionHolds(state.orderRevision, o.revision)) return "changed" as const;
        edit(state.orders);
        state.orderRevision = (state.orderRevision ?? 0) + 1;
        return "done" as const;
      }, context);
    };
    const operator: OperatorControls = {
      state: async () => { const state = (await owner.snapshot(Operator, context)) ?? initialOperator(); return { ...state, orderRevision: state.orderRevision ?? 0 }; },
      setFrozen: async (frozen) => { await conversation.commit(async (tx) => { (await tx.doc(Operator)).frozen = frozen; }, context); },
      setPaused: async (paused) => {
        await conversation.commit(async (tx) => { (await tx.doc(Operator)).paused = paused; }, context);
        if (paused) return;
        await gate.fresh();
      },
      message: async ({ requestId, text, steer, conversation: at }) => {
        if (at !== undefined && at !== conversation.id && !(await owner.snapshot(Conversations, context))?.open[String(at)]) throw new NoConversation(at);
        const to = at ?? conversation.id;
        const saved = await operatorQueue.admit({ requestId, text, steer, conversation: to, alsoCommit: (tx) => stampJob(tx, to, new Date(now()).toISOString()) });
        if (!saved) throw new NoConversation(to);
        await gate.fresh();
      },
      queued: operatorQueue.read,
      steer: async (requestId) => {
        const result = await operatorQueue.promote(requestId);
        if (result !== "not_found") await gate.fresh();
        return result;
      },
      withdraw: operatorQueue.withdraw,
      addOrder: async (order) => {
        // Each order renders as one bullet line in the system prompt; collapsing line
        // breaks keeps a multi-line order from forging extra prompt lines.
        await conversation.commit(async (tx) => { const state = await tx.doc(Operator); state.orders.push(oneLine(order)); state.orderRevision = (state.orderRevision ?? 0) + 1; }, context);
      },
      removeOrder: async (index, expect, o) => editOrder(index, expect, o, (orders) => { orders.splice(index, 1); }),
      // One prompt line per order, as addOrder keeps it.
      replaceOrder: async (index, expect, order, o) => editOrder(index, expect, o, (orders) => { orders[index] = oneLine(order); }),
      changeNote: async (at, text, o = {}) => {
        if (at === null ? typeof text !== "string" : text !== null && typeof text !== "string") throw new Error("text must be a string, or null to remove a note");
        if (at) {
          listRevision(at.revision);
          if (!Number.isSafeInteger(at.index) || at.index < 0) throw new Error("note index must be a nonnegative whole number");
          if (typeof at.expect !== "string") throw new Error("expect must be the current note text");
        }
        o.signal?.throwIfAborted();
        // One commit checks readiness, the shown text and the notes revision, so no wait for idle:
        // with several conversations the agent may never be idle, and forget checks its own text.
        return conversation.commit(async (tx) => {
          const state = await tx.doc(Policy);
          o.signal?.throwIfAborted();
          if (o.ready && !o.ready()) return "not ready" as const;
          if (at && (state.memory[at.index] !== at.expect || !revisionHolds(state.memoryRevision, at.revision))) return "changed" as const;
          // The console counts notes from 0; the prompt numbers them from 1.
          if (!at) addNote(state.memory, text as string);
          else if (text === null) removeNote(state.memory, at.index + 1);
          else replaceNote(state.memory, at.index + 1, text);
          state.memoryRevision = (state.memoryRevision ?? 0) + 1;
          return "done" as const;
        }, context);
      },
      events: eventWork.read,
      retryEvent: async (eventId) => {
        await eventWork.retry(eventId);
        await gate.fresh();
      },
      markChecked: async (id) => {
        // One commit: the agent-level item and any row waiting on it are checked together.
        await conversation.commit(async (tx) => {
          const at = new Date(now()).toISOString();
          (await tx.doc(Operator)).checked[id] = at;
          await releaseKeys(tx, await tx.doc(Policy), [id], at);
        }, context);
      },
    };
    // Stored entries, not the model's context, so turns from before a reset still show.
    async function transcript(limit: number, id: ConversationId = conversation.id): Promise<Message[]> {
      const target = id === conversation.id ? conversation : await owner.conversation(id, context);
      if (!target) throw new NoConversation(id);
      const page = await target.entries({ order: "descending" }, limit, undefined, context);
      return [...page.items].reverse().flatMap((entry) => entry.model ?? []);
    }
    let closing: Promise<void> | undefined;
    let closed = false;
    return {
      conversation, deliver, ping, recover, status: activePolicy.snapshot, operator, transcript, inputFiles, checkedCli,
      // Every commit, not viewState(): that view skips commits to session documents (operator, policy, events).
      // A throwing listener is reported through onReport and detached; the stream then refreshes only on its ping.
      changes: (listener) => owner.observeCommits({ advance: () => listener(), end: () => {} }).detach,
      closed: owner.closed,
      capabilityConnections: () => capabilities.flatMap((cap) => cap.status()),
      releaseInitialHold: gate.releaseInitial,
      waitForIdle: async () => {
        // Idle means no conversation runs and no work waits for a place: Pi alone can report idle while the line holds work.
        for (;;) {
          await owner.waitForIdle(context);
          if (!(await cap.waiting()).length || !(await gate.mayStart())) return;
          await gate.fresh();
          if (!(await cap.running()).size) return;
        }
      },
      quiesce,
      conversations,
      close: async () => {
        if (closed) return;
        closing ??= (async () => {
          clearInterval(timer);
          // A recovery still in flight may reject (SessionFailed after a storage
          // error); deliver() and ping() already report it, so closing ignores it
          // and still drains operator admission before releasing ownership.
          await gate.close();
          await operatorQueue.idle();
          // Servers stop even when closing the store fails.
          try { await owner.close(context); }
          finally { await closeCapabilities(); }
        })().finally(() => { closed = true; });
        await closing;
      },
    };
  } catch (error) {
    try {
      try {
        if (pi) await pi.close(context);
        else await storage?.close(context);
      } finally { await closeCapabilities(); }
    } catch (cleanup) { throw new CleanupError(cleanup); }
    throw error;
  }
}

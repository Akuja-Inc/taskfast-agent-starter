import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import { consoleNavigation } from "./console-navigation.js";
import { PAGE } from "./console-page.js";
import { consoleProtocol, type ChatBody, type ConversationBody, type ListBody, type MessageBody, type RefusalName, type StartupBody } from "./console-protocol.js";
import type { MarketplaceAgent } from "./core/agent.js";
import { NoConversation, type Section, type Selected } from "./core/conversations.js";
import type { EventWork } from "./core/events.js";
import type { DeadLetter, StreamStatus } from "./core/listener.js";
import type { Action } from "./core/money.js";
import { marketplacePrompt } from "./core/prompt.js";
import { parseAgentSpec } from "./core/spec.js";
import { buildTimeline } from "./core/timeline.js";
import type { AgentSpec, Env } from "./core/types.js";
import type { AgentRosterEntry, StartupAction } from "./console-lifecycle.js";
import { CapabilityError, type CapabilityManager } from "./capabilities.js";

// What the console needs from one running agent.
export interface ConsoleAgent {
  id: string;
  spec: AgentSpec;
  agent: Pick<MarketplaceAgent, "operator" | "status" | "transcript" | "changes" | "conversations"> & { inputFiles?: boolean };
  // Writes an already-checked agent.json and INSTRUCTIONS.md and reopens this agent with them.
  saveSpec?(spec: AgentSpec): Promise<void>;
  // What only the host knows, with server reads for the given task IDs. `seen` is the
  // ledger this view read, so the host can tell when money has moved.
  host?(taskIds: string[], seen: Ledger): Promise<HostFacts>;
}
export interface Ledger {
  actions: Record<string, Action>;
  events: Record<string, EventWork>;
}
export interface HostFacts {
  unlockFile: boolean;
  // Actual host delay, including an embedding override. Absent for other hosts.
  pollIntervalMs?: number;
  stream: "starting" | StreamStatus;
  wallet?: unknown;
  tasks: Record<string, unknown>;
  // dead-letter.jsonl records: events the stream gave up on and acknowledged.
  deadLetters: DeadLetter[];
}
export interface ConsoleOptions {
  // 0 picks a free port.
  port: number;
  // Required on every /api request as a bearer token. Never written into the page.
  token: string;
  env: Env;
  agents(): ConsoleAgent[];
  // Management remains available before an agent has a durable handle.
  roster?(): AgentRosterEntry[];
  // Schedules lifecycle intent without waiting for connection or cleanup.
  startup?(request: StartupAction): boolean;
  // Folder management also works for a stopped agent; never borrow another slot's manager.
  capabilities?(id: string): Pick<CapabilityManager, "view" | "command"> | undefined;
  // Event stream tuning; tests pass small values.
  coalesceMs?: number;
  pingMs?: number;
  maxStreams?: number;
}

// Enough recent history for the timeline without paging; older turns stay in the store.
const TRANSCRIPT_ENTRIES = 400;
// Task cards read the newest tasks the timeline mentions, at most this many.
const TASK_READS = 20;
const MAX_BODY = 64 * 1024;
const MAX_TEXT = 4000;
const REQUEST_ID_PROBLEM = "requestId must be 1-100 letters, digits, - or _";
const validRequestId = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,100}$/.test(value);
const conversationNumber = (value: string): boolean => /^(0|[1-9]\d{0,14})$/.test(value) && Number.isSafeInteger(Number(value));
const SECTIONS: readonly Section[] = ["needs", "active", "done"];
// A burst of commits (a model's partial answers land every ~100 ms) becomes one view.
export const COALESCE_MS = 250;
export const PING_MS = 15_000;
export const MAX_STREAMS = 8;
// Past this many bytes queued for one reader it has stalled: end its stream rather than buffer views forever.
const MAX_BUFFERED_BYTES = 1024 * 1024;

async function readJson(req: IncomingMessage, maximum = MAX_BODY): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maximum) return undefined;
    chunks.push(chunk as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return undefined; }
}
// `B` is the request body the clients share, so a renamed key does not compile here.
const field = <B = Record<string, unknown>>(body: unknown, key: keyof B & string): unknown => (typeof body === "object" && body !== null ? (body as Record<string, unknown>)[key] : undefined);
const isRevision = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const words = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= MAX_TEXT;

// Validates one console action and hands it to the agent. Returns undefined when done, or the refusal.
async function act(controls: ConsoleAgent["agent"]["operator"], action: string | undefined, body: unknown): Promise<ConsoleResponse | undefined> {
  const invalid = (sentence: string) => refuse(400, "invalid_request", sentence);
  const value = field(body, "value");
  switch (action) {
    case "paused":
    case "frozen":
      if (typeof value !== "boolean") return invalid("value must be true or false");
      await (action === "paused" ? controls.setPaused(value) : controls.setFrozen(value));
      return undefined;
    case "messages": {
      const requestId = field<MessageBody>(body, "requestId");
      const text = field<MessageBody>(body, "text");
      const steer = field<MessageBody>(body, "steer");
      if (!validRequestId(requestId)) return invalid(REQUEST_ID_PROBLEM);
      if (!words(text)) return invalid(`text must be 1-${MAX_TEXT} characters`);
      if (steer !== undefined && steer !== true) return invalid("steer must be true or omitted");
      const conversation = field<MessageBody>(body, "conversation");
      if (conversation !== undefined && (typeof conversation !== "number" || !Number.isSafeInteger(conversation) || conversation < 0)) return invalid("conversation must be a conversation ID or omitted");
      // An ID the agent does not list is a refused request, not a server failure.
      try { await controls.message({ requestId, text, ...(steer === true ? { steer } : {}), ...(conversation === undefined ? {} : { conversation: conversation as ConversationId }) }); }
      catch (error) { if (conversation !== undefined && error instanceof NoConversation) return refuse(400, "no_conversation", `no conversation ${conversation}`); throw error; }
      return undefined;
    }
    case "orders": {
      const text = field<ListBody>(body, "text");
      if (!words(text)) return invalid(`text must be 1-${MAX_TEXT} characters`);
      await controls.addOrder(text);
      return undefined;
    }
    case "checked": {
      const id = field(body, "id");
      if (typeof id !== "string" || !id || id.length > 300) return invalid("id is required");
      await controls.markChecked(id);
      return undefined;
    }
    case "retry": {
      const eventId = field(body, "eventId");
      if (typeof eventId !== "string" || !eventId || eventId.length > 300) return invalid("eventId is required");
      await controls.retryEvent(eventId);
      return undefined;
    }
    default:
      return refuse(404, "not_found", "not found");
  }
}

// One agent as GET /api/agents/:id and its stream show it, with one conversation selected: the root unless `at` names
// another. `at` is the row the request resolved; each read takes the conversation's current row from the list and the
// last 24 hours of archive, and keeps `at` when a conversation finished earlier than that.
export type ConsoleView = Awaited<ReturnType<typeof view>>;
export async function view(env: Env, { id, spec, agent, host }: ConsoleAgent, at?: Selected) {
  const chosen = (at?.id ?? ROOT_CONVERSATION_ID) as ConversationId;
  const [policy, operator, events, transcript, queued, both] = await Promise.all([agent.status(), agent.operator.state(), agent.operator.events(), agent.transcript(TRANSCRIPT_ENTRIES, chosen), agent.operator.queued(), agent.conversations.overview({ find: chosen })]);
  const { found: current, ...overview } = both;
  const found = current ?? at;
  // Archive is offered only where the host would do it: an open operator chat other than the root.
  const selected = found && { ...found, archivable: found.kind === "operator" && found.id !== ROOT_CONVERSATION_ID && found.state !== "done" };
  // A queued message with no conversation is the root's.
  const queuedMessages = queued.filter((message) => (message.conversation ?? ROOT_CONVERSATION_ID) === chosen);
  const timeline = buildTimeline(transcript);
  const taskIds = [...new Set(timeline.flatMap((turn) => [turn.eventTaskId, ...turn.replies.flatMap((reply) => reply.tasks.map((task) => task.id))].filter((id): id is string => typeof id === "string")))].slice(-TASK_READS);
  const facts = await host?.(taskIds, { actions: policy.actions, events });
  const deadLetters = (facts?.deadLetters ?? []).map((record) => ({ kind: "dead-letter" as const, ...record }));
  const uncertain = await Promise.all(Object.entries(policy.actions).filter(([key, action]) => action.status === "uncertain" && !operator.checked[key])
    .map(async ([key, action]) => { const conversation = await agent.conversations.ofAction(key); return { kind: "uncertain" as const, id: key, at: action.at, amount: action.amount, ...(conversation === undefined ? {} : { conversation }) }; }));
  const attention = [
    ...uncertain,
    ...Object.entries(events).filter(([key, work]) => work.kind === "abandoned" && !operator.checked[key])
      .map(([key, work]) => ({ kind: "abandoned" as const, id: key.slice("event:".length), attempts: work.attempt + 1, event: work.event, ...(work.conversation === undefined ? {} : { conversation: work.conversation as number }) })),
    ...deadLetters.filter((letter) => !operator.checked[letter.id]),
  ];
  return {
    id, env, spec, operator, notesRevision: policy.memoryRevision, attention, events, queuedMessages, selected, conversations: overview,
    actions: policy.actions, spend: policy.spend, notes: policy.memory,
    prompt: marketplacePrompt(spec, policy.memory, operator.orders, agent.inputFiles !== false),
    timeline, host: facts && { unlockFile: facts.unlockFile, stream: facts.stream, wallet: facts.wallet, tasks: facts.tasks, ...(facts.pollIntervalMs === undefined ? {} : { pollIntervalMs: facts.pollIntervalMs }) },
  };
}

const { read: readDestination } = consoleNavigation();

// The page may run only its own inline code and talk only to this server.
export const PAGE_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export interface ConsoleResponse { status: number; headers: Record<string, string>; text: string }
function respond(status: number, body: unknown, type = "application/json"): ConsoleResponse {
  return {
    status, text: type === "application/json" ? JSON.stringify(body) : String(body),
    headers: {
      "content-type": `${type}; charset=utf-8`, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      ...(type === "text/html" ? { "content-security-policy": PAGE_POLICY } : {}),
    },
  };
}
// Every reply but a refusal. A body with `error` does not compile, so a refusal cannot go out without a name.
export function reply<B>(status: number, body: B extends { error: unknown } ? never : B, type?: string): ConsoleResponse {
  return respond(status, body, type);
}
// The sentence is for the reader. The name, in a header, is what a client decides by: a fixed word, never input.
const { HEADER } = consoleProtocol();
export function refuse(status: number, name: RefusalName, error: string): ConsoleResponse {
  const refused = respond(status, { error });
  refused.headers[HEADER] = name;
  return refused;
}
function send(res: ServerResponse, { status, headers, text }: ConsoleResponse) {
  res.writeHead(status, headers);
  res.end(text);
}
export function sameToken(header: string | null | undefined, token: string): boolean {
  const given = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : "");
  const wanted = Buffer.from(token);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

export interface ConsoleRequest {
  method: string;
  rawPath: string;
  // The query string without its "?"; absent means none.
  search?: string;
  authorization: string | null | undefined;
  body(maximum?: number): Promise<unknown>;
  signal: AbortSignal;
}
export type ConsoleHandlerOptions = Pick<ConsoleOptions, "token" | "env" | "agents" | "roster" | "startup" | "capabilities">;
export const pathChanges = (rawPath: string): boolean => {
  if (rawPath.startsWith("//")) return true;
  try { return new URL(rawPath, "http://console").pathname !== rawPath; } catch { return true; }
};
// The query string of a request URL without its "?" or fragment.
export const searchOf = (url: string): string => { const at = url.indexOf("?"); return at < 0 ? "" : url.slice(at + 1).split("#", 1)[0]; };
export const rawPathOf = (url: string): string => url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, "").split(/[?#]/, 1)[0] || "/";

export function tokenProblem(token: string, authorization: string | null | undefined): ConsoleResponse | undefined {
  if (!token) return refuse(500, "no_console_token", "console token secret is missing or malformed");
  if (!sameToken(authorization, token)) return refuse(401, "unauthorized", "missing or wrong console token");
}

export function consoleRoute(rawPath: string): { roster?: true; id?: string; action?: string; arg?: string } | undefined {
  if (pathChanges(rawPath)) return undefined;
  const path = new URL(rawPath, "http://console").pathname;
  if (path === "/api/agents") return { roster: true };
  const match = /^\/api\/agents\/([^/]+)(?:\/([a-z]+)(?:\/([^/]+))?)?$/.exec(path);
  if (!match) return undefined;
  try { return { id: decodeURIComponent(match[1]), action: match[2], arg: match[3] }; } catch { return undefined; }
}

export interface ConsoleStream { stream: ConsoleAgent; ready(): boolean; at?: Selected }
export async function handleConsole(o: ConsoleHandlerOptions, req: ConsoleRequest): Promise<ConsoleResponse | ConsoleStream> {
  if (req.method === "GET" && !readDestination(req.rawPath, "").invalid) return reply(200, PAGE, "text/html");
  const route = consoleRoute(req.rawPath);
  const denied = tokenProblem(o.token, req.authorization);
  if (denied) return denied;
  if (pathChanges(req.rawPath)) return refuse(404, "not_found", "not found");
  if (req.method === "GET" && route?.roster) {
    return reply(200, { env: o.env, agents: o.roster?.() ?? o.agents().map(({ id, spec }) => ({ id, role: spec.role, state: "ready" as const, generation: 0 })) });
  }
  const id = route?.id;
  const item = id === undefined ? undefined : o.agents().find((candidate) => candidate.id === id);
  const entry = id === undefined ? undefined : o.roster?.().find((candidate) => candidate.id === id);
  if (!item && !entry) return refuse(404, "not_found", "not found");
  const action = route?.action;
  const arg = route?.arg;
  if (req.method === "POST" && action === "startup" && (arg === "retry" || arg === "cancel") && o.startup && entry) {
    const generation = field<StartupBody>(await req.body(), "generation");
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0) return refuse(400, "invalid_request", "generation must be a nonnegative safe integer");
    if (generation !== entry.generation || !o.startup({ id: entry.id, generation, action: arg })) return refuse(409, "startup_changed", "agent startup changed; refresh before trying again");
    return reply(202, { accepted: true });
  }
  if (action === "capabilities" && id !== undefined) {
    const manager = o.capabilities?.(id);
    if (!manager) return refuse(404, "capabilities_unavailable", "capability management is unavailable");
    try {
      if (req.method === "GET" && arg === undefined) return reply(200, await manager.view());
      if (req.method === "POST" && arg !== undefined) return reply(200, await manager.command(arg, await req.body(4 * 1024 * 1024)));
      return refuse(404, "not_found", "not found");
    } catch (error) {
      if (error instanceof CapabilityError) return refuse(error.status, "capability_refused", error.message);
      // Filesystem and parser exceptions may contain private staging bytes.
      return refuse(500, "internal", "Capability management failed. Check this agent's folder permissions and try again.");
    }
  }
  if (!item || (entry && entry.state !== "ready")) return refuse(409, "not_ready", "agent is not ready");
  // This one-shot read is not drained by closeStreams, so a fetch racing a spec-save
  // reopen can transiently 500; Pi's serialized queue keeps storage safe.
  // `c` selects the conversation a view and its stream show: a whole number the list or its archive names. Absent, the root.
  let at: Selected | undefined;
  const c = new URLSearchParams(req.search ?? "").get("c");
  if (req.method === "GET" && (!action || action === "stream") && arg === undefined && c !== null) {
    if (!conversationNumber(c)) return refuse(400, "invalid_request", "c must be a conversation number");
    at = await item.agent.conversations.find(Number(c) as ConversationId);
    if (!at) return refuse(404, "no_conversation", `no conversation ${c}`);
  }
  if (req.method === "GET" && !action) return reply(200, await view(o.env, item, at));
  const controls = item.agent.operator;
  // Reading a body (or state) yields to a concurrent reopen. Never act through
  // controls captured before that transition, even if the replacement is ready.
  const stillReady = () => {
    const now = o.roster?.().find((candidate) => candidate.id === id);
    return (!entry || (now?.state === "ready" && now.generation === entry.generation))
      && o.agents().some((candidate) => candidate.id === id && candidate.agent.operator === controls);
  };
  if (req.method === "GET" && action === "stream" && arg === undefined) return { stream: item, ready: stillReady, ...(at ? { at } : {}) };
  // One page of the conversation list. Reads only; the page sends no revision.
  if (req.method === "GET" && action === "conversations" && arg === undefined) {
    const query = new URLSearchParams(req.search ?? "");
    const section = query.get("section"), state = query.get("state") || undefined, q = query.get("q") || undefined, cursor = query.get("cursor") ?? undefined;
    if (!SECTIONS.includes(section as Section)) return refuse(400, "invalid_request", "section must be needs, active or done");
    if (state !== undefined && state.length > 40) return refuse(400, "invalid_request", "state must be at most 40 characters");
    if (q !== undefined && q.length > 200) return refuse(400, "invalid_request", "q must be at most 200 characters");
    try { return reply(200, await item.agent.conversations.page({ section: section as Section, ...(state ? { state } : {}), ...(q ? { q } : {}), ...(cursor === undefined ? {} : { cursor }) })); }
    catch (error) { if (error instanceof RangeError) return refuse(400, "invalid_request", error.message); throw error; }
  }
  if (req.method === "DELETE" && action === "messages" && arg !== undefined) {
    if (!validRequestId(arg)) return refuse(400, "invalid_request", REQUEST_ID_PROBLEM);
    const result = await controls.withdraw(arg);
    switch (result) {
      case "withdrawn": return reply(204, "");
      case "already_placed": return refuse(409, "message_placed", "The agent already has this message.");
      case "not_found": return refuse(404, "message_not_found", "Queued message not found.");
      default: { const exhaustive: never = result; throw new Error(`unknown withdraw result: ${exhaustive}`); }
    }
  }
  // The owner's writes to the agent's notes: PUT replaces and DELETE removes note N, and
  // POST appends (Undo). Each commits at once against the revision the page rendered; the
  // agent's forget names the note's text too, so a moved numbering is refused, not misapplied.
  if (action === "notes" && (req.method === "POST" ? arg === undefined : (req.method === "PUT" || req.method === "DELETE") && arg !== undefined)) {
    if (arg !== undefined && (!/^\d+$/.test(arg) || !Number.isSafeInteger(Number(arg)))) return refuse(400, "invalid_request", "note index must be a whole number");
    const body = await req.body();
    const expected = field<ListBody>(body, "expect"), text = field<ListBody>(body, "text");
    if (arg !== undefined && typeof expected !== "string") return refuse(400, "invalid_request", "expect must be the current note text");
    const noteRevision = field<ListBody>(body, "revision");
    if (arg !== undefined && !isRevision(noteRevision)) return refuse(400, "invalid_request", "revision must be the current notes revision");
    if (req.method !== "DELETE" && !words(text)) return refuse(400, "invalid_request", `text must be 1-${MAX_TEXT} characters`);
    if (!stillReady()) return refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again");
    const result = await controls.changeNote(arg === undefined ? null : { index: Number(arg), expect: expected as string, revision: noteRevision as number }, req.method === "DELETE" ? null : text as string, { signal: req.signal, ready: stillReady });
    if (result === "not ready") return refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again");
    return result === "done" ? reply(204, "") : refuse(409, "notes_changed", "notes changed; refresh");
  }
  // DELETE removes an order and PUT replaces its text in place.
  if ((req.method === "DELETE" || req.method === "PUT") && action === "orders" && arg !== undefined) {
    if (!/^\d+$/.test(arg) || !Number.isSafeInteger(Number(arg))) return refuse(400, "invalid_request", "order index must be a whole number");
    // The page sends the text it rendered, so a stale render cannot change the wrong order.
    const body = await req.body();
    const expected = field<ListBody>(body, "expect"), text = field<ListBody>(body, "text");
    if (typeof expected !== "string") return refuse(400, "invalid_request", "expect must be the current order text");
    const orderRevision = field<ListBody>(body, "revision");
    if (!isRevision(orderRevision)) return refuse(400, "invalid_request", "revision must be the current orders revision");
    if (req.method === "PUT" && !words(text)) return refuse(400, "invalid_request", `text must be 1-${MAX_TEXT} characters`);
    if (!stillReady()) return refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again");
    const result = await (req.method === "PUT" ? controls.replaceOrder(Number(arg), expected, text as string, { ready: stillReady, revision: orderRevision }) : controls.removeOrder(Number(arg), expected, { ready: stillReady, revision: orderRevision }));
    if (result === "not ready") return refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again");
    return result === "done" ? reply(204, "") : refuse(409, "orders_changed", "orders changed; refresh");
  }
  if (req.method === "PUT" && action === "spec" && arg === undefined && item.saveSpec) {
    const body = await req.body();
    // The Limits card sends the limits it rendered, so it cannot overwrite a newer change
    // from another tab or the TUI. Other callers omit it and save as before.
    const expectLimits = field(body, "expectLimits");
    if (expectLimits !== undefined) {
      if (typeof expectLimits !== "object" || expectLimits === null) return refuse(400, "invalid_request", "expectLimits must be an object");
      delete (body as Record<string, unknown>).expectLimits;
    }
    let spec: AgentSpec;
    try { spec = parseAgentSpec(body); }
    catch (error) { return refuse(400, "invalid_request", error instanceof Error ? error.message : String(error)); }
    if (!stillReady()) return refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again");
    const limits = (value: unknown) => JSON.stringify([field(value, "perJobUsd") ?? null, field(value, "dailyUsd") ?? null]);
    if (expectLimits !== undefined && limits(expectLimits) !== limits(item.spec.limits)) return refuse(409, "limits_changed", "limits changed; refresh");
    await item.saveSpec(spec);
    return reply(204, "");
  }
  if (req.method !== "POST") return refuse(404, "not_found", "not found");
  // A new operator chat, or a change to one conversation. Each change carries the list revision the page rendered.
  if (action === "conversations") {
    if (arg !== undefined && !conversationNumber(arg)) return refuse(400, "invalid_request", "conversation must be a whole number");
    const body = await req.body();
    if (!stillReady()) return refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again");
    const conversations = item.agent.conversations;
    const requestId = field<ConversationBody>(body, "requestId"), text = field<ConversationBody>(body, "text");
    if (arg === undefined) {
      const title = field<ChatBody>(body, "title");
      if (!validRequestId(requestId)) return refuse(400, "invalid_request", REQUEST_ID_PROBLEM);
      if (!words(text)) return refuse(400, "invalid_request", `text must be 1-${MAX_TEXT} characters`);
      if (title !== undefined && (typeof title !== "string" || title.length > 200)) return refuse(400, "invalid_request", "title must be at most 200 characters or omitted");
      return reply(201, await conversations.create({ requestId, text, ...(title === undefined ? {} : { title }) }));
    }
    const id = Number(arg) as ConversationId;
    const change = field<ConversationBody>(body, "action"), revision = field<ConversationBody>(body, "revision");
    if (change !== "archive" && change !== "answer" && change !== "checked") return refuse(400, "invalid_request", "action must be archive, answer or checked");
    if (!isRevision(revision)) return refuse(400, "invalid_request", "revision must be the current list revision");
    if (change === "answer" && !validRequestId(requestId)) return refuse(400, "invalid_request", REQUEST_ID_PROBLEM);
    if (change === "answer" && !words(text)) return refuse(400, "invalid_request", `text must be 1-${MAX_TEXT} characters`);
    const result = change === "archive" ? await conversations.archive(id, { revision })
      : change === "answer" ? await conversations.answer(id, { requestId: requestId as string, text: text as string, revision })
      : await conversations.clear(id, { revision });
    switch (result) {
      case "done": return reply(204, "");
      case "not_found": return refuse(404, "no_conversation", `no conversation ${arg}`);
      case "changed": return refuse(409, "conversations_changed", "conversations changed; refresh");
      case "not_archivable": return refuse(409, "not_archivable", "this conversation cannot be archived");
      case "unsent": return refuse(409, "not_archivable", "The first message of this chat is not sent yet. Archive the chat after the agent gets the message.");
      case "question": return refuse(409, "question_open", "answer the question to clear it");
      default: { const exhaustive: never = result; throw new Error(`unknown conversation result: ${String(exhaustive)}`); }
    }
  }
  if (action === "steer" && arg !== undefined) {
    if (!validRequestId(arg)) return refuse(400, "invalid_request", REQUEST_ID_PROBLEM);
    const result = await controls.steer(arg);
    switch (result) {
      case "steered": return reply(204, "");
      case "already_placed": return refuse(409, "message_placed", "The agent already has this message.");
      case "not_found": return refuse(404, "message_not_found", "Queued message not found.");
      default: { const exhaustive: never = result; throw new Error(`unknown steer result: ${exhaustive}`); }
    }
  }
  if (arg !== undefined) return refuse(404, "not_found", "not found");
  const body = await req.body();
  if (!stillReady()) return refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again");
  return (await act(controls, action, body)) ?? reply(204, "");
}

// Listens on 127.0.0.1 at `port`, or the next free port above it, one at a time.
// Port 0 lets the system pick. Any error other than a taken port is thrown.
const PORT_TRIES = 100;
async function listenFrom(server: Server, port: number): Promise<number> {
  for (let at = port; ; at++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => { server.off("listening", listening); reject(error); };
        const listening = () => { server.off("error", failed); resolve(); };
        server.once("error", failed).once("listening", listening).listen(at, "127.0.0.1");
      });
      return (server.address() as AddressInfo).port;
    } catch (error) {
      const taken = (error as NodeJS.ErrnoException).code === "EADDRINUSE";
      if (!taken || port === 0 || at >= Math.min(65535, port + PORT_TRIES - 1)) {
        throw taken ? new Error(`console: ports ${port}-${at} are all in use; pass --console-port`, { cause: error }) : error;
      }
    }
  }
}

// The local console: this machine only. A foreign Host is a rebound DNS name and a
// foreign Origin is another site's page; both are refused, and no CORS is offered.
export async function startConsole(o: ConsoleOptions): Promise<{ url: string; port: number; closeStreams(id?: string): Promise<void>; close(): Promise<void> }> {
  // An empty token would compare equal to a missing bearer header and serve every request.
  if (!o.token) throw new Error("console: token required");
  let port = 0;
  const open = new Set<{ id: string; end(): void; settled(): Promise<void> }>();
  const own = () => [`127.0.0.1:${port}`, `localhost:${port}`];
  // A whole expanded transcript window can exceed Node's default 16 KiB request budget.
  // Keep a finite loopback-only bound while allowing those navigation URLs to reload.
  const server = createServer({ maxHeaderSize: 128 * 1024 }, (req, res) => {
    void handle(req, res).catch((error: unknown) => send(res, refuse(500, error instanceof NoConversation ? "no_conversation" : "internal", error instanceof Error ? error.message : String(error))));
  });
  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!own().includes(req.headers.host ?? "")) return send(res, refuse(403, "unknown_host", "unknown host"));
    if (req.method === "OPTIONS") return send(res, refuse(405, "cross_origin", "no cross-origin requests"));
    if (req.headers.origin !== undefined && !own().some((host) => req.headers.origin === `http://${host}`)) return send(res, refuse(403, "cross_origin", "unknown origin"));
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    const result = await handleConsole(o, {
      method: req.method ?? "GET", rawPath: (req.url ?? "/").split("?", 1)[0], search: searchOf(req.url ?? ""), authorization: req.headers.authorization,
      body: (maximum) => readJson(req, maximum), signal: gone.signal,
    });
    if ("stream" in result) {
      if (!result.ready()) return send(res, refuse(409, "lifecycle_changed", "agent lifecycle changed; refresh before trying again"));
      return watch(result.stream, res, result.at);
    }
    send(res, result);
  }
  // One live view: sent on connect, then once per window after any commit. The window
  // is fixed, not reset by each commit, so a model streaming partial answers can't starve it.
  function watch(item: ConsoleAgent, res: ServerResponse, at?: Selected): void {
    if (open.size >= (o.maxStreams ?? MAX_STREAMS)) return send(res, refuse(429, "too_many_streams", "too many open streams"));
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.flushHeaders();
    let last = "";
    let timer: NodeJS.Timeout | undefined;
    let dirty = false;
    let sending = Promise.resolve();
    const push = () => {
      // A read is already queued or running; its loop picks this commit up.
      if (dirty) return;
      dirty = true;
      sending = sending.then(async () => {
        while (dirty && !res.writableEnded) {
          dirty = false;
          const data = JSON.stringify(await view(o.env, item, at));
          // A stalled reader only fills its socket buffer: end the stream rather than buffer views forever.
          if (res.writableLength > MAX_BUFFERED_BYTES) return end();
          if (data === last || res.writableEnded) continue;
          last = data;
          res.write(`event: view\ndata: ${data}\n\n`);
        }
      }).catch(end);
    };
    const unsubscribe = item.agent.changes(() => { timer ??= setTimeout(() => { timer = undefined; push(); }, o.coalesceMs ?? COALESCE_MS); });
    // Keeps idle connections open, and picks up host facts (stream, wallet) that change without a commit.
    const ping = setInterval(() => { res.write(": ping\n\n"); push(); }, o.pingMs ?? PING_MS);
    const stream = { id: item.id, end, settled: () => sending };
    function end() {
      if (!open.delete(stream)) return;
      clearTimeout(timer);
      clearInterval(ping);
      unsubscribe();
      res.end();
    }
    open.add(stream);
    res.on("close", end);
    push();
  }
  // Ends streams at once, not on a later socket event, then waits out any view read
  // already under way, so none reads an agent's store after it starts to close. Awaiting
  // settled() deliberately waits out in-flight view reads, including CLI children bounded
  // by runCli's timeout.
  async function closeStreams(id?: string): Promise<void> {
    const closing = [...open].filter((stream) => id === undefined || stream.id === id);
    for (const stream of closing) stream.end();
    await Promise.allSettled(closing.map((stream) => stream.settled()));
  }
  port = await listenFrom(server, o.port);
  return {
    url: `http://127.0.0.1:${port}/#token=${o.token}`,
    port,
    closeStreams,
    close: async () => {
      await closeStreams();
      await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
    },
  };
}

// One send, answer, new chat, steer and withdraw state machine for the browser page and the TUI.
// Like consoleProjection, it is one self-contained factory with no imports, so the page
// embeds its source and Bun imports it. The adapters own their own draft text, wording
// and drawing; the session owns attempt identity, the in-flight guards and the queue
// tracking, and forgets a row once the view no longer lists it.
import type { AgentRosterEntry, StartupAction } from "./console-lifecycle.js";
import type { ChatBody, ConversationBody, MessageBody, RefusalName } from "./console-protocol.js";

export type SessionMode = "followUp" | "steer";
export type Listing = { env: "local" | "staging" | "prod"; agents: AgentRosterEntry[] };
export interface SessionDeps {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  id(): string;
  changed?(scope: "composer" | "queue", started: boolean): void;
}

export function consoleSession(deps: SessionDeps) {
  type Attempt = { requestId: string; text: string; mode?: SessionMode };
  type Message = Attempt & { mode: SessionMode };
  type Composer = { attempt?: Message; pending: boolean; error: string };
  type Row = { op: "steer" | "withdraw"; pending: boolean; done: boolean; error: string; steered?: boolean };
  const composer: Record<string, Composer> = Object.create(null);
  const queue: Record<string, Record<string, Row>> = Object.create(null);
  const changed = (scope: "composer" | "queue", started: boolean) => deps.changed?.(scope, started);
  const sending: Record<string, Set<string>> = Object.create(null);
  const unresolved: Record<string, Map<string, Attempt>> = Object.create(null);
  const base = (agent: string) => "/api/agents/" + encodeURIComponent(agent);
  // Each conversation of an agent has its own composer, unresolved attempts and queue rows. Without a
  // conversation the key is the agent's ID alone, the root's, as before; the NUL cannot occur in an agent ID.
  const scope = (agent: string, conversation?: number) => conversation === undefined ? agent : agent + "\u0000" + conversation;
  const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
  // Only the host's queue answers mean the agent already has the message or no longer
  // queues it. A refusal for a lifecycle change or a busy agent says nothing about the row.
  const late = (error: unknown) => {
    const name = (error as { refusal?: RefusalName } | null)?.refusal;
    return name === "message_not_found" || name === "message_placed";
  };

  // A retry of the same trimmed text keeps its request ID and mode, whichever shortcut
  // sends it, because the host may have admitted the first attempt before the link failed.
  function claim(at: string, text: string, mode?: SessionMode) {
    const running = sending[at] ??= new Set();
    if (!text || running.has(text)) return;
    const open = unresolved[at] ??= new Map();
    const attempt = open.get(text) ?? { requestId: deps.id(), text, mode };
    open.set(text, attempt);
    running.add(text);
    return attempt;
  }
  function confirm(at: string, text: string) {
    unresolved[at]?.delete(text);
    if (!unresolved[at]?.size) delete unresolved[at];
  }
  function release(at: string, text: string) {
    sending[at]?.delete(text);
    if (!sending[at]?.size) delete sending[at];
  }

  async function once<T>(at: string, text: string, request: (attempt: Attempt) => Promise<T>) {
    const attempt = claim(at, text.trim());
    if (!attempt) return { status: "skipped" as const };
    try {
      const value = await request(attempt);
      confirm(at, attempt.text);
      return { status: "sent" as const, value };
    } catch (error) { return { status: "failed" as const, error }; }
    finally { release(at, attempt.text); }
  }
  const answer = (agent: string, conversation: number, text: string, revision: number) => once(scope(agent, conversation) + "\u0000answer", text, ({ requestId, text }) =>
    deps.request("POST", base(agent) + "/conversations/" + conversation, { action: "answer", requestId, text, revision } satisfies ConversationBody));
  const start = (agent: string, text: string, title?: string) => once(scope(agent) + "\u0000new", text, async ({ requestId, text }) => {
    const made = await deps.request("POST", base(agent) + "/conversations", { requestId, text, ...(title ? { title } : {}) } satisfies ChatBody) as { id?: unknown } | null;
    if (typeof made?.id !== "number") throw new Error("The host named no conversation.");
    return made.id;
  });

  async function send(agent: string, text: string, mode: SessionMode, conversation?: number) {
    const at = scope(agent, conversation);
    const trimmed = text.trim();
    const state: Composer = composer[at] ??= { pending: false, error: "" };
    const attempt = claim(at, trimmed, mode) as Message | undefined;
    if (!attempt) return { status: "skipped" as const };
    state.attempt = attempt;
    state.pending = true;
    state.error = "";
    changed("composer", true);
    try {
      await deps.request("POST", base(agent) + "/messages", { requestId: attempt.requestId, text: attempt.text, ...(attempt.mode === "steer" ? { steer: true as const } : {}), ...(conversation === undefined ? {} : { conversation }) } satisfies MessageBody);
      confirm(at, trimmed);
      if (!unresolved[at]) delete composer[at];
      else if (state.attempt === attempt) state.attempt = [...unresolved[at].values()].pop() as Message;
      return { status: "sent" as const, attempt };
    } catch (error) {
      if (state.attempt === attempt) state.error = reason(error);
      return { status: "failed" as const, attempt, reason: reason(error) };
    } finally {
      release(at, trimmed);
      state.pending = !!sending[at];
      changed("composer", false);
    }
  }

  // One entry per visible row. A steer waits out a steer or withdrawal that is running
  // or finished; a withdrawal waits out only its own, or a steer still running.
  async function act(agent: string, requestId: string, op: Row["op"], path: string, method: string, failure: string, conversation?: number) {
    const rows = queue[scope(agent, conversation)] ??= Object.create(null);
    const previous = rows[requestId];
    if (previous && (op === "steer" ? previous.pending || previous.done || previous.steered : previous.op === "withdraw" ? previous.pending || previous.done : previous.pending)) return { status: "skipped" as const };
    const row: Row = rows[requestId] = { op, pending: true, done: false, error: "", steered: previous?.steered || (previous?.op === "steer" && previous.done) || undefined };
    changed("queue", true);
    try {
      await deps.request(method, base(agent) + path);
      row.done = true;
      return { status: "done" as const };
    } catch (error) {
      if (late(error)) { row.done = true; return { status: "late" as const }; }
      row.error = failure + reason(error);
      return { status: "failed" as const, reason: reason(error) };
    } finally { row.pending = false; changed("queue", false); }
  }

  // Forgets finished rows the view no longer lists, so tracking never outgrows the queue.
  // Returns the IDs of withdrawals whose row has left, even while the request still runs,
  // so an adapter can leave a stale selection at once.
  function observe(agent: string, rows: { requestId: string }[], conversation?: number): string[] {
    const at = scope(agent, conversation);
    const tracked = queue[at];
    if (!tracked) return [];
    const visible = new Set(rows.map((row) => row.requestId));
    const gone: string[] = [];
    for (const [requestId, row] of Object.entries(tracked)) {
      if (visible.has(requestId)) continue;
      if (row.op === "withdraw") gone.push(requestId);
      // A request in flight stays tracked, so a repeated press cannot send it again.
      if (!row.pending) delete tracked[requestId];
    }
    if (!Object.keys(tracked).length) delete queue[at];
    return gone;
  }

  // The row to select once a withdrawal is acknowledged: the nearest visible neighbour
  // after the withdrawn row, then those before it, nearest first.
  function neighbour(before: { requestId: string }[], after: { requestId: string }[], requestId: string): string | undefined {
    const remaining = after.filter((row) => row.requestId !== requestId);
    const at = before.findIndex((row) => row.requestId === requestId);
    const order = [...before.slice(at + 1), ...before.slice(0, Math.max(0, at)).reverse()];
    return (order.find((row) => remaining.some((visible) => visible.requestId === row.requestId)) ?? remaining[0])?.requestId;
  }

  function retire(agent: string, requestId: string, conversation?: number) {
    const at = scope(agent, conversation);
    for (const [text, attempt] of unresolved[at] ?? []) {
      if (attempt.requestId !== requestId) continue;
      if (sending[at]?.has(text)) return true;
      unresolved[at].delete(text);
    }
    return false;
  }

  function parseRoster(value: unknown): Listing {
    const root = value as { env?: unknown; agents?: unknown } | null;
    if (!root || typeof root !== "object" || (root.env !== "local" && root.env !== "staging" && root.env !== "prod") || !Array.isArray(root.agents)) throw new Error("Invalid agent roster.");
    const agents = root.agents.map((row: any): AgentRosterEntry => {
      if (!row || typeof row !== "object" || typeof row.id !== "string") throw new Error("Invalid agent roster entry.");
      if (typeof row.generation !== "number" || !Number.isSafeInteger(row.generation) || row.generation < 0) throw new Error("Invalid agent generation.");
      const role = row.role === "worker" || row.role === "poster" || row.role === "both" ? row.role : undefined;
      const entry = { id: row.id, role, generation: row.generation };
      if (row.state === "ready") return { ...entry, state: "ready" };
      if (row.state === "starting" && (row.phase === "opening" || row.phase === "waiting-for-close")) return { ...entry, state: "starting", phase: row.phase };
      if (row.state === "stopped" && typeof row.reason === "string") return { ...entry, state: "stopped", reason: row.reason };
      throw new Error("Invalid agent state.");
    });
    return { env: root.env, agents };
  }
  const sameAgent = (a?: { id: string; generation: number }, b?: { id: string; generation: number }) => !!a && !!b && a.id === b.id && a.generation === b.generation;
  const startupAllowed = (intent: StartupAction, current?: AgentRosterEntry) => sameAgent(intent, current) && (intent.action === "cancel" ? current?.state === "starting" : current?.state === "stopped");

  return {
    parseRoster,
    sameAgent,
    startupAllowed,
    send,
    answer,
    start,
    retire,
    busy: (agent: string, text: string, conversation?: number) => !!sending[scope(agent, conversation)]?.has(text.trim()),
    scope,
    steer: (agent: string, requestId: string, conversation?: number) => act(agent, requestId, "steer", "/steer/" + encodeURIComponent(requestId), "POST", "Could not steer this message. Try again. ", conversation),
    withdraw: (agent: string, requestId: string, conversation?: number) => act(agent, requestId, "withdraw", "/messages/" + encodeURIComponent(requestId), "DELETE", "Could not withdraw this message. Try again. ", conversation),
    observe,
    neighbour,
    state: () => ({ composer, queue }),
  };
}

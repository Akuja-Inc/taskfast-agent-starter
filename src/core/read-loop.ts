import { createHash } from "node:crypto";
import type { ConversationId, LiveState } from "@earendil-works/pi-durable";
import { replyCodes } from "./cli.js";
import { RUNNING } from "./spec.js";
import type { Json } from "./types.js";

const REPEATS = 3;
const CLAIM_READS = 5;
const WARN = "No change. Act on what you know or wait for an event or check-in.";
const WAIT = "No change. Waiting for an event or check-in.";
const BATCH = "No change. If every call in this round is unchanged, wait for an event or check-in.";
const COLLECTIONS = new Map<string, readonly string[]>([
  ["task_list", ["tasks"]], ["discover", ["tasks"]],
  ["task_bids", ["bids"]], ["bid_list", ["bids"]],
  ["artifact_list", ["artifacts"]], ["task_files", ["files"]],
  ["message_list", ["messages"]], ["message_conversations", ["conversations", "conversations"]],
  ["agent_list", ["agents"]], ["payment_list", ["payments"]], ["review_list", ["reviews"]],
]);

type Body = Record<string, Json>;
type Loop = {
  first: NonNullable<NonNullable<LiveState["run"]>["first"]>;
  input: NonNullable<LiveState["run"]>["inputs"][number];
  recent: Map<string, string>;
  streak: number;
  round: { number: number; size: number; seen: number; start: number };
  pending: Map<string, number>;
};

const object = (value: Json | undefined): Body | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value : undefined;

function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const fields = object(value);
  if (!fields) return JSON.stringify(value);
  return `{${Object.keys(fields).sort().map((key) => `${JSON.stringify(key)}:${canonical(fields[key]!)}`).join(",")}}`;
}

const hasError = (body: Body) => "error" in body || "failed" in body || "refused" in body || "uncertain" in body;
const hasId = (value: Json | undefined): boolean => {
  const id = object(value)?.id;
  return typeof id === "string" && id.trim() !== "";
};

function fingerprint(name: string, body: Body): string | undefined {
  if (hasError(body)) return;
  const path = COLLECTIONS.get(name);
  if (path) {
    let rows: Json | undefined = body;
    for (const key of path) rows = object(rows)?.[key];
    if (!Array.isArray(rows) || !rows.every(hasId)) return;
    if (name === "task_list") body = { ...body, tasks: rows.map(canonical).sort() };
  } else if (name === "task_get") {
    if (!hasId(body.task)) return;
  } else if (name === "wallet_balance") {
    const free = object(body.planning)?.freeNowUsd;
    if (typeof free !== "string" || free === "unknown") return;
    const balance = object(body.balance);
    if (balance) {
      const { checked_at, ...facts } = balance;
      body = { ...body, balance: facts };
    }
  } else return;
  return createHash("sha256").update(canonical(body)).digest("hex");
}

export function openReadLoop() {
  const runs = new Map<ConversationId, Loop>();
  const clear = (id: ConversationId) => {
    const loop = runs.get(id);
    if (loop) { loop.recent.clear(); loop.streak = 0; }
  };
  return {
    clear,
    observe(id: ConversationId, state: LiveState | undefined, name: string, request: string[] | undefined, result: Json, task?: string): { result: Json; terminate?: true } {
      const run = state?.run, first = run?.first, input = run?.inputs.at(-1), size = state?.tools?.length;
      if (!run || first === undefined || input === undefined || !size) {
        runs.delete(id);
        return { result };
      }
      let loop = runs.get(id);
      runs.delete(id);
      if (!loop || loop.first !== first || loop.input !== input) {
        loop = { first, input, recent: new Map(), pending: new Map(), streak: 0, round: { number: run.turns, size, seen: 0, start: 0 } };
      }
      runs.set(id, loop);
      if (runs.size > RUNNING.max) runs.delete(runs.keys().next().value!);
      if (loop.round.number !== run.turns) {
        if (loop.round.number + 1 !== run.turns || loop.round.seen !== loop.round.size) clear(id);
        loop.round = { number: run.turns, size, seen: 0, start: loop.streak };
      }
      loop.round.seen++;
      const body = object(result);
      if (name === "task_claim" && task) {
        if (body && "failed" in body && replyCodes.get(body) === "bond_pending") {
          if (!loop.pending.has(task)) loop.pending.set(task, CLAIM_READS);
        } else loop.pending.delete(task);
      } else if (name === "task_refuse" && task && (!body || (!hasError(body) && !("skipped" in body)))) {
        loop.pending.delete(task);
      }
      const target = name === "task_get" ? request?.at(-1) : undefined;
      const remaining = target ? loop.pending.get(target) : undefined;
      if (target && remaining) {
        loop.pending.set(target, remaining - 1);
        clear(id);
        return { result };
      }
      const digest = request && body ? fingerprint(name, body) : undefined;
      if (!request || !body || digest === undefined) {
        clear(id);
        return { result };
      }
      const key = createHash("sha256").update(JSON.stringify([name, request])).digest("hex");
      const unchanged = loop.recent.get(key) === digest;
      loop.recent.set(key, digest);
      loop.streak = unchanged ? loop.streak + 1 : 0;
      const terminate = unchanged && loop.round.start + size >= REPEATS;
      if (!terminate && loop.streak < REPEATS - 1) return { result };
      const read_loop = terminate ? (size === 1 ? WAIT : BATCH) : WARN;
      const { read_loop: _, ...fresh } = body;
      return { result: { read_loop, ...fresh }, ...(terminate ? { terminate: true as const } : {}) };
    },
  };
}

import { createHash } from "node:crypto";
import type { ConversationId, LiveState } from "@earendil-works/pi-durable";
import { RUNNING } from "./spec.js";
import type { Json } from "./types.js";

const REPEATS = 3;
const CLAIM_READS = 5;
const WARN = "No change. Act on what you know or wait for an event or check-in.";
const WAIT = "No change. Waiting for an event or check-in.";
const BATCH = "No change. If every call in this round is unchanged, wait for an event or check-in.";

type Body = Record<string, Json>;
type Loop = {
  first: NonNullable<NonNullable<LiveState["run"]>["first"]>;
  input: NonNullable<LiveState["run"]>["inputs"][number];
  recent: Map<string, string>;
  streak: number;
  round: { number: number; size: number; seen: number; start: number };
  pending?: { task: string; left: number };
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
const rows = (value: Json | undefined): boolean => Array.isArray(value) && value.every((row) => object(row) !== undefined);

function fingerprint(name: string, body: Body): string | undefined {
  if (Object.keys(body).length === 0 || hasError(body)) return;
  if ((name === "task_list" || name === "discover") && !rows(body.tasks)) return;
  if ((name === "task_bids" || name === "bid_list") && !rows(body.bids)) return;
  if (name === "task_get" && typeof object(body.task)?.id !== "string") return;
  if (name === "wallet_balance") {
    const free = object(body.planning)?.freeNowUsd;
    if (typeof free !== "string" || free === "unknown") return;
  }
  const comparable = name === "task_list" && Array.isArray(body.tasks)
    ? { ...body, tasks: body.tasks.map(canonical).sort() } : body;
  return createHash("sha256").update(canonical(comparable)).digest("hex");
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
        loop = { first, input, recent: new Map(), streak: 0, round: { number: run.turns, size, seen: 0, start: 0 } };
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
        if (typeof body?.failed === "string" && body.failed.startsWith("validation: validation [bond_pending]: ")) {
          if (loop.pending?.task !== task) loop.pending = { task, left: CLAIM_READS };
        } else delete loop.pending;
      } else if (name === "task_refuse" && loop.pending?.task === task && (!body || (!hasError(body) && !("skipped" in body)))) {
        delete loop.pending;
      }
      const pending = loop.pending;
      if (name === "task_get" && pending && pending.left > 0 && request?.at(-1) === pending.task) {
        pending.left--;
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
      if (unchanged && loop.round.start + size >= REPEATS) {
        return { result: { ...body, read_loop: size === 1 ? WAIT : BATCH }, terminate: true };
      }
      return { result: loop.streak >= REPEATS - 1 ? { ...body, read_loop: WARN } : result };
    },
  };
}

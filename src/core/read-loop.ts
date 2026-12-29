import { createHash } from "node:crypto";
import type { ConversationId, LiveState } from "@earendil-works/pi-durable";
import { RUNNING } from "./spec.js";
import type { Json } from "./types.js";

const REPEATS = 3;
const KEYS = 16;
const WARN = "No change. Act on what you know or wait for an event or check-in.";
const WAIT = "No change. Waiting for an event or check-in.";
const BATCH = "No change. If every call in this round is unchanged, wait for an event or check-in.";

type Body = Record<string, Json>;
type Loop = {
  first: NonNullable<NonNullable<LiveState["run"]>["first"]>;
  input: NonNullable<LiveState["run"]>["inputs"][number];
  round: NonNullable<LiveState["run"]>["taskId"];
  recent: Map<string, string>;
  streak: number;
  roundStart: number;
  pendingClaims: Set<string>;
};

const object = (value: Json | undefined): Body | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value : undefined;

function canonical(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const fields = object(value);
  if (!fields) return JSON.stringify(value);
  return `{${Object.keys(fields).sort().map((key) => `${JSON.stringify(key)}:${canonical(fields[key]!)}`).join(",")}}`;
}

function fingerprint(name: string, body: Body): string | undefined {
  if (Object.keys(body).length === 0 || "error" in body || "failed" in body || "refused" in body || "uncertain" in body) return;
  if ((name === "task_list" || name === "discover") && !Array.isArray(body.tasks)) return;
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
    if (loop) { loop.recent.clear(); loop.streak = 0; loop.roundStart = 0; }
  };
  return {
    clear,
    observe(id: ConversationId, state: LiveState | undefined, name: string, request: string[] | undefined, result: Json, claim: string | null = null): { result: Json; terminate?: true } {
      const run = state?.run, first = run?.first, input = run?.inputs.at(-1), size = state?.tools?.length;
      if (!run || first === undefined || input === undefined || !size) {
        runs.delete(id);
        return { result };
      }
      let loop = runs.get(id);
      runs.delete(id);
      if (!loop || loop.first !== first || loop.input !== input) {
        loop = { first, input, round: run.taskId, recent: new Map(), streak: 0, roundStart: 0, pendingClaims: new Set() };
      }
      runs.set(id, loop);
      if (runs.size > RUNNING.max) runs.delete(runs.keys().next().value!);
      if (loop.round !== run.taskId) {
        loop.round = run.taskId;
        loop.roundStart = loop.streak;
      }
      const body = object(result);
      if (claim !== null) {
        if (typeof body?.failed === "string" && body.failed.startsWith("validation: validation [bond_pending]: ")) loop.pendingClaims.add(claim);
        else loop.pendingClaims.delete(claim);
      }
      const digest = request && body ? fingerprint(name, body) : undefined;
      if (!request || !body || digest === undefined || loop.pendingClaims.size) {
        clear(id);
        return { result };
      }
      const key = JSON.stringify([name, request]);
      const unchanged = loop.recent.get(key) === digest;
      loop.recent.delete(key);
      loop.recent.set(key, digest);
      if (loop.recent.size > KEYS) loop.recent.delete(loop.recent.keys().next().value!);
      loop.streak = unchanged ? loop.streak + 1 : 0;
      if (unchanged && loop.roundStart + size >= REPEATS) {
        return { result: { ...body, read_loop: size === 1 ? WAIT : BATCH }, terminate: true };
      }
      return { result: loop.streak >= REPEATS - 1 ? { ...body, read_loop: WARN } : result };
    },
  };
}

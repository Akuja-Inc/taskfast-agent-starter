// What waits on the operator: one note for each conversation. Callers say what happened to a key or a question. This
// module keeps the held keys with their facts and writes the text from them and the ledger. Nothing reads the text back.
import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { Conversations, type HeldFact, type Needs } from "./conversation-list.js";
import { FUNDING_UNCERTAIN, escrowText } from "./funding.js";
import type { Action } from "./money.js";
import { payoutPreview, payoutTaskFromKey, payoutUncertain } from "./payout-approval.js";
import { nextAttempt, noteFor, notPendingText, openText } from "./refund.js";
import type { Env } from "./types.js";

// The Policy document. The caller passes it in, because importing policy.ts here would make a cycle.
export type NeedsLedger = { actions: Readonly<Record<string, Action>>; identity: { env: Env } | null };
export type Happened =
  | { kind: "question"; text: string; options?: string[] }
  | { kind: "refused"; text: string }
  // A write with an unknown result, or an abandoned event (`event:<id>`).
  | { kind: "held"; key: string; fact: HeldFact };

const UNCERTAIN = "the command may have reached the server. Counted, never retried.";
const HELD = "A write in this conversation is uncertain. It is counted as spent and never retried.";
const HELD_NO_SPEND = "A write in this conversation is uncertain and never retried.";

// A question and a refusal have their own words. Any other note is only its held keys.
const ownWords = (kind: Needs["kind"]) => kind === "question" || kind === "refused";
// Plain JSON for the document: it drops unset fields, and it copies a value read out of the document.
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// The line of one held write. Undefined when only the general sentence can be said about it.
function line(ledger: NeedsLedger, key: string, fact: HeldFact | undefined): string | undefined {
  const action = ledger.actions[key];
  const env = ledger.identity?.env ?? "prod";
  const open = action?.unresolved;
  if (open) return openText({ task: open.task, open, env, attempt: nextAttempt(ledger.actions, open.task), sent: true, chainId: fact?.chainId });
  if (fact?.notPending) return notPendingText(fact.notPending, env, fact.chainId);
  if (fact?.refund) {
    const { tool, task, cancelled, reverted } = fact.refund;
    const next = nextAttempt(ledger.actions, task);
    return noteFor({ tool, task, attempt: next, next, outcome: "uncertain", error: cancelled ? "cancelled_refund_not_requested" : undefined, reverted, env, chainId: fact.chainId });
  }
  if (key.startsWith("escrow:")) {
    const text = escrowText(key, action, fact?.task);
    return !fact && text === FUNDING_UNCERTAIN ? `A write in this conversation is uncertain: ${text}` : text;
  }
  const payout = payoutTaskFromKey(key);
  if (payout) return fact?.preview ? payoutPreview(payout) : payoutUncertain(payout);
  return fact ? UNCERTAIN : undefined;
}

// One line for each held key, writes before events. Keys saved without a fact share one general sentence.
export function heldNote(ledger: NeedsLedger, keys: readonly string[], held: Readonly<Record<string, HeldFact>> = {}): { kind: "uncertain" | "abandoned"; text: string } {
  const writes: string[] = [], events: string[] = [];
  let other = false, spent = false;
  for (const key of keys) {
    const fact = held[key];
    if (key.startsWith("event:")) {
      events.push(fact?.event ? `Event ${fact.event.name} failed ${fact.event.runs} model runs and was abandoned.` : `Event ${key.slice("event:".length)} failed its model runs and was abandoned.`);
      continue;
    }
    const text = line(ledger, key, fact);
    if (text !== undefined) writes.push(fact?.tool ? `${fact.tool}: ${text}` : text);
    else {
      other = true;
      if ((ledger.actions[key]?.amount ?? 0) > 0) spent = true;
    }
  }
  if (other) writes.push(keys.some(payoutTaskFromKey) ? `Other held writes are ${spent ? "counted as spent" : "uncertain"} and never retried.` : spent ? HELD : HELD_NO_SPEND);
  return { kind: writes.length ? "uncertain" : "abandoned", text: [...new Set(writes), ...events].join("\n") };
}

// Records what happened, in the caller's commit. A conversation the list does not name has nobody to show it to, so
// nothing is written and the caller hears false. There is one note: an unanswered question stays until the operator
// answers it, and any other note gives way to a later one. The keys it held are never dropped here.
export async function setNeeds(tx: Tx, ledger: NeedsLedger, conversation: ConversationId, what: Happened, at: string): Promise<boolean> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(conversation)];
  if (!row) return false;
  const prior = row.needs;
  const added = what.kind === "held" ? { [what.key]: what.fact } : {};
  const keys = [...new Set([...(prior?.keys ?? []), ...Object.keys(added)])];
  const held = plain({ ...prior?.held, ...added });
  const kept = { ...(keys.length ? { keys } : {}), ...(Object.keys(held).length ? { held } : {}) };
  if (prior?.kind === "question") {
    // The key waits behind the question, and the answer brings it back.
    if (what.kind === "held") {
      if (keys.length > (prior.keys?.length ?? 0)) index.revision++;
      Object.assign(prior, kept);
    }
    return true;
  }
  row.needs = { ...(what.kind === "held" ? heldNote(ledger, keys, held) : what), at, ...kept };
  row.activityAt = at;
  index.revision++;
  return true;
}

// New facts for a key that is already held, on every row that holds it.
export async function updateHeld(tx: Tx, ledger: NeedsLedger, key: string, fact: HeldFact): Promise<void> {
  const index = await tx.doc(Conversations);
  for (const { needs } of Object.values(index.open)) {
    if (!needs?.keys?.includes(key)) continue;
    needs.held ??= {};
    needs.held[key] = plain(fact);
    if (ownWords(needs.kind)) continue;
    Object.assign(needs, heldNote(ledger, needs.keys, needs.held));
    index.revision++;
  }
}

// Takes keys that no longer wait (settled, sent again, run again or checked) off every open row. A question or a
// refusal stays. Any other note is written again from what is left, and goes when nothing is left.
export async function releaseKeys(tx: Tx, ledger: NeedsLedger, released: readonly string[], at?: string): Promise<void> {
  const index = await tx.doc(Conversations);
  for (const row of Object.values(index.open)) {
    const needs = row.needs;
    if (!needs?.keys?.some((key) => released.includes(key))) continue;
    const left = needs.keys.filter((key) => !released.includes(key));
    for (const key of released) delete needs.held?.[key];
    if (needs.held && !Object.keys(needs.held).length) delete needs.held;
    if (left.length) needs.keys = left;
    else delete needs.keys;
    if (!ownWords(needs.kind)) {
      if (left.length) Object.assign(needs, heldNote(ledger, left, needs.held));
      else delete row.needs;
    }
    if (at) row.activityAt = at;
    index.revision++;
  }
}

// The operator's answer ends the note's words, not its writes: what is still held comes back on its own, unchecked.
export async function answerNeeds(tx: Tx, ledger: NeedsLedger, conversation: ConversationId, at: string): Promise<void> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(conversation)];
  if (!row) return;
  if (row.needs?.keys?.length) {
    delete row.needs.options;
    Object.assign(row.needs, heldNote(ledger, row.needs.keys, row.needs.held), { at });
  } else delete row.needs;
  row.activityAt = at;
  index.revision++;
}

// Mark checked on a row. Returns the keys the operator has now checked; a question can only be answered.
export async function clearNeeds(tx: Tx, conversation: ConversationId, at: string): Promise<string[] | "question"> {
  const index = await tx.doc(Conversations);
  const row = index.open[String(conversation)];
  if (!row?.needs) return [];
  if (row.needs.kind === "question") return "question";
  const keys = [...(row.needs.keys ?? [])];
  delete row.needs;
  row.activityAt = at;
  index.revision++;
  return keys;
}

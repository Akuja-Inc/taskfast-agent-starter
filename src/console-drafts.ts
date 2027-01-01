import type { ListBody, RefusalName } from "./console-protocol.js";

export type DraftList = "orders" | "notes";
export type DraftSlot = "edit" | "add:orders" | "add:notes";
export type DraftState = "open" | "sending" | "conflicted";
export type DraftTarget = { index: number; expect: string; revision: number };
export type Draft = {
  id: string;
  list: DraftList;
  kind: "add" | "edit";
  target?: DraftTarget;
  text: string;
  inFlight: null | { text: string; revision?: number };
  unsure?: string;
  state: DraftState;
};
export type DraftInit = { list: DraftList; kind: "add" | "edit"; target?: DraftTarget; text: string };
export type DraftRequest = { method: "POST" | "PUT"; path: string; body: ListBody & { text: string } };
export type DraftOutcome = { ok: true } | { ok: false; status?: number; refusal?: RefusalName; message: string };
export type DraftAck = { closed: boolean; conflicted: boolean; unsure: boolean; message: string };

export function consoleDrafts(deps: { id(): string; confirmUnsure?: boolean }) {
  // One draft per slot per conversation. Without a conversation a slot is the agent-wide one it always was;
  // the NUL cannot occur in a slot name, so the two never meet.
  const slots: Record<string, Draft> = Object.create(null);
  const key = (slot: DraftSlot, conversation?: number) => conversation === undefined ? slot : conversation + "\u0000" + slot;
  const inScope = (name: string, conversation: number) => name.startsWith(conversation + "\u0000");
  const all = () => Object.keys(slots).map((slot) => slots[slot]);
  const slotOf = (id: string) => Object.keys(slots).find((slot) => slots[slot].id === id);
  // A conflicted draft is unsaved only when the owner typed something other than the row's text.
  const dirtyDraft = (draft: Draft) => draft.state === "conflicted" ? draft.text !== draft.target!.expect
    : (draft.inFlight ? draft.kind === "add" || draft.text.trim() !== draft.inFlight.text : draft.kind === "add" ? !!draft.text.trim() : draft.text !== draft.target!.expect);
  const refused: Record<string, number> = Object.create(null);
  const conflict = (outcome: DraftOutcome) => !outcome.ok && (outcome.refusal === "orders_changed" || outcome.refusal === "notes_changed");

  return {
    get: (slot: DraftSlot, conversation?: number): Draft | undefined => slots[key(slot, conversation)],
    changed: dirtyDraft,
    // Whether any draft, or only those of one conversation, holds unsaved words.
    dirty: (conversation?: number) => Object.keys(slots).some((name) => (conversation === undefined || inScope(name, conversation)) && dirtyDraft(slots[name])),
    clear() { for (const slot of Object.keys(slots)) delete slots[slot]; for (const list of Object.keys(refused)) delete refused[list]; },
    conflict,
    newer: (prev: { orders: number; notes: number }, next: { orders: number; notes: number }) => next.orders >= prev.orders && next.notes >= prev.notes,
    rejected(list: DraftList, revision: number) { refused[list] = Math.max(refused[list] ?? revision, revision); },
    carryable: (list: DraftList, revision: number) => !(list in refused) || revision > refused[list],
    // A list shorter than an open edit's row leaves that edit conflicted for good, even if a later list is long enough again.
    viewed(list: DraftList, rows: number) {
      for (const draft of all()) if (draft.kind === "edit" && draft.list === list && draft.state === "open" && draft.target!.index >= rows) draft.state = "conflicted";
    },
    open(place: DraftSlot, init: DraftInit, confirm: () => boolean, conversation?: number): Draft | null {
      const slot = key(place, conversation);
      const held = slots[slot];
      if (held && held.state !== "conflicted" && held.list === init.list && held.kind === init.kind && held.target?.index === init.target?.index) return held;
      if (held && dirtyDraft(held) && !confirm()) return null;
      return slots[slot] = { id: deps.id(), list: init.list, kind: init.kind, target: init.target && { ...init.target }, text: init.text, inFlight: null, state: "open" };
    },
    type(id: string, text: string) {
      const slot = slotOf(id);
      if (slot) slots[slot].text = text;
    },
    submit(id: string, confirmed = false): DraftRequest | null {
      const slot = slotOf(id);
      const draft = slot && slots[slot];
      const text = draft && draft.text.trim();
      if (!draft || !text || draft.inFlight || draft.state === "conflicted") return null;
      if (draft.unsure === text && !confirmed) return null;
      draft.unsure = undefined;
      draft.inFlight = { text, revision: draft.target?.revision };
      draft.state = "sending";
      return draft.kind === "add"
        ? { method: "POST", path: draft.list, body: { text } }
        : { method: "PUT", path: draft.list + "/" + draft.target!.index, body: { expect: draft.target!.expect, text, revision: draft.target!.revision } };
    },
    ack(id: string, outcome: DraftOutcome): DraftAck | null {
      const slot = slotOf(id);
      const draft = slot && slots[slot];
      if (!slot || !draft || !draft.inFlight) return null;
      const sent = draft.inFlight;
      draft.inFlight = null;
      if (outcome.ok) {
        if (draft.text.trim() === sent.text) {
          delete slots[slot];
          return { closed: true, conflicted: false, unsure: false, message: "" };
        }
        if (draft.target) { draft.target.expect = sent.text; draft.target.revision = sent.revision! + 1; }
        draft.state = "open";
        return { closed: false, conflicted: false, unsure: false, message: "" };
      }
      draft.state = conflict(outcome) ? "conflicted" : "open";
      const unsure = !!deps.confirmUnsure && draft.kind === "add" && (outcome.status === undefined || outcome.status >= 500);
      if (unsure) draft.unsure = sent.text;
      return { closed: false, conflicted: draft.state === "conflicted", unsure, message: outcome.message };
    },
    cancel(id: string) {
      const slot = slotOf(id);
      if (slot) delete slots[slot];
    },
    carry(id: string, row: DraftTarget): Draft | null {
      const slot = slotOf(id);
      const draft = slot && slots[slot];
      if (!draft || draft.state === "sending") return null;
      draft.kind = "edit";
      draft.target = { ...row };
      draft.state = "open";
      return draft;
    },
    // A write that left the list at from + 1. A delete at or above an open edit's row moves that row, so the edit is conflicted instead.
    bumped(list: DraftList, from: number, removed?: number): boolean {
      let displaced = false;
      for (const draft of all()) {
        if (draft.kind !== "edit" || draft.list !== list || draft.target!.revision !== from) continue;
        if (removed !== undefined && removed <= draft.target!.index) { draft.state = "conflicted"; displaced = true; } else draft.target!.revision += 1;
      }
      return displaced;
    },
  };
}

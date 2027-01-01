import { describe, expect, it } from "vitest";
import { consoleDrafts } from "../src/console-drafts.js";
import type { RefusalName } from "../src/console-protocol.js";

const build = () => {
  let n = 0;
  return consoleDrafts({ id: () => `d${++n}` });
};
const row = (index = 0, expectText = "Old", revision = 7) => ({ index, expect: expectText, revision });
const edit = (drafts: ReturnType<typeof build>, text = "Old", target = row()) => drafts.open("edit", { list: "orders", kind: "edit", target, text }, () => true)!;
const stale = { ok: false as const, status: 409, refusal: "orders_changed" as const, message: "orders changed; refresh" };

describe("drafts", () => {
  it("open refuses a dirty slot when confirm declines", () => {
    const drafts = build();
    const first = edit(drafts);
    drafts.type(first.id, "Newer");
    let asked = 0;
    expect(drafts.open("edit", { list: "notes", kind: "edit", target: row(1, "Other", 3), text: "Other" }, () => (asked++, false))).toBeNull();
    expect(asked).toBe(1);
    expect(drafts.get("edit")).toBe(first);
    expect(drafts.get("edit")!.text).toBe("Newer");
    const next = drafts.open("edit", { list: "notes", kind: "edit", target: row(1, "Other", 3), text: "Other" }, () => true)!;
    expect(next.id).not.toBe(first.id);
    expect(drafts.get("edit")).toBe(next);
  });

  it("opens a clean slot and a different row without asking, and returns the open draft for the same row", () => {
    const drafts = build();
    const first = edit(drafts);
    expect(drafts.open("edit", { list: "orders", kind: "edit", target: row(), text: "Old" }, () => { throw new Error("asked"); })).toBe(first);
    expect(drafts.open("edit", { list: "orders", kind: "edit", target: row(2, "Third"), text: "Third" }, () => { throw new Error("asked"); })).not.toBe(first);
  });

  it("counts typed text and a pending add as dirty, and a sent edit as clean", () => {
    const drafts = build();
    expect(drafts.dirty()).toBe(false);
    const add = drafts.open("add:orders", { list: "orders", kind: "add", text: "" }, () => true)!;
    expect(drafts.dirty()).toBe(false);
    drafts.type(add.id, "Skip phone jobs");
    expect(drafts.dirty()).toBe(true);
    drafts.submit(add.id);
    expect(drafts.dirty()).toBe(true);
    drafts.ack(add.id, { ok: true });
    expect(drafts.dirty()).toBe(false);
    const edited = edit(drafts);
    drafts.type(edited.id, "New");
    drafts.submit(edited.id);
    expect(drafts.dirty()).toBe(false);
    drafts.type(edited.id, "Newer");
    expect(drafts.dirty()).toBe(true);
    drafts.clear();
    expect(drafts.dirty()).toBe(false);
    expect(drafts.get("add:orders")).toBeUndefined();
  });

  it("builds the add and edit requests and refuses an empty, repeated or conflicted submit", () => {
    const drafts = build();
    const add = drafts.open("add:notes", { list: "notes", kind: "add", text: "  " }, () => true)!;
    expect(drafts.submit(add.id)).toBeNull();
    drafts.type(add.id, " Use US spelling ");
    expect(drafts.submit(add.id)).toEqual({ method: "POST", path: "notes", body: { text: "Use US spelling" } });
    expect(drafts.submit(add.id)).toBeNull();
    const draft = edit(drafts, "Old");
    drafts.type(draft.id, "New");
    expect(drafts.submit(draft.id)).toEqual({ method: "PUT", path: "orders/0", body: { expect: "Old", text: "New", revision: 7 } });
    expect(drafts.submit(draft.id)).toBeNull();
    drafts.ack(draft.id, stale);
    expect(drafts.submit(draft.id)).toBeNull();
  });

  it("a live view never closes a draft, and a later ack of the same id closes it once", () => {
    const drafts = build();
    const draft = edit(drafts);
    drafts.type(draft.id, "New");
    drafts.submit(draft.id);
    expect(drafts.get("edit")).toBe(draft);
    expect(drafts.ack(draft.id, { ok: true })).toEqual({ closed: true, conflicted: false, unsure: false, message: "" });
    expect(drafts.get("edit")).toBeUndefined();
    expect(drafts.ack(draft.id, { ok: true })).toBeNull();
  });

  it("ignores a late ack for a cancelled id, even with an identical new draft", () => {
    const drafts = build();
    const add = drafts.open("add:orders", { list: "orders", kind: "add", text: "Skip phone jobs" }, () => true)!;
    drafts.submit(add.id);
    drafts.cancel(add.id);
    const fresh = drafts.open("add:orders", { list: "orders", kind: "add", text: "Skip phone jobs" }, () => true)!;
    expect(fresh.id).not.toBe(add.id);
    expect(drafts.ack(add.id, { ok: true })).toBeNull();
    expect(drafts.get("add:orders")).toBe(fresh);
    expect(drafts.get("add:orders")!.text).toBe("Skip phone jobs");
    expect(drafts.ack("never-issued", stale)).toBeNull();
  });

  it("409 marks conflicted, and carry re-captures the chosen row", () => {
    const drafts = build();
    const draft = edit(drafts);
    drafts.type(draft.id, "Mine");
    drafts.submit(draft.id);
    expect(drafts.ack(draft.id, stale)).toEqual({ closed: false, conflicted: true, unsure: false, message: "orders changed; refresh" });
    expect(drafts.get("edit")!.state).toBe("conflicted");
    expect(drafts.get("edit")!.text).toBe("Mine");
    expect(drafts.dirty()).toBe(true);
    expect(drafts.carry(draft.id, row(2, "Current third", 9))).toBe(drafts.get("edit"));
    expect(drafts.get("edit")!.state).toBe("open");
    expect(drafts.submit(draft.id)).toEqual({ method: "PUT", path: "orders/2", body: { expect: "Current third", text: "Mine", revision: 9 } });
  });

  it("pins the three conflict messages and nothing else as a conflict", () => {
    const drafts = build();
    for (const [list, message, conflicted, refusal] of [["orders", "orders changed; refresh", true, "orders_changed"], ["notes", "notes changed; refresh", true, "notes_changed"], ["orders", "agent lifecycle changed; refresh before trying again", false, "lifecycle_changed"], ["orders", "text must be 1-4000 characters", false, "invalid_request"]] as const) {
      const draft = drafts.open("edit", { list, kind: "edit", target: row(), text: "Old" }, () => true)!;
      drafts.type(draft.id, "New");
      drafts.submit(draft.id);
      expect(drafts.ack(draft.id, { ok: false, status: conflicted || message.startsWith("agent") ? 409 : 400, refusal, message })!.conflicted, message).toBe(conflicted);
      drafts.cancel(draft.id);
    }
    expect(drafts.conflict({ ok: false, status: 409, refusal: "notes_changed", message: "notes changed; refresh" })).toBe(true);
    expect(drafts.conflict({ ok: false, status: 500, message: "notes changed; refresh" })).toBe(false);
    expect(drafts.conflict({ ok: true })).toBe(false);
  });

  it("a held save ack with more typing keeps the editor and rebases expect and revision", () => {
    const drafts = build();
    const draft = edit(drafts, "Old");
    drafts.type(draft.id, "New");
    drafts.submit(draft.id);
    drafts.type(draft.id, "New and more");
    expect(drafts.ack(draft.id, { ok: true })).toEqual({ closed: false, conflicted: false, unsure: false, message: "" });
    expect(drafts.get("edit")).toBe(draft);
    expect(drafts.get("edit")!.state).toBe("open");
    expect(drafts.submit(draft.id)).toEqual({ method: "PUT", path: "orders/0", body: { expect: "New", text: "New and more", revision: 8 } });
  });

  it("a lifecycle 409 or other failure keeps the text open, not conflicted", () => {
    const drafts = build();
    const draft = edit(drafts);
    drafts.type(draft.id, "New");
    for (const outcome of [{ ok: false as const, status: 409, refusal: "lifecycle_changed" as const, message: "agent lifecycle changed; refresh before trying again" }, { ok: false as const, message: "offline" }]) {
      drafts.submit(draft.id);
      expect(drafts.ack(draft.id, outcome)).toEqual({ closed: false, conflicted: false, unsure: false, message: outcome.message });
      expect(drafts.get("edit")!.state).toBe("open");
      expect(drafts.get("edit")!.text).toBe("New");
    }
  });

  it("moves an open edit's revision when another write to its list lands, and leaves other lists alone", () => {
    const drafts = build();
    const draft = edit(drafts);
    drafts.bumped("notes", 7);
    drafts.bumped("orders", 6);
    expect(drafts.get("edit")!.target!.revision).toBe(7);
    drafts.bumped("orders", 7);
    expect(drafts.get("edit")!.target!.revision).toBe(8);
    expect(draft.target!.revision).toBe(8);
  });

  it("conflicts an edit at or after a removed index, advances one before it and ignores other revisions", () => {
    const drafts = build();
    const at = edit(drafts, "Old", row(2));
    drafts.bumped("orders", 7, 2);
    expect(at.state).toBe("conflicted");
    expect(at.target!.revision).toBe(7);
    const after = edit(drafts, "Old", row(3));
    drafts.bumped("orders", 7, 1);
    expect(after.state).toBe("conflicted");
    const before = edit(drafts, "Old", row(0));
    drafts.bumped("orders", 7, 2);
    expect(before.state).toBe("open");
    expect(before.target!.revision).toBe(8);
    drafts.bumped("orders", 7, 0);
    expect(before.target!.revision).toBe(8);
    expect(before.state).toBe("open");
  });

  it("viewed conflicts an edit whose row is gone, and a longer list keeps it conflicted", () => {
    const drafts = build();
    const draft = edit(drafts, "Old", row(1, "B", 4));
    drafts.type(draft.id, "Mine");
    drafts.viewed("orders", 2);
    expect(draft.state).toBe("open");
    drafts.viewed("orders", 1);
    expect(draft.state).toBe("conflicted");
    drafts.viewed("orders", 3);
    expect(draft.state).toBe("conflicted");
    drafts.viewed("notes", 0);
    expect(drafts.get("edit")).toBe(draft);
  });

  it("carryable is false after a rejection until a newer revision is seen", () => {
    const drafts = build();
    expect(drafts.carryable("orders", 7)).toBe(true);
    drafts.rejected("orders", 7);
    expect(drafts.carryable("orders", 7)).toBe(false);
    expect(drafts.carryable("notes", 7)).toBe(true);
    expect(drafts.carryable("orders", 8)).toBe(true);
  });

  it("a second refusal at an older revision keeps the higher refused one", () => {
    const drafts = build();
    drafts.rejected("orders", 8);
    drafts.rejected("orders", 7);
    expect(drafts.carryable("orders", 8)).toBe(false);
    expect(drafts.carryable("orders", 9)).toBe(true);
  });

  it("newer drops a view older on either list", () => {
    const drafts = build();
    const shown = { orders: 5, notes: 3 };
    expect(drafts.newer(shown, { orders: 5, notes: 3 })).toBe(true);
    expect(drafts.newer(shown, { orders: 6, notes: 3 })).toBe(true);
    expect(drafts.newer(shown, { orders: 4, notes: 9 })).toBe(false);
    expect(drafts.newer(shown, { orders: 9, notes: 2 })).toBe(false);
  });

  it("a failed add with no reply is sent again as it was unless the host asks for confirmation", () => {
    for (const outcome of [{ ok: false as const, status: 502, message: "bad gateway" }, { ok: false as const, message: "offline" }]) {
      const drafts = build();
      const add = drafts.open("add:orders", { list: "orders", kind: "add", text: "Skip phone jobs" }, () => true)!;
      drafts.submit(add.id);
      expect(drafts.ack(add.id, outcome)!.unsure).toBe(false);
      expect(drafts.submit(add.id)).toEqual({ method: "POST", path: "orders", body: { text: "Skip phone jobs" } });
    }
    let n = 0;
    const careful = consoleDrafts({ id: () => `c${++n}`, confirmUnsure: true });
    const add = careful.open("add:orders", { list: "orders", kind: "add", text: "Skip phone jobs" }, () => true)!;
    careful.submit(add.id);
    expect(careful.ack(add.id, { ok: false, status: 502, message: "bad gateway" })!.unsure).toBe(true);
    expect(careful.submit(add.id)).toBeNull();
    expect(careful.submit(add.id, true)).not.toBeNull();
  });
});

it("console refusals (AGENTS.md, Every console refusal has a name): only orders_changed and notes_changed conflict a draft", () => {
  const drafts = build();
  const ack = (list: "orders" | "notes", refusal: RefusalName) => {
    const draft = drafts.open("edit", { list, kind: "edit", target: row(), text: "Old" }, () => true)!;
    drafts.type(draft.id, "New");
    drafts.submit(draft.id);
    const { conflicted } = drafts.ack(draft.id, { ok: false, status: 409, refusal, message: "reworded" })!;
    const state = drafts.get("edit")!.state;
    drafts.cancel(draft.id);
    return [conflicted, state];
  };
  for (const list of ["orders", "notes"] as const) {
    for (const name of ["lifecycle_changed", "limits_changed", "conversations_changed", "message_placed", "not_ready"] as const) expect(ack(list, name), name).toEqual([false, "open"]);
  }
  expect(ack("orders", "orders_changed")).toEqual([true, "conflicted"]);
  expect(ack("notes", "notes_changed")).toEqual([true, "conflicted"]);
});

describe("drafts per conversation (plan 7.8)", () => {
  it("keeps one draft per slot per conversation, and dirty() can ask about one conversation", () => {
    const drafts = build();
    const one = drafts.open("add:orders", { list: "orders", kind: "add", text: "" }, () => true, 4)!;
    const other = drafts.open("add:orders", { list: "orders", kind: "add", text: "" }, () => true, 9)!;
    const shared = drafts.open("add:orders", { list: "orders", kind: "add", text: "" }, () => true)!;
    expect(new Set([one.id, other.id, shared.id]).size).toBe(3);
    expect(drafts.get("add:orders", 4)).toBe(one);
    expect(drafts.get("add:orders", 9)).toBe(other);
    expect(drafts.get("add:orders")).toBe(shared);
    drafts.type(one.id, "Words for four");
    expect(drafts.dirty()).toBe(true);
    expect(drafts.dirty(4)).toBe(true);
    expect(drafts.dirty(9)).toBe(false);
    // Opening the same slot in another conversation never asks to discard the first conversation's words.
    expect(drafts.open("add:orders", { list: "orders", kind: "add", text: "" }, () => { throw new Error("asked"); }, 9)).toBe(other);
  });
});

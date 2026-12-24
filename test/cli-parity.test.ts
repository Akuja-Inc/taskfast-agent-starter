import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { UNSUPPORTED_COMMANDS } from "../src/core/skills.js";
import { INTERNAL_COMMANDS, TOOLS, type ToolSpec } from "../src/core/tools.js";
import { EXCLUDED, excludedBy, parityProblems, parseSurface } from "./cli-parity.js";

const capture = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "cli", "surface.json"), "utf8")) as { version: string; help: Record<string, string> };
const surface = parseSurface(capture.help);

// The three entries' schemas and flags as they stood before gh#91 (values passed through
// as given): each advertised a value the CLI's argument parser refuses.
const word = (v: unknown) => String(v);
const opt = (name: string, v: unknown) => (v === undefined ? [] : [`--${name}=${word(v)}`]);
const s = (description: string) => ({ type: "string", description });
const BEFORE: Record<string, ToolSpec> = {
  ...TOOLS,
  discover: { ...TOOLS.discover!, schema: { ...TOOLS.discover!.schema, properties: { ...TOOLS.discover!.schema.properties, status: s("task status filter") } }, args: (i) => ["discover", ...opt("status", i.status), ...opt("capability", i.capability), ...opt("budget-min", i.budget_min), ...opt("budget-max", i.budget_max), ...opt("limit", i.limit)] },
  task_list: { ...TOOLS.task_list!, schema: { ...TOOLS.task_list!.schema, properties: { kind: s("which collection, e.g. mine or assigned"), status: s("status filter"), limit: { type: "number", description: "1-100" } } }, args: (i) => ["task", "list", ...opt("kind", i.kind), ...opt("status", i.status), ...opt("limit", i.limit)] },
  bid_list: { kind: "read", command: "bid list", description: "Bids you have placed.", schema: { type: "object", properties: { status: { type: "string", enum: ["pending", "accepted_pending_escrow", "accepted", "rejected", "withdrawn"] } }, required: [], additionalProperties: false }, args: (i) => ["bid", "list", ...opt("status", i.status)] },
};

describe("tool and CLI parity", () => {
  it("reads the captured CLI's commands, its own options and their allowed values", () => {
    expect(capture.version).toBe("taskfast 4.1.0");
    expect(surface.has("settle")).toBe(false);
    expect(surface.get("bid list")!.options.get("status")).toEqual(["pending", "accepted-pending-escrow", "accepted", "rejected", "withdrawn"]);
    expect(surface.get("discover")!.options.get("status")).toEqual(["open", "bidding"]);
    expect(surface.get("task list")!.options.get("kind")).toEqual(["mine", "queue", "posted"]);
    expect(surface.get("discover")!.options.get("capability")).toBeNull();
    expect(surface.get("task")!.leaf).toBe(false);
    // Global options are not the command's own: no tool may pass --env or --api-base.
    expect(surface.get("bid list")!.options.has("env")).toBe(false);
    // The CLI dropped the direct-assignment commands and options in 0.23.0.
    expect(surface.has("stake")).toBe(false);
    expect(surface.has("task reassign")).toBe(false);
    expect(surface.get("post")!.options.has("direct-agent-id")).toBe(false);
    expect(surface.get("post")!.options.has("assignment-type")).toBe(false);
    expect(surface.get("discover")!.options.has("assignment-type")).toBe(false);
  });

  it("found the three advertised values the CLI refused before gh#91", () => {
    const problems = parityProblems(BEFORE, surface);
    expect(problems).toContain("bid_list: passes --status=accepted_pending_escrow, but the CLI accepts only pending, accepted-pending-escrow, accepted, rejected, withdrawn");
    expect(problems).toContain("task_list: kind is free text, but --kind accepts only mine, queue, posted");
    expect(problems).toContain("task_list: status is free text, but --status accepts only in-progress, under-review, disputed, remedied, assigned");
    expect(problems).toContain("discover: status is free text, but --status accepts only open, bidding");
  });

  // The gate: `bun run test` (and so `bun run check` and CI) fails here on any drift.
  it("finds none in the current tools", () => {
    expect(parityProblems(TOOLS, surface)).toEqual([]);
  });

  it("AGENTS.md CLI contract: the captured CLI has every internal command", () => {
    expect(INTERNAL_COMMANDS.filter((command) => !surface.get(command)?.leaf), capture.version).toEqual([]);
  });

  it("refuses a flag the command lacks, a flag code owns and a command no tool or reason covers", () => {
    const tools: Record<string, ToolSpec> = {
      ...TOOLS,
      escrow_payout_approval: { ...TOOLS.escrow_payout_approval!, args: (i) => ["escrow", "payout-approval", "--keystore=/x", "--", String(i.task_id)] },
      bond_post: { ...TOOLS.bond_post!, args: (i) => ["bond", "post", "--amount=1", "--", String(i.task_id)] },
      me: { ...TOOLS.me!, args: () => ["me", "--env=prod"] },
    };
    const { ping: _, ...excluded } = EXCLUDED;
    const problems = parityProblems(tools, surface, { ...excluded, "task claim": "stale", "nope": "gone" });
    expect(problems).toEqual(expect.arrayContaining([
      "escrow_payout_approval: passes --keystore, which code and config own",
      "bond_post: passes --amount, which code and config own",
      "me: `taskfast me` has no --env",
      "`taskfast ping` has no tool and no reason in EXCLUDED",
      "EXCLUDED names `taskfast task claim`, which a tool runs",
      "EXCLUDED names `taskfast nope`, which the CLI does not have",
    ]));
  });

  it("needs a sample that sets every field of a tool", () => {
    const tools = { ...TOOLS, task_get: { ...TOOLS.task_get!, schema: { ...TOOLS.task_get!.schema, properties: { ...TOOLS.task_get!.schema.properties, cursor: s("page") } } } };
    expect(parityProblems(tools, surface)).toContain("task_get: SAMPLES needs a call that sets every field (task_id, cursor)");
  });

  // gh#91's "deliberately not tools", plus the artifact steps that run inside a submit.
  // A tool that ran one would fail above as "EXCLUDED names ..., which a tool runs".
  it("accepts the code-owned --amount and --token that policy adds to the paid bond post", () => {
    const options = surface.get("bond post")!.options;
    expect(options.has("amount")).toBe(true);
    expect(options.has("token")).toBe(true);
    expect(TOOLS.bond_post!.args({ task_id: "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b" }).some((arg) => /^--(amount|token)\b/.test(arg))).toBe(false);
    expect(Object.keys(TOOLS.bond_post!.schema.properties)).toEqual(["task_id"]);
  });

  it("keeps exactly the commands no model tool may run", () => {
    expect(Object.keys(EXCLUDED)).toEqual([
      "init", "config", "skills", "ping", "events", "webhook", "cast", "agent update-me", "escalate", "task retry-fee",
      "artifact upload", "artifact delete", "artifact cid", "artifact cid-status",
      "task file add", "task file delete", "bid sample download", "escrow submit-work", "bid escrow-quote", "fee submit-draft",
    ]);
    expect(Object.values(EXCLUDED).some((reason) => reason.includes("planned"))).toBe(false);
  });

  it("gives a reason for every command the skill prompt calls unsupported", () => {
    // Older skill bundles still mention settle even though the pinned CLI removed it.
    const reasoned = (command: string) => (command === "settle" && !surface.has(command)) || Object.keys(EXCLUDED).some((key) => excludedBy(command, key) || excludedBy(key, command));
    expect(UNSUPPORTED_COMMANDS.filter((command) => !reasoned(command))).toEqual([]);
  });
});

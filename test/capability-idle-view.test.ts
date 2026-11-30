import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CapabilityManager } from "../src/capabilities.js";
import { parseSkills } from "../src/core/skills.js";

vi.mock("../src/core/skills.js", async (original) => {
  const real = await original<typeof import("../src/core/skills.js")>();
  return { ...real, parseSkills: vi.fn(real.parseSkills) };
});

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, fsyncSync: vi.fn(real.fsyncSync), mkdtempSync: vi.fn(real.mkdtempSync) };
});

const secret = "synthetic-private-fixture-value";
let dir: string;
let manager: CapabilityManager;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "capability-idle-"));
  mkdirSync(join(dir, ".agents/skills/research"), { recursive: true });
  writeFileSync(join(dir, ".agents/skills/research/SKILL.md"), `---\nname: research\ndescription: Read references\n---\nDo not expose ${secret}.\n`);
  writeFileSync(join(dir, ".mcp.env"), `SOURCE_TOKEN='${secret}'\n`, { mode: 0o600 });
  manager = new CapabilityManager({ agentDir: dir, env: "local", activate: async () => {} });
});
afterEach(async () => { await manager.close(); rmSync(dir, { recursive: true, force: true }); });
const scratch = () => readdirSync(join(dir, ".capabilities")).filter((name) => /^(inspect|export)-/.test(name));

it("creates no scratch tree and calls no fsync or mkdtemp across repeated idle views", async () => {
  await manager.view();
  vi.mocked(fs.fsyncSync).mockClear(); vi.mocked(fs.mkdtempSync).mockClear();
  for (let at = 0; at < 10; at++) await manager.view();
  expect(fs.fsyncSync).not.toHaveBeenCalled();
  expect(fs.mkdtempSync).not.toHaveBeenCalled();
  expect(scratch()).toEqual([]);
});

it("parses once for an unchanged folder and once more for each skill edit", async () => {
  await manager.view();
  const first = vi.mocked(parseSkills).mock.calls.length;
  expect(first).toBeGreaterThan(0);
  for (let at = 0; at < 10; at++) await manager.view();
  expect(vi.mocked(parseSkills).mock.calls.length).toBe(first);
  writeFileSync(join(dir, ".agents/skills/research/SKILL.md"), "---\nname: research\ndescription: Edited once\n---\nBody.\n");
  await manager.view();
  expect(vi.mocked(parseSkills).mock.calls.length).toBe(first + 1);
  await manager.view();
  expect(vi.mocked(parseSkills).mock.calls.length).toBe(first + 1);
});

it("refuses to stage a skill whose path is both a file and a folder and leaves no draft", async () => {
  const before = await manager.view();
  const files = [{ path: "notes/SKILL.md", text: "---\nname: notes\ndescription: Notes\n---\nBody.\n" }, { path: "notes/reference.md", text: "a" }, { path: "notes/reference.md/example.md", text: "b" }];
  for (const order of [files, [...files].reverse()]) {
    await expect(manager.command("stage-skill", { revision: before.revision, files: order, replace: false, enabled: true })).rejects.toThrow();
    const after = await manager.view();
    expect(after.pending).toBe(false);
    expect(after.revision).toBe(before.revision);
    expect(after.skills.map(({ name }) => name)).toEqual(["research"]);
  }
});

it("recomputes the skill rows when the skill files change", async () => {
  const first = await manager.view();
  expect(first.skills[0]?.description).toBe("Read references");
  writeFileSync(join(dir, ".agents/skills/research/SKILL.md"), "---\nname: research\ndescription: Changed on disk\n---\nBody.\n");
  const next = await manager.view();
  expect(next.skills[0]?.description).toBe("Changed on disk");
  expect(next.savedSkills?.[0]?.description).toBe("Changed on disk");
});

it("keeps redaction out of the memoized rows so a later view cannot see a mutated copy", async () => {
  const first = await manager.view();
  first.skills[0]!.files[0]!.text = "caller mutation";
  first.savedSkills![0]!.description = "caller mutation";
  const second = await manager.view();
  expect(second.skills[0]?.files[0]?.text).toContain("[redacted]");
  expect(second.skills[0]?.files[0]?.text).not.toContain("caller mutation");
  expect(second.savedSkills?.[0]?.description).toBe("Read references");
  expect(JSON.stringify(second)).not.toContain(secret);
});

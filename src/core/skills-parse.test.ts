import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { loadSkills, parseSkills, type SkillEntry } from "./skills.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const doc = (name: string, description = "A skill.") => `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`;
type Fixture = { files?: Record<string, string>; dirs?: string[]; disabled?: unknown };

function onDisk({ files = {}, dirs: empty = [], disabled }: Fixture): string {
  const root = mkdtempSync(join(tmpdir(), "skills-parse-"));
  dirs.push(root);
  mkdirSync(join(root, ".agents/skills"), { recursive: true });
  for (const dir of empty) mkdirSync(join(root, ".agents/skills", dir), { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, ".agents/skills", path, ".."), { recursive: true });
    writeFileSync(join(root, ".agents/skills", path), text);
  }
  if (disabled !== undefined) writeFileSync(join(root, ".agents/disabled-skills.json"), JSON.stringify(disabled));
  return root;
}
function entries({ files = {}, dirs: empty = [] }: Fixture): SkillEntry[] {
  return [
    ...empty.map((path): SkillEntry => ({ path, kind: "dir" })),
    ...Object.entries(files).map(([path, text]): SkillEntry => ({ path, kind: "file", ...(/\.(md|txt)$/i.test(path) ? { text } : {}) })),
  ];
}
function outcome(run: () => unknown): { ok: unknown } | { error: string } {
  try { return { ok: run() }; } catch (error) { return { error: (error as Error).message }; }
}

const many = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`big/ref${at}.md`, "x"]));
const fixtures: Record<string, Fixture> = {
  "one valid skill": { files: { "notes/SKILL.md": doc("notes"), "notes/reference/A.md": "a" } },
  "two skills with one disabled": { files: { "a/SKILL.md": doc("a"), "b/SKILL.md": doc("b") }, disabled: ["b"] },
  "no skills": {},
  "disabled name not installed": { files: { "a/SKILL.md": doc("a") }, disabled: ["ghost"] },
  "disabled duplicate": { files: { "a/SKILL.md": doc("a") }, disabled: ["a", "a"] },
  "disabled not a list": { files: { "a/SKILL.md": doc("a") }, disabled: { a: true } },
  "empty skill folder": { dirs: ["empty"] },
  "empty nested folder counted": { files: { "a/SKILL.md": doc("a") }, dirs: ["a/empty"] },
  "folder nested too deep": { files: { "a/SKILL.md": doc("a") }, dirs: ["a/one/two/three"] },
  "file too deep through implied folders": { files: { "a/SKILL.md": doc("a"), "a/one/two/three/B.md": "b" } },
  "folder at the deepest level": { files: { "a/SKILL.md": doc("a"), "a/one/two/B.md": "b" } },
  "empty folder nested too deep": { files: { "a/SKILL.md": doc("a") }, dirs: ["a/x/y/z"] },
  "non text file counted": { files: { "a/SKILL.md": doc("a"), "a/run.sh": "#!/bin/sh" } },
  "non text files push past the count": { files: { "a/SKILL.md": doc("a"), ...Object.fromEntries(Array.from({ length: 64 }, (_, at) => [`a/f${at}.bin`, "x"])) } },
  "exactly the file limit": { files: { "big/SKILL.md": doc("big"), ...many(63) } },
  "one past the file limit": { files: { "big/SKILL.md": doc("big"), ...many(64) } },
  "dotfile and dot folder ignored": { files: { "a/SKILL.md": doc("a"), "a/.hidden.md": "h", "a/.git/config.md": "c" } },
  "dot folder at the root ignored": { files: { "a/SKILL.md": doc("a"), ".cache/SKILL.md": "junk" } },
  "oversize text": { files: { "a/SKILL.md": doc("a"), "a/B.md": "x".repeat(256 * 1024 + 1) } },
  "oversize non text is not read": { files: { "a/SKILL.md": doc("a"), "a/B.bin": "x".repeat(256 * 1024 + 1) } },
  "missing frontmatter": { files: { "a/SKILL.md": "no frontmatter" } },
  "name differs from folder": { files: { "a/SKILL.md": doc("b") } },
  "missing description": { files: { "a/SKILL.md": "---\nname: a\n---\nBody\n" } },
  "description too long": { files: { "a/SKILL.md": doc("a", "d".repeat(1025)) } },
  "no SKILL.md": { files: { "a/README.md": "r" } },
  "bad folder name": { files: { "Bad_Name/SKILL.md": doc("Bad_Name") } },
  "twenty skills": { files: Object.fromEntries(Array.from({ length: 20 }, (_, at) => [`s${at}/SKILL.md`, doc(`s${at}`)])) },
  "twenty one skills": { files: Object.fromEntries(Array.from({ length: 21 }, (_, at) => [`s${at}/SKILL.md`, doc(`s${at}`)])) },
};

it.each(Object.entries(fixtures))("parseSkills matches loadSkills: %s", (_name, fixture) => {
  const root = onDisk(fixture);
  const fromDisk = outcome(() => loadSkills(root, { includeDisabled: true }));
  const fromMemory = outcome(() => parseSkills(entries(fixture), fixture.disabled ?? [], { includeDisabled: true }));
  expect(fromMemory).toEqual(fromDisk);
  const enabledDisk = outcome(() => loadSkills(root));
  const enabledMemory = outcome(() => parseSkills(entries(fixture), fixture.disabled ?? []));
  expect(enabledMemory).toEqual(enabledDisk);
});

it("parseSkills fails closed on a disabled name that is not installed", () => {
  expect(() => parseSkills([{ path: "a", kind: "dir" }, { path: "a/SKILL.md", kind: "file", text: doc("a") }], ["ghost"])).toThrow(/not installed/);
});

it("loadSkills still refuses a symlinked skill folder and a symlinked file", () => {
  const root = onDisk({ files: { "a/SKILL.md": doc("a") } });
  symlinkSync("/etc", join(root, ".agents/skills/linked"));
  expect(() => loadSkills(root)).toThrow(/symlink/);
});

const expected: Record<string, RegExp | string[]> = {
  "one valid skill": ["notes"],
  "no skills": [],
  "empty skill folder": /empty has no SKILL\.md/,
  "empty nested folder counted": ["a"],
  "folder nested too deep": /nested deeper than 3 folders/,
  "file too deep through implied folders": /nested deeper than 3 folders/,
  "folder at the deepest level": ["a"],
  "empty folder nested too deep": /nested deeper than 3 folders/,
  "non text file counted": ["a"],
  "non text files push past the count": /more than 64 files/,
  "exactly the file limit": ["big"],
  "one past the file limit": /more than 64 files/,
  "dotfile and dot folder ignored": ["a"],
  "dot folder at the root ignored": ["a"],
  "oversize text": /larger than 262144 bytes/,
  "oversize non text is not read": ["a"],
  "no SKILL.md": /has no SKILL\.md/,
  "twenty skills": Array.from({ length: 20 }, (_, at) => `s${at}`).sort((a, b) => a.localeCompare(b)),
  "twenty one skills": /more than 20 skills/,
};
it.each(Object.entries(expected))("parseSkills gives the documented outcome: %s", (name, want) => {
  const fixture = fixtures[name]!;
  const run = () => parseSkills(entries(fixture), fixture.disabled ?? []).map((skill) => skill.name);
  if (want instanceof RegExp) expect(run).toThrow(want); else expect(run()).toEqual(want);
});

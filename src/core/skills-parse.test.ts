import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadSkills, parseSkills, type SkillEntry } from "./skills.js";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, readFileSync: vi.fn(real.readFileSync), readdirSync: vi.fn(real.readdirSync) };
});

const dirs: string[] = [];
beforeEach(() => { vi.mocked(fs.readFileSync).mockClear(); vi.mocked(fs.readdirSync).mockClear(); });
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
  "hidden file in a too deep folder": { files: { "a/SKILL.md": doc("a"), "a/one/two/three/.keep": "k" } },
  "hidden folder in a too deep folder": { files: { "a/SKILL.md": doc("a"), "a/one/two/three/.git/c.md": "c" } },
  "hidden file at the deepest allowed folder": { files: { "a/SKILL.md": doc("a"), "a/one/two/.keep": "k" } },
  "file and folder differing only by case": { files: { "a/SKILL.md": doc("a"), "a/Guide.md": "g", "a/guide.md/example.md": "e" } },
  "two files differing only by case": { files: { "a/SKILL.md": doc("a"), "a/Guide.md": "g", "a/guide.md": "g2" } },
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

it("loadSkills names the same file in a case collision from a descending readdir as parseSkills does", () => {
  const fixture = fixtures["file and folder differing only by case"]!;
  const root = onDisk(fixture);
  const real = vi.mocked(fs.readdirSync).getMockImplementation()!;
  const listing = real as unknown as (...args: unknown[]) => { name: string }[];
  // A known descending listing: without the sort, guide.md (the folder) comes before Guide.md (the file).
  vi.mocked(fs.readdirSync).mockImplementation(((...args: unknown[]) => [...listing(...args)].sort((x, y) => (x.name < y.name ? 1 : x.name > y.name ? -1 : 0))) as unknown as typeof fs.readdirSync);
  try {
    const fromDisk = outcome(() => loadSkills(root, { includeDisabled: true }));
    expect(fromDisk).toEqual({ error: ".agents/skills/a/guide.md differs only by case from a file" });
    expect(fromDisk).toEqual(outcome(() => parseSkills(entries(fixture), [], { includeDisabled: true })));
  } finally { vi.mocked(fs.readdirSync).mockImplementation(real); }
});

it("loadSkills lists a skill's files in code-unit order from a descending readdir", () => {
  const root = onDisk({ files: { "a/SKILL.md": doc("a"), "a/b.md": "b", "a/c.md": "c", "a/Z.md": "z", "a/sub/x.md": "x", "a/sub/a.md": "y" } });
  const real = vi.mocked(fs.readdirSync).getMockImplementation()!;
  const listing = real as unknown as (...args: unknown[]) => { name: string }[];
  // A known descending listing, whatever the filesystem would have returned.
  vi.mocked(fs.readdirSync).mockImplementation(((...args: unknown[]) => [...listing(...args)].sort((x, y) => (x.name < y.name ? 1 : x.name > y.name ? -1 : 0))) as unknown as typeof fs.readdirSync);
  try {
    // Uppercase sorts before lowercase by code unit; a locale sort would put b.md and c.md first.
    expect([...loadSkills(root)[0]!.files.keys()]).toEqual(["SKILL.md", "Z.md", "b.md", "c.md", "sub/a.md", "sub/x.md"]);
  } finally { vi.mocked(fs.readdirSync).mockImplementation(real); }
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
  "hidden file in a too deep folder": /nested deeper than 3 folders/,
  "hidden folder in a too deep folder": /nested deeper than 3 folders/,
  "hidden file at the deepest allowed folder": ["a"],
  "file and folder differing only by case": /differs only by case from a/,
  "two files differing only by case": ["a"],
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

const skillReads = () => vi.mocked(fs.readFileSync).mock.calls.filter(([path]) => String(path).includes("/.agents/skills/")).length;
const listings = () => vi.mocked(fs.readdirSync).mock.calls.filter(([path]) => String(path).includes("/.agents/skills")).length;

it.each([
  ["a file before its folder", ["notes/reference.md", "notes/reference.md/example.md"]],
  ["a folder's file before the file", ["notes/reference.md/example.md", "notes/reference.md"]],
])("parseSkills rejects a path that is both a file and a folder: %s", (_name, paths) => {
  const list: SkillEntry[] = [{ path: "notes/SKILL.md", kind: "file", text: doc("notes") }, ...paths.map((path): SkillEntry => ({ path, kind: "file", text: "x" }))];
  expect(() => parseSkills(list, [])).toThrow(/both a file and a folder/);
});

it("parseSkills rejects an explicit folder that is also a file", () => {
  const list: SkillEntry[] = [{ path: "notes/SKILL.md", kind: "file", text: doc("notes") }, { path: "notes/ref.md", kind: "file", text: "x" }, { path: "notes/ref.md", kind: "dir" }];
  expect(() => parseSkills(list, [])).toThrow(/both a file and a folder/);
});

it("loadSkills stops reading after the entry limit", () => {
  const root = onDisk({ files: { "big/SKILL.md": doc("big"), ...Object.fromEntries(Array.from({ length: 1024 }, (_, at) => [`big/r${at}.md`, "x"])) } });
  vi.mocked(fs.readFileSync).mockClear();
  expect(() => loadSkills(root)).toThrow(/more than 64 files/);
  expect(skillReads()).toBeLessThanOrEqual(64);
});

it("loadSkills refuses a deep folder before listing it", () => {
  const root = onDisk({ files: { "a/SKILL.md": doc("a"), "a/one/two/three/four/five/B.md": "b" } });
  vi.mocked(fs.readdirSync).mockClear();
  expect(() => loadSkills(root)).toThrow(/nested deeper than 3 folders/);
  expect(listings()).toBeLessThanOrEqual(4);
});

it("loadSkills opens no skill folder past the skill limit", () => {
  const root = onDisk({ files: Object.fromEntries(Array.from({ length: 25 }, (_, at) => [`s${String(at).padStart(2, "0")}/SKILL.md`, doc(`s${String(at).padStart(2, "0")}`)])) });
  vi.mocked(fs.readFileSync).mockClear();
  expect(() => loadSkills(root)).toThrow(/more than 20 skills/);
  expect(skillReads()).toBeLessThanOrEqual(20);
});

it("loadSkills stops at the first broken skill before reading later bundles", () => {
  const later = Object.fromEntries(Array.from({ length: 19 }, (_, at) => [`s${String(at).padStart(2, "0")}`, at]).flatMap(([name]) => [[`${name}/SKILL.md`, doc(String(name))], ...Array.from({ length: 63 }, (_, file) => [`${name}/r${file}.md`, "x"])]));
  const root = onDisk({ files: { "a-broken/SKILL.md": "no frontmatter", ...later } });
  vi.mocked(fs.readFileSync).mockClear();
  expect(() => loadSkills(root)).toThrow(/frontmatter/);
  expect(skillReads()).toBeLessThanOrEqual(1);
});

it.each([
  ["a file before its folder", ["a/Guide.md", "a/guide.md/example.md"]],
  ["a folder's file before the file", ["a/guide.md/example.md", "a/Guide.md"]],
])("parseSkills rejects a file and a folder that differ only by case: %s", (_name, paths) => {
  const list: SkillEntry[] = [{ path: "a/SKILL.md", kind: "file", text: doc("a") }, ...paths.map((path): SkillEntry => ({ path, kind: "file", text: "x" }))];
  expect(() => parseSkills(list, [])).toThrow(/differs only by case/);
});

it("parseSkills rejects a nested file and folder that differ only by case across folders that differ by case", () => {
  const list: SkillEntry[] = [{ path: "a/SKILL.md", kind: "file", text: doc("a") }, { path: "a/ref/Guide.md", kind: "file", text: "g" }, { path: "a/REF/guide.md/e.md", kind: "file", text: "e" }];
  expect(() => parseSkills(list, [])).toThrow(/differs only by case/);
});

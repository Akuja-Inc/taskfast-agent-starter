import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAX_FILE_BYTES } from "./core/skills.js";
import { captureCli, EXPORT_LIMITS, exportTaskfastSkill, mergeProvenance, readProvenance, SkillExportError, type Capture } from "./skill-export.js";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, readSync: vi.fn(real.readSync), readFileSync: vi.fn(real.readFileSync) };
});

const BUNDLE = join(import.meta.dirname, "../test/fixtures/cli/skills/taskfast-agent");
const roots: string[] = [];
let parent: string;
beforeEach(() => { parent = mkdtempSync(join(tmpdir(), "skill-export-")); roots.push(parent); });
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));

type Call = { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; limits: unknown };
function fake(overrides: { version?: { status: number; stdout: string }; exported?: { status: number; stdout: string }; write?: (cwd: string) => void } = {}) {
  const calls: Call[] = [];
  const capture: Capture = (cmd, args, cwd, env, limits) => {
    calls.push({ cmd, args, cwd, env, limits });
    if (args[0] === "--version") return overrides.version ?? { status: 0, stdout: "taskfast 0.21.0\n" };
    (overrides.write ?? ((at) => cpSync(BUNDLE, join(at, ".agents/skills/taskfast-agent"), { recursive: true })))(cwd);
    return overrides.exported ?? { status: 0, stdout: "" };
  };
  return { calls, capture };
}
const run = (capture: Capture, cliEnv = "prod", bin = "/opt/named-taskfast") => exportTaskfastSkill({ bin, cliEnv, path: "/usr/bin", parent, capture });

it.each(["prod", "staging", "local"])("runs the named binary with the environment named, always, including %s", (cliEnv) => {
  const { calls, capture } = fake();
  run(capture, cliEnv);
  expect(calls.map(({ cmd }) => cmd)).toEqual(["/opt/named-taskfast", "/opt/named-taskfast"]);
  expect(calls[0]!.args).toEqual(["--version"]);
  expect(calls[1]!.args).toEqual(["--env", cliEnv, `--config=${calls[1]!.cwd}/absent.json`, "--no-trace", "skills", "--yes"]);
});

it("gives both child commands only PATH and an empty home, one scratch folder and the bounded limits", () => {
  const { calls, capture } = fake();
  run(capture);
  for (const call of calls) {
    expect(call.env).toEqual({ PATH: "/usr/bin", HOME: call.cwd });
    expect(call.cwd.startsWith(`${parent}/export-`)).toBe(true);
    expect(call.limits).toEqual({ timeoutMs: 10_000, maxBytes: 64 * 1024 });
  }
  expect(calls[0]!.cwd).toBe(calls[1]!.cwd);
  expect(EXPORT_LIMITS).toEqual({ timeoutMs: 10_000, maxBytes: 64 * 1024 });
});

it("returns the version, the files and the sha256 of each file, and removes its scratch folder", () => {
  const { capture } = fake();
  const exported = run(capture);
  expect(exported.version).toBe("0.21.0");
  expect(exported.files.get("SKILL.md")).toBe(readFileSync(join(BUNDLE, "SKILL.md"), "utf8"));
  expect(exported.hashes["SKILL.md"]).toBe(createHash("sha256").update(readFileSync(join(BUNDLE, "SKILL.md"))).digest("hex"));
  expect(Object.keys(exported.hashes).sort()).toEqual([...exported.files.keys()].sort());
  expect(readdirSync(parent)).toEqual([]);
});

const failures: { name: string; step: SkillExportError["step"] | "plain"; options: Parameters<typeof fake>[0]; error: RegExp }[] = [
  { name: "a version check that exits nonzero", step: "version", options: { version: { status: 1, stdout: "" } }, error: /version check failed/ },
  { name: "a version check that times out or overflows (status -1)", step: "version", options: { version: { status: -1, stdout: "" } }, error: /version check failed/ },
  { name: "garbage version output", step: "version", options: { version: { status: 0, stdout: "not a version" } }, error: /invalid version/ },
  { name: "version output with extra words", step: "version", options: { version: { status: 0, stdout: "taskfast 0.21.0 extra words\n" } }, error: /invalid version/ },
  { name: "an export that exits nonzero", step: "command", options: { exported: { status: 1, stdout: "" } }, error: /export failed/ },
  { name: "an export that writes no skill", step: "skill", options: { write: () => {} }, error: /exported no skill, not taskfast-agent/ },
  { name: "an export of a different skill", step: "skill", options: { write: (cwd) => { mkdirSync(join(cwd, ".agents/skills/other"), { recursive: true }); writeFileSync(join(cwd, ".agents/skills/other/SKILL.md"), "---\nname: other\ndescription: Another skill.\n---\nBody.\n"); } }, error: /not taskfast-agent/ },
  { name: "a bundle with a symlink", step: "plain", options: { write: (cwd) => { cpSync(BUNDLE, join(cwd, ".agents/skills/taskfast-agent"), { recursive: true }); symlinkSync("/etc/passwd", join(cwd, ".agents/skills/taskfast-agent/reference/passwd.md")); } }, error: /passwd\.md is a symlink/ },
];
it.each(failures)("refuses $name and removes its scratch folder", ({ step, options, error }) => {
  const { capture } = fake(options);
  let thrown: unknown;
  try { run(capture); } catch (caught) { thrown = caught; }
  expect((thrown as Error).message).toMatch(error);
  if (step === "plain") expect(thrown).not.toBeInstanceOf(SkillExportError);
  else expect((thrown as SkillExportError).step).toBe(step);
  expect(readdirSync(parent)).toEqual([]);
});

it("never runs the export after a failed version check", () => {
  const { calls, capture } = fake({ version: { status: 1, stdout: "" } });
  expect(() => run(capture)).toThrow();
  expect(calls).toHaveLength(1);
});

const noisyCli = () => {
  const bin = join(parent, "noisy-taskfast");
  writeFileSync(bin, `#!${process.execPath}\nprocess.stdout.write("taskfast 0.21.0\\n" + " ".repeat(128 * 1024));\n`);
  chmodSync(bin, 0o700);
  return bin;
};
it("treats a version line followed by more output than the cap as a failed export, though the exit code is 0", () => {
  const bin = noisyCli();
  const result = captureCli(bin, ["--version"], parent, { PATH: process.env.PATH ?? "" }, EXPORT_LIMITS);
  expect(result.status).not.toBe(0);
  expect(result.error).toMatch(/ENOBUFS/);
  const scratch = mkdtempSync(join(tmpdir(), "skill-export-parent-"));
  roots.push(scratch);
  expect(() => exportTaskfastSkill({ bin, cliEnv: "prod", path: process.env.PATH ?? "", parent: scratch })).toThrow(/version check failed/);
  expect(readdirSync(scratch)).toEqual([]);
});

const exported = { version: "0.21.0", files: new Map<string, string>(), hashes: { "SKILL.md": "a".repeat(64) } };
it("merges one skill's entry without touching the others", () => {
  const other = { source: "owner", version: "1", files: { "SKILL.md": "b".repeat(64) } };
  const merged = JSON.parse(mergeProvenance(JSON.stringify({ other }), exported));
  expect(merged.other).toEqual(other);
  expect(merged["taskfast-agent"]).toEqual({ source: "taskfast-cli", version: "0.21.0", files: exported.hashes });
});

it("replaces only its own earlier entry", () => {
  const first = mergeProvenance(undefined, { ...exported, version: "0.20.0" });
  const second = JSON.parse(mergeProvenance(first, exported));
  expect(second["taskfast-agent"].version).toBe("0.21.0");
  expect(Object.keys(second)).toEqual(["taskfast-agent"]);
});

it("writes two-space JSON with a final newline", () => {
  expect(mergeProvenance(undefined, exported)).toBe(`${JSON.stringify({ "taskfast-agent": { source: "taskfast-cli", version: "0.21.0", files: exported.hashes } }, null, 2)}\n`);
});

it("accepts a merged provenance file of exactly the console's size limit and refuses one byte more", () => {
  const sized = (pad: number) => mergeProvenance(JSON.stringify({ pad: "x".repeat(pad) }), exported);
  const base = Buffer.byteLength(sized(0));
  expect(Buffer.byteLength(sized(MAX_FILE_BYTES - base))).toBe(MAX_FILE_BYTES);
  expect(() => sized(MAX_FILE_BYTES - base + 1)).toThrow(/larger than 262144 bytes/);
});

it.each([["not json", /not valid JSON/], ["[]", /must be a JSON object/], ["null", /must be a JSON object/], ['"text"', /must be a JSON object/]])("refuses an existing provenance file of %s", (text, error) => {
  expect(() => mergeProvenance(text, exported)).toThrow(error);
});

it("captureCli returns the status and output of a command that finishes", () => {
  const result = captureCli(process.execPath, ["-e", "process.stdout.write('hi')"], parent, { PATH: process.env.PATH ?? "" }, { timeoutMs: 5_000, maxBytes: 1024 });
  expect(result).toEqual({ status: 0, stdout: "hi" });
});

it("captureCli reports a failure for a command that outlives its timeout", () => {
  const started = Date.now();
  const result = captureCli(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], parent, { PATH: process.env.PATH ?? "" }, { timeoutMs: 200, maxBytes: 1024 });
  expect(result.status).not.toBe(0);
  expect(Date.now() - started).toBeLessThan(5_000);
});

it("captureCli reports a failure for a command whose output passes the limit", () => {
  const result = captureCli(process.execPath, ["-e", "process.stdout.write('x'.repeat(5000))"], parent, { PATH: process.env.PATH ?? "" }, { timeoutMs: 5_000, maxBytes: 100 });
  expect(result.status).not.toBe(0);
});

it("captureCli reports a failure for a command that does not exist", () => {
  expect(captureCli(join(parent, "missing"), [], parent, {}, { timeoutMs: 1000, maxBytes: 100 }).status).toBe(-1);
});

it("reads no provenance file when none exists", () => {
  expect(readProvenance(join(parent, "provenance.json"))).toBeUndefined();
});

it("reads a normal provenance file whole, up to the limit", () => {
  writeFileSync(join(parent, "small.json"), '{"a":1}');
  expect(readProvenance(join(parent, "small.json"))).toBe('{"a":1}');
  writeFileSync(join(parent, "exact.json"), "x".repeat(MAX_FILE_BYTES));
  expect(readProvenance(join(parent, "exact.json"))).toHaveLength(MAX_FILE_BYTES);
});

it.each([
  ["a directory", (path: string) => mkdirSync(path)],
  ["a pipe", (path: string) => execFileSync("mkfifo", [path])],
  ["a link to a normal file", (path: string) => { writeFileSync(`${path}.real`, "{}"); symlinkSync(`${path}.real`, path); }],
])("refuses %s at the provenance path, naming the file, without blocking", (_name, make) => {
  const path = join(parent, "provenance.json");
  make(path);
  expect(() => readProvenance(path, ".agents/provenance.json")).toThrow(/\.agents\/provenance\.json must be a regular file/);
});

it("refuses a file over the limit after reading at most one byte past it, never the whole file", () => {
  const path = join(parent, "huge.json");
  const fd = fs.openSync(path, "w");
  fs.ftruncateSync(fd, 64 * 1024 * 1024);
  fs.closeSync(fd);
  vi.mocked(fs.readSync).mockClear();
  vi.mocked(fs.readFileSync).mockClear();
  expect(() => readProvenance(path, ".agents/provenance.json")).toThrow(/\.agents\/provenance\.json is larger than 262144 bytes/);
  const bytes = vi.mocked(fs.readSync).mock.results.reduce((total, result) => total + (result.value as number), 0);
  expect(bytes).toBeLessThanOrEqual(MAX_FILE_BYTES + 1);
  expect(fs.readFileSync).not.toHaveBeenCalled();
});

import { chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import { writeFileAtomic } from "./folder.js";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, openSync: vi.fn(real.openSync), fsyncSync: vi.fn(real.fsyncSync), renameSync: vi.fn(real.renameSync) };
});
vi.mock("node:crypto", async (original) => {
  const real = await original<typeof import("node:crypto")>();
  return { ...real, randomUUID: vi.fn(real.randomUUID) };
});

const roots: string[] = [];
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "atomic-write-"));
  roots.push(dir);
  vi.mocked(fs.openSync).mockClear();
  vi.mocked(fs.fsyncSync).mockClear();
  vi.mocked(fs.renameSync).mockClear();
});
afterEach(() => roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })));
const mode = (path: string) => statSync(path).mode & 0o777;
const withUmask = (mask: number, run: () => void) => {
  const previous = process.umask(mask);
  try { run(); } finally { process.umask(previous); }
};

it("writes the exact bytes, including a byte order mark and non-ASCII text", () => {
  const text = "﻿café ✓\n";
  writeFileAtomic(join(dir, "a.md"), text, 0o600);
  expect(readFileSync(join(dir, "a.md"))).toEqual(Buffer.from(text, "utf8"));
});

it("replaces an existing file and leaves no temporary file", () => {
  writeFileSync(join(dir, "a.md"), "old");
  writeFileAtomic(join(dir, "a.md"), "new", 0o600);
  expect(readFileSync(join(dir, "a.md"), "utf8")).toBe("new");
  expect(readdirSync(dir)).toEqual(["a.md"]);
});

it.each([0o022, 0o077])("gives an explicit mode exactly, whatever the umask (%o)", (mask) => {
  withUmask(mask, () => {
    writeFileAtomic(join(dir, "wide.md"), "x", 0o644);
    writeFileAtomic(join(dir, "narrow.md"), "x", 0o600);
  });
  expect([mode(join(dir, "wide.md")), mode(join(dir, "narrow.md"))]).toEqual([0o644, 0o600]);
});

it("keeps an existing file's mode when none is given, and uses 0644 for a new file", () => {
  writeFileSync(join(dir, "kept.md"), "old");
  chmodSync(join(dir, "kept.md"), 0o640);
  withUmask(0o077, () => {
    writeFileAtomic(join(dir, "kept.md"), "new");
    writeFileAtomic(join(dir, "fresh.md"), "new");
  });
  expect([mode(join(dir, "kept.md")), mode(join(dir, "fresh.md"))]).toEqual([0o640, 0o644]);
});

it("creates its temporary file exclusively, without following links, at mode 0600, beside the target", () => {
  writeFileAtomic(join(dir, "a.md"), "x", 0o644);
  const [path, flags, created] = vi.mocked(fs.openSync).mock.calls.find(([opened]) => String(opened).includes(".tmp-"))!;
  expect(String(path).startsWith(`${dir}/.tmp-`)).toBe(true);
  expect(flags).toBe(constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
  expect(created).toBe(0o600);
});

it("flushes the temporary file, then renames it, then flushes the parent directory", () => {
  writeFileAtomic(join(dir, "a.md"), "x", 0o600);
  const opens = vi.mocked(fs.openSync);
  const pathOf = (fd: number, before: number) => {
    const found = opens.mock.calls.map(([path], at) => ({ path: String(path), fd: opens.mock.results[at]!.value as number, order: opens.mock.invocationCallOrder[at]! }))
      .filter((open) => open.fd === fd && open.order < before).at(-1);
    return found?.path;
  };
  const steps = [
    ...vi.mocked(fs.fsyncSync).mock.calls.map(([fd], at) => ({ order: vi.mocked(fs.fsyncSync).mock.invocationCallOrder[at]!, step: `flush ${pathOf(fd as number, vi.mocked(fs.fsyncSync).mock.invocationCallOrder[at]!)}` })),
    ...vi.mocked(fs.renameSync).mock.calls.map(([from, to], at) => ({ order: vi.mocked(fs.renameSync).mock.invocationCallOrder[at]!, step: `rename ${String(from)} ${String(to)}` })),
  ].sort((a, b) => a.order - b.order).map(({ step }) => step.replaceAll(/\.tmp-[0-9a-f-]+/g, ".tmp-ID"));
  expect(steps).toEqual([`flush ${dir}/.tmp-ID`, `rename ${dir}/.tmp-ID ${dir}/a.md`, `flush ${dir}`]);
});

it("refuses a temporary name that already exists as a link and never writes through it", () => {
  const victim = join(dir, "victim.txt");
  writeFileSync(victim, "untouched");
  symlinkSync(victim, join(dir, ".tmp-fixed"));
  vi.mocked(crypto.randomUUID).mockReturnValueOnce("fixed" as ReturnType<typeof crypto.randomUUID>);
  expect(() => writeFileAtomic(join(dir, "a.md"), "x", 0o600)).toThrow(/EEXIST/);
  expect(readFileSync(victim, "utf8")).toBe("untouched");
  expect(existsSync(join(dir, "a.md"))).toBe(false);
});

it("ignores a stale temporary file left by a crash", () => {
  writeFileSync(join(dir, ".tmp-stale"), "left over");
  writeFileAtomic(join(dir, "a.md"), "x", 0o600);
  expect(readFileSync(join(dir, "a.md"), "utf8")).toBe("x");
  expect(readFileSync(join(dir, ".tmp-stale"), "utf8")).toBe("left over");
});

it("replaces a symlinked destination instead of writing through it", () => {
  const target = join(dir, "target.txt");
  writeFileSync(target, "target");
  symlinkSync(target, join(dir, "link.md"));
  writeFileAtomic(join(dir, "link.md"), "new", 0o600);
  expect(readFileSync(target, "utf8")).toBe("target");
  expect(fs.lstatSync(join(dir, "link.md")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(dir, "link.md"), "utf8")).toBe("new");
});

it("leaves the old file and no temporary file when the rename fails", () => {
  mkdirSync(join(dir, "occupied"));
  writeFileSync(join(dir, "occupied", "keep.md"), "keep");
  expect(() => writeFileAtomic(join(dir, "occupied"), "x", 0o600)).toThrow();
  expect(readdirSync(dir)).toEqual(["occupied"]);
  expect(readFileSync(join(dir, "occupied", "keep.md"), "utf8")).toBe("keep");
});

it("leaves no temporary file when a step before the rename fails", () => {
  writeFileSync(join(dir, "a.md"), "old");
  expect(() => writeFileAtomic(join(dir, "a.md"), "new", -1)).toThrow();
  expect(readFileSync(join(dir, "a.md"), "utf8")).toBe("old");
  expect(readdirSync(dir)).toEqual(["a.md"]);
});

it("fails without creating anything when the folder is missing", () => {
  expect(() => writeFileAtomic(join(dir, "missing", "a.md"), "x", 0o600)).toThrow(/ENOENT/);
  expect(readdirSync(dir)).toEqual([]);
});

it("writes a destination name of the longest length the filesystem allows", () => {
  const name = `${"a".repeat(252)}.md`;
  writeFileAtomic(join(dir, name), "x", 0o600);
  expect(readdirSync(dir)).toEqual([name]);
});

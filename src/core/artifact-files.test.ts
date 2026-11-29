import { execFileSync } from "node:child_process";
import { chmodSync, closeSync, constants, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureDirectory, MAX_FILE_BYTES, readRegularFile, syncRegularFile } from "./artifact-files.js";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "artifact-files-")); dirs.push(dir); return dir; };
const BYTES = Buffer.from("verified");

type Topology = { name: string; make(path: string, outside: string): () => void; read: boolean };
const TOPOLOGIES: Topology[] = [
  { name: "a symlink", read: true, make: (path, outside) => { symlinkSync(outside, path); return () => {}; } },
  { name: "a directory", read: true, make: (path) => { mkdirSync(path); return () => {}; } },
  { name: "a named pipe with an open non-blocking reader", read: true, make: (path) => {
    execFileSync("mkfifo", [path]);
    const reader = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    return () => closeSync(reader);
  } },
];

describe.skipIf(process.platform === "win32")("a destination that is not a plain writable file", () => {
  it.each(TOPOLOGIES)("is refused on write when it is $name, leaving the outside target alone", ({ make }) => {
    const dir = folder();
    const outside = join(dir, "outside");
    writeFileSync(outside, "outside");
    const path = join(dir, "leaf");
    const release = make(path, outside);
    try {
      expect(() => syncRegularFile(path, BYTES, "artifact", "leaf")).toThrow(/symlink|not a regular file|EACCES/);
    } finally { release(); }
    expect(readFileSync(outside, "utf8")).toBe("outside");
  });
  it.skipIf(process.getuid?.() === 0)("is refused on write when it is a read-only file", () => {
    const path = join(folder(), "leaf");
    writeFileSync(path, "locked", { mode: 0o400 });
    expect(() => syncRegularFile(path, BYTES, "artifact", "leaf")).toThrow(/EACCES/);
    expect(readFileSync(path, "utf8")).toBe("locked");
  });
  it.each(TOPOLOGIES.filter((topology) => topology.read))("is refused on read when it is $name", ({ make }) => {
    const dir = folder();
    const outside = join(dir, "outside");
    writeFileSync(outside, "outside");
    const path = join(dir, "leaf");
    const release = make(path, outside);
    try { expect(() => readRegularFile(path, "media", "leaf")).toThrow(/symlink|not a regular file/); }
    finally { release(); }
    expect(readFileSync(outside, "utf8")).toBe("outside");
  });
});

describe.skipIf(process.platform === "win32")("a file with other hard links", () => {
  it("is refused on write and read, leaving the other file's mode and contents alone", () => {
    const dir = folder();
    const outside = join(dir, "outside");
    writeFileSync(outside, "outside", { mode: 0o644 });
    chmodSync(outside, 0o644);
    const path = join(dir, "leaf");
    linkSync(outside, path);
    expect(() => syncRegularFile(path, BYTES, "media", "leaf")).toThrow("other hard links");
    expect(() => readRegularFile(path, "media", "leaf")).toThrow("other hard links");
    expect(readFileSync(outside, "utf8")).toBe("outside");
    expect(statSync(outside).mode & 0o777).toBe(0o644);
  });
});

describe("readRegularFile size", () => {
  it("refuses a sparse file one byte over the limit before allocating, and reads one at the limit's edge", () => {
    const path = join(folder(), "leaf");
    writeFileSync(path, "");
    truncateSync(path, MAX_FILE_BYTES + 1);
    expect(() => readRegularFile(path, "media", "leaf")).toThrow("is larger than");
    truncateSync(path, MAX_FILE_BYTES);
    expect(readRegularFile(path, "media", "leaf")?.length).toBe(MAX_FILE_BYTES);
  });
});

describe("syncRegularFile", () => {
  it("creates a private file, leaves identical bytes and their mtime alone, and rewrites other bytes", () => {
    const path = join(folder(), "leaf");
    expect(syncRegularFile(path, BYTES, "artifact", "leaf")).toBe("written");
    const known = new Date(1_000_000_000_000);
    utimesSync(path, known, known);
    expect(syncRegularFile(path, BYTES, "artifact", "leaf")).toBe("unchanged");
    expect(statSync(path).mtimeMs).toBe(known.getTime());
    expect(syncRegularFile(path, Buffer.from("other!!!"), "artifact", "leaf")).toBe("written");
    expect(readFileSync(path, "utf8")).toBe("other!!!");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
  it("reuses an identical private file that is read-only", () => {
    const path = join(folder(), "leaf");
    writeFileSync(path, BYTES, { mode: 0o400 });
    chmodSync(path, 0o400);
    expect(syncRegularFile(path, BYTES, "media", "leaf")).toBe("unchanged");
    expect(statSync(path).mode & 0o777).toBe(0o400);
  });
  it("notices a difference only in the last byte of a file larger than one chunk", () => {
    const path = join(folder(), "leaf");
    const big = Buffer.alloc(200 * 1024, 7);
    syncRegularFile(path, big, "artifact", "leaf");
    const changed = Buffer.from(big);
    changed[changed.length - 1] = 8;
    writeFileSync(path, changed);
    expect(syncRegularFile(path, big, "artifact", "leaf")).toBe("written");
    expect(readFileSync(path).equals(big)).toBe(true);
  });
  it("rewrites a file of another size without reading it, and tightens its mode", () => {
    const path = join(folder(), "leaf");
    writeFileSync(path, BYTES, { mode: 0o644 });
    chmodSync(path, 0o644);
    expect(syncRegularFile(path, BYTES, "artifact", "leaf")).toBe("unchanged");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    truncateSync(path, 3 * 1024 ** 3);
    expect(syncRegularFile(path, BYTES, "artifact", "leaf")).toBe("written");
    expect(statSync(path).size).toBe(BYTES.length);
  });
});

describe("ensureDirectory", () => {
  it("creates missing folders one segment at a time and refuses a symlinked or file segment", () => {
    const dir = folder();
    ensureDirectory(dir, join(dir, "a/b/c"), "artifact");
    expect(statSync(join(dir, "a/b/c")).isDirectory()).toBe(true);
    expect(statSync(join(dir, "a")).mode & 0o777).toBe(0o700);
    const outside = folder();
    symlinkSync(outside, join(dir, "linked"));
    expect(() => ensureDirectory(dir, join(dir, "linked/x"), "artifact")).toThrow("must not use a symlink");
    writeFileSync(join(dir, "plain"), "x");
    expect(() => ensureDirectory(dir, join(dir, "plain/x"), "artifact")).toThrow("must not use a file");
  });
});

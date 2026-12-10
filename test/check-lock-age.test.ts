import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { added, checkRegistry, lockedVersions } from "../scripts/check-lock-age.mjs";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const HOUR = 3_600_000;
const sum = (seed: string) => `sha512-${Buffer.alloc(64, seed).toString("base64")}`;
const lock = (packages: Record<string, string[]>) => `{\n  "lockfileVersion": 2,\n  "packages": {\n${Object.entries(packages).map(([key, [id, source = "", checksum = sum("a")]]) => `    "${key}": ["${id}", "${source}", {}, "${checksum}"],`).join("\n")}\n  }\n}\n`;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();

it("reads registry versions from the real bun.lock, trailing commas and all", () => {
  const ids = lockedVersions(readFileSync(join(import.meta.dirname, "..", "bun.lock"), "utf8"));
  expect(ids.has("@earendil-works/pi-ai@1.9.0")).toBe(true);
  expect(ids.has("retry@0.13.1")).toBe(true);
});

it("checks the real package of an alias, as Bun writes it", () => {
  // `bun add myretry@npm:retry@0.13.1` writes "myretry": ["retry@0.13.1", "", {}, "sha512-..."].
  expect([...lockedVersions(lock({ myretry: ["retry@0.13.1"], "@s/x": ["@o/real@3.1.0"] })).keys()].sort()).toEqual(["@o/real@3.1.0", "retry@0.13.1"]);
});

it("rejects an npm entry whose source is not the default registry, even at an unchanged name and version", () => {
  expect(lockedVersions(lock({ a: ["a@1.0.0"] })).has("a@1.0.0")).toBe(true);
  expect(() => lockedVersions(lock({ a: ["a@1.0.0", "https://registry.example.test/"] }))).toThrow(/not the default npm registry/);
});

it("reports workspace and file entries as skipped, not as checked", () => {
  const skipped: string[] = [];
  const ids = lockedVersions(lock({ a: ["a@1.0.0"], w: ["app@workspace:."], f: ["f@file:../f"] }), skipped);
  expect([...ids.keys()]).toEqual(["a@1.0.0"]);
  expect(skipped).toEqual(["app@workspace:.", "f@file:../f"]);
});

it("refuses Git entries", () => {
  for (const id of ["b@github:o/r#abc", "b@git+https://x.test/r.git#abc", "b@git:o/r"]) {
    expect(() => lockedVersions(lock({ b: [id] }))).toThrow(/Git or remote tarball/);
  }
});

it("refuses remote tarball entries", () => {
  for (const id of ["t@https://x.test/t.tgz", "t@http://x.test/t.tgz"]) {
    expect(() => lockedVersions(lock({ t: [id] }))).toThrow(/Git or remote tarball/);
  }
});

it("requires a well-formed checksum on every npm entry", () => {
  for (const bad of ["", "sha512-x", "sha1-abc", sum("a").slice(0, -4), sum("a").replace("sha512", "sha256")]) {
    expect(() => lockedVersions(lock({ a: ["a@1.0.0", "", bad] }))).toThrow(/no valid checksum/);
  }
  expect(lockedVersions(lock({ a: ["a@1.0.0"] })).get("a@1.0.0")).toBe(sum("a"));
});

it("fails closed on an entry form it does not understand", () => {
  expect(() => lockedVersions(lock({ a: ["a@latest"] }))).toThrow(/not a form this check understands/);
  expect(() => lockedVersions(lock({ a: ["a@npm:b@1.0.0"] }))).toThrow(/not a form this check understands/);
});

it("refuses one id locked under two different checksums, and accepts two identical ones", () => {
  expect(() => lockedVersions(lock({ a: ["a@1.0.0"], "x/a": ["a@1.0.0", "", sum("b")] }))).toThrow(/two different checksums/);
  expect(lockedVersions(lock({ a: ["a@1.0.0"], "x/a": ["a@1.0.0"] })).size).toBe(1);
});

it("keeps only versions that are new or changed against the base", () => {
  const base = lockedVersions(lock({ a: ["a@1.0.0"], b: ["b@1.0.0"] }));
  const head = lockedVersions(lock({ a: ["a@1.0.0"], b: ["b@1.1.0"], "@s/c": ["@s/c@2.0.0"] }));
  expect(added(head, base)).toEqual(["@s/c@2.0.0", "b@1.1.0"]);
});

it("treats a changed checksum at the same version as changed", () => {
  const base = lockedVersions(lock({ a: ["a@1.0.0"], b: ["b@1.0.0"] }));
  const head = lockedVersions(lock({ a: ["a@1.0.0", "", sum("b")], b: ["b@1.0.0"] }));
  expect(added(head, base)).toEqual(["a@1.0.0"]);
});

const reply = (times: Record<string, string>, integrity = sum("a")) => ({ time: times, versions: Object.fromEntries(Object.keys(times).map((v) => [v, { dist: { integrity } }])) });

it("flags a checksum that differs from the one npm publishes", async () => {
  const head = lockedVersions(lock({ a: ["a@1.0.0"], b: ["b@1.0.0", "", sum("b")] }));
  const get = async () => reply({ "1.0.0": at(100) });
  expect((await checkRegistry(["a@1.0.0", "b@1.0.0"], head, get, NOW)).mismatched).toEqual(["b@1.0.0"]);
});

it("fails closed when npm publishes no integrity for a version", async () => {
  const head = lockedVersions(lock({ a: ["a@1.0.0"] }));
  await expect(checkRegistry(["a@1.0.0"], head, async () => ({ time: { "1.0.0": at(100) }, versions: { "1.0.0": { dist: {} } } }), NOW)).rejects.toThrow(/no npm integrity for a@1\.0\.0/);
  await expect(checkRegistry(["a@1.0.0"], head, async () => ({ time: { "1.0.0": at(100) } }), NOW)).rejects.toThrow(/no npm integrity/);
});

it("flags a version younger than 24 hours and passes older ones, at the boundary too", async () => {
  const times: Record<string, string> = { a: at(1), b: at(23.9), c: at(24), d: at(500) };
  const ids = Object.keys(times).map((n) => `${n}@1.0.0`);
  const head = lockedVersions(lock(Object.fromEntries(ids.map((id) => [id, [id]]))));
  const get = async (name: string) => reply({ "1.0.0": times[name] });
  expect((await checkRegistry(ids, head, get, NOW)).young).toEqual(["a@1.0.0", "b@1.0.0"]);
});

it("reads one packument per package, not one per version", async () => {
  const calls: string[] = [];
  const head = lockedVersions(lock({ a: ["x@1.0.0"], b: ["x@2.0.0"] }));
  const get = async (name: string) => { calls.push(name); return reply({ "1.0.0": at(100), "2.0.0": at(100) }); };
  await checkRegistry(["x@1.0.0", "x@2.0.0"], head, get, NOW);
  expect(calls).toEqual(["x"]);
});

it("keeps at most eight packument requests in flight", async () => {
  const ids = Array.from({ length: 20 }, (_, i) => `p${i}@1.0.0`);
  const head = lockedVersions(lock(Object.fromEntries(ids.map((id) => [id, [id]]))));
  let open = 0;
  let peak = 0;
  const get = async () => { peak = Math.max(peak, ++open); await new Promise((r) => setTimeout(r, 5)); open--; return reply({ "1.0.0": at(100) }); };
  await checkRegistry(ids, head, get, NOW);
  expect(peak).toBe(8);
});

it("fails closed when the registry has no publish time for a version", async () => {
  const head = lockedVersions(lock({ a: ["a@1.0.0"] }));
  await expect(checkRegistry(["a@1.0.0"], head, async () => reply({ "0.9.0": at(100) }), NOW)).rejects.toThrow(/no npm publish time for a@1\.0\.0/);
  await expect(checkRegistry(["a@1.0.0"], head, async () => ({}), NOW)).rejects.toThrow(/no npm publish time/);
});

it("exits 1 when a checksum changed at the same version and npm publishes the old one, and contacts no npm when nothing changed", () => {
  const env = { ...process.env };
  for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split("\n")) delete env[name];
  const gitEnv = { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const dir = mkdtempSync(join(tmpdir(), "lock-age-"));
  try {
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "ignore", env: gitEnv });
    git("init", "-q", "--template=");
    writeFileSync(join(dir, "bun.lock"), lock({ a: ["a@1.0.0"] }));
    git("add", "."); git("commit", "-qm", "base");
    writeFileSync(join(dir, "bun.lock"), lock({ a: ["a@1.0.0", "", sum("b")] }));
    const answers = join(dir, "answers.mjs");
    const refuses = join(dir, "refuses.mjs");
    writeFileSync(answers, `globalThis.fetch = async () => Response.json(${JSON.stringify(reply({ "1.0.0": at(1000) }, sum("a")))});\n`);
    writeFileSync(refuses, `globalThis.fetch = async () => { throw new Error("npm contacted"); };\n`);
    const run = (stub: string) => spawnSync("node", ["--import", stub, join(import.meta.dirname, "..", "scripts", "check-lock-age.mjs"), "HEAD"], { cwd: dir, encoding: "utf8", env: gitEnv });
    const changed = run(answers);
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain("bun.lock checksums differ from the integrity npm publishes:\n  a@1.0.0");
    writeFileSync(join(dir, "bun.lock"), lock({ a: ["a@1.0.0"] }));
    const unchanged = run(refuses);
    expect(unchanged.stderr).not.toContain("npm contacted");
    expect(unchanged.status).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

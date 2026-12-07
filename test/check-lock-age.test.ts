import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { added, lockedVersions, tooYoung, unpublishedChecksums } from "../scripts/check-lock-age.mjs";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const HOUR = 3_600_000;
const sum = (seed: string) => `sha512-${Buffer.alloc(64, seed).toString("base64")}`;
const lock = (packages: Record<string, string[]>) => `{\n  "lockfileVersion": 2,\n  "packages": {\n${Object.entries(packages).map(([key, [id, source = "", checksum = sum("a")]]) => `    "${key}": ["${id}", "${source}", {}, "${checksum}"],`).join("\n")}\n  }\n}\n`;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * HOUR).toISOString();
const registry = (times: Record<string, Record<string, string>>) => async (name: string) => ({ time: times[name] });

it("reads registry versions from the real bun.lock, trailing commas and all", () => {
  const ids = lockedVersions(readFileSync(join(import.meta.dirname, "..", "bun.lock"), "utf8"));
  expect(ids.has("@earendil-works/pi-ai@1.2.0")).toBe(true);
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

it("flags a checksum that differs from the one npm publishes", async () => {
  const head = lockedVersions(lock({ a: ["a@1.0.0"], b: ["b@1.0.0", "", sum("b")] }));
  const get = async (name: string) => ({ versions: { "1.0.0": { dist: { integrity: sum("a") } } }, name });
  expect(await unpublishedChecksums(["a@1.0.0", "b@1.0.0"], head, get)).toEqual(["b@1.0.0"]);
});

it("fails closed when npm publishes no integrity for a version", async () => {
  const head = lockedVersions(lock({ a: ["a@1.0.0"] }));
  await expect(unpublishedChecksums(["a@1.0.0"], head, async () => ({ versions: { "1.0.0": { dist: {} } } }))).rejects.toThrow(/no npm integrity for a@1\.0\.0/);
  await expect(unpublishedChecksums(["a@1.0.0"], head, async () => ({}))).rejects.toThrow(/no npm integrity/);
});

it("flags a version younger than 24 hours and passes older ones, at the boundary too", async () => {
  const times = { a: { "1.0.0": at(1) }, b: { "1.0.0": at(23.9) }, c: { "1.0.0": at(24) }, d: { "1.0.0": at(500) } };
  expect(await tooYoung(["a@1.0.0", "b@1.0.0", "c@1.0.0", "d@1.0.0"], registry(times), NOW)).toEqual(["a@1.0.0", "b@1.0.0"]);
});

it("reads one packument per package, not one per version", async () => {
  const calls: string[] = [];
  const get = async (name: string) => { calls.push(name); return { time: { "1.0.0": at(100), "2.0.0": at(100) } }; };
  await tooYoung(["x@1.0.0", "x@2.0.0"], get, NOW);
  expect(calls).toEqual(["x"]);
});

it("fails closed when the registry has no publish time for a version", async () => {
  await expect(tooYoung(["a@1.0.0"], registry({ a: { "0.9.0": at(100) } }), NOW)).rejects.toThrow(/no npm publish time for a@1\.0\.0/);
  await expect(tooYoung(["a@1.0.0"], async () => ({}), NOW)).rejects.toThrow(/no npm publish time/);
});

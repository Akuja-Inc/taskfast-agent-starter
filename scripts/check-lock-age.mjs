#!/usr/bin/env node
// Fails when bun.lock adds or changes a version that npm published less than 24 hours ago.
// `bun install --frozen-lockfile` checks age only while Bun picks a version, never for a
// version already in the lockfile, so CI checks the lockfile itself against the PR's base.
// Usage: node scripts/check-lock-age.mjs <base git rev>   (a base without bun.lock checks every version)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const MIN_AGE_HOURS = 24;

const REGISTRY = /^((?:@[^/@]+\/)?[^/@:]+)@(\d+\.\d+\.\d+.*)$/;
const SKIPPED = /@(?:workspace|file|link):/;
const REMOTE = /@(?:github|git|git\+[a-z]+|https?):/;
const CHECKSUM = /^sha512-[A-Za-z0-9+/]{86}==$/;

export function lockedVersions(text, skipped = []) {
  // ponytail: bun.lock is JSON with trailing commas; stripping them is safe as no value holds ",}" or ",]".
  const lock = JSON.parse(text.replace(/,(\s*[}\]])/g, "$1"));
  const ids = new Map();
  for (const [id, source, , checksum] of Object.values(lock.packages ?? {})) {
    if (REGISTRY.test(id)) {
      if (source !== "") throw new Error(`bun.lock entry ${id} comes from ${JSON.stringify(source)}, not the default npm registry`);
      if (typeof checksum !== "string" || !CHECKSUM.test(checksum)) throw new Error(`bun.lock entry ${id} has no valid checksum`);
      if (ids.get(id) !== undefined && ids.get(id) !== checksum) throw new Error(`bun.lock entry ${id} has two different checksums`);
      ids.set(id, checksum);
    } else if (REMOTE.test(id)) throw new Error(`bun.lock entry ${id} is a Git or remote tarball dependency`);
    else if (SKIPPED.test(id)) skipped.push(id);
    else throw new Error(`bun.lock entry ${id} is not a form this check understands`);
  }
  return ids;
}

export const added = (head, base) => [...head].filter(([id, checksum]) => base.get(id) !== checksum).map(([id]) => id).sort();

// Returns the ids younger than `hours`. A missing or unreadable publish time throws: fail closed.
export async function tooYoung(ids, packument, now = Date.now(), hours = MIN_AGE_HOURS) {
  const names = [...new Set(ids.map((id) => id.slice(0, id.lastIndexOf("@"))))];
  const times = new Map();
  for (let at = 0; at < names.length; at += 8) {
    await Promise.all(names.slice(at, at + 8).map(async (name) => times.set(name, (await packument(name)).time ?? {})));
  }
  return ids.filter((id) => {
    const at = id.lastIndexOf("@");
    const published = Date.parse(times.get(id.slice(0, at))[id.slice(at + 1)]);
    if (Number.isNaN(published)) throw new Error(`no npm publish time for ${id}`);
    return now - published < hours * 3_600_000;
  });
}

export async function unpublishedChecksums(ids, head, packument) {
  const bad = [];
  for (const id of ids) {
    const at = id.lastIndexOf("@");
    const published = (await packument(id.slice(0, at))).versions?.[id.slice(at + 1)]?.dist?.integrity;
    if (typeof published !== "string") throw new Error(`no npm integrity for ${id}`);
    if (published !== head.get(id)) bad.push(id);
  }
  return bad;
}

const packument = async (name) => {
  const response = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`npm registry answered ${response.status} for ${name}`);
  return response.json();
};

async function main(baseRev) {
  let base = new Map();
  try { base = lockedVersions(execFileSync("git", ["show", `${baseRev}:bun.lock`], { encoding: "utf8", maxBuffer: 1 << 26, stdio: ["ignore", "pipe", "ignore"] })); } catch { /* no bun.lock at the base */ }
  const skipped = [];
  const fresh = added(lockedVersions(readFileSync("bun.lock", "utf8"), skipped), base);
  if (skipped.length) console.log(`not on the npm registry, not age-checked:\n  ${skipped.join("\n  ")}`);
  const cache = new Map();
  const cached = (name) => cache.get(name) ?? cache.set(name, packument(name)).get(name);
  const head = lockedVersions(readFileSync("bun.lock", "utf8"));
  const mismatched = await unpublishedChecksums(fresh, head, cached);
  if (mismatched.length) {
    console.error(`bun.lock checksums differ from the integrity npm publishes:\n  ${mismatched.join("\n  ")}`);
    process.exit(1);
  }
  const young = await tooYoung(fresh, cached);
  if (young.length) {
    console.error(`bun.lock adds versions published less than ${MIN_AGE_HOURS} hours ago:\n  ${young.join("\n  ")}\nWait a day, or pin an older version.`);
    process.exit(1);
  }
  console.log(`checked ${fresh.length} new or changed locked version(s); checksums match npm and none is younger than ${MIN_AGE_HOURS} hours`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) { console.error("usage: node scripts/check-lock-age.mjs <base git rev>"); process.exit(2); }
  main(process.argv[2]).catch((error) => { console.error(error.message); process.exit(1); });
}

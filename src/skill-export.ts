import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { closeSync, constants, lstatSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseTaskfastVersion } from "./core/cli.js";
import { loadSkills, MAX_FILE_BYTES } from "./core/skills.js";

export const TASKFAST_SKILL = "taskfast-agent";
export const EXPORT_LIMITS = { timeoutMs: 10_000, maxBytes: 64 * 1024 } as const;
export interface CaptureLimits { timeoutMs: number; maxBytes: number }
export type Capture = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, limits: CaptureLimits) => { status: number; stdout: string };
export interface Captured { status: number; stdout: string; error?: string }
export interface ExportedSkill { version: string; files: Map<string, string>; hashes: Record<string, string> }

export class SkillExportError extends Error {
  constructor(readonly step: "version" | "command" | "skill", message: string) { super(message); this.name = "SkillExportError"; }
}

export function captureCli(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, limits?: CaptureLimits, stderr: "pipe" | "inherit" = "pipe"): Captured {
  const result = spawnSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", stderr], ...(limits ? { timeout: limits.timeoutMs, maxBuffer: limits.maxBytes } : {}) });
  return { status: result.error ? -1 : result.status ?? -1, stdout: result.stdout ?? "", ...(result.error ? { error: result.error.message } : {}) };
}

export function exportTaskfastSkill(o: { bin: string; cliEnv: string; path: string; parent: string; capture?: Capture }): ExportedSkill {
  const capture: Capture = o.capture ?? ((cmd, args, cwd, env, limits) => captureCli(cmd, args, cwd, env, limits));
  const tmp = mkdtempSync(join(o.parent, "export-"));
  try {
    const env = { PATH: o.path, HOME: tmp };
    const probe = capture(o.bin, ["--version"], tmp, env, EXPORT_LIMITS);
    if (probe.status !== 0) throw new SkillExportError("version", "TaskFast CLI version check failed");
    const version = parseTaskfastVersion(probe.stdout, { strict: true })?.text;
    if (!version) throw new SkillExportError("version", "TaskFast CLI returned an invalid version");
    const args = ["--env", o.cliEnv, `--config=${join(tmp, "absent.json")}`, "--no-trace", "skills", "--yes"];
    if (capture(o.bin, args, tmp, env, EXPORT_LIMITS).status !== 0) throw new SkillExportError("command", "TaskFast skill export failed");
    const skills = loadSkills(tmp);
    if (skills.length !== 1 || skills[0]!.name !== TASKFAST_SKILL) throw new SkillExportError("skill", `taskfast skills exported ${skills.map((skill) => skill.name).join(", ") || "no skill"}, not ${TASKFAST_SKILL}`);
    const files = skills[0]!.files;
    return { version, files, hashes: Object.fromEntries([...files].map(([path, text]) => [path, createHash("sha256").update(text).digest("hex")])) };
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

export function readProvenance(path: string, label = ".agents/provenance.json"): string | undefined {
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found) return undefined;
  if (!found.isFile()) throw new Error(`${label} must be a regular file`);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = Buffer.alloc(MAX_FILE_BYTES + 1);
    let done = 0;
    while (done < bytes.length) {
      const read = readSync(fd, bytes, done, bytes.length - done, null);
      if (read === 0) break;
      done += read;
    }
    if (done > MAX_FILE_BYTES) throw new Error(`${label} is larger than ${MAX_FILE_BYTES} bytes; remove entries for skills you no longer use`);
    return bytes.toString("utf8", 0, done);
  } finally { closeSync(fd); }
}

export function mergeProvenance(existing: string | undefined, exported: ExportedSkill): string {
  let current: unknown = {};
  if (existing !== undefined) {
    try { current = JSON.parse(existing); } catch { throw new Error("provenance.json is not valid JSON"); }
  }
  if (typeof current !== "object" || current === null || Array.isArray(current)) throw new Error("provenance.json must be a JSON object");
  const merged = `${JSON.stringify({ ...current, [TASKFAST_SKILL]: { source: "taskfast-cli", version: exported.version, files: exported.hashes } }, null, 2)}\n`;
  if (Buffer.byteLength(merged) > MAX_FILE_BYTES) throw new Error(`provenance.json would be larger than ${MAX_FILE_BYTES} bytes; remove entries for skills you no longer use`);
  return merged;
}

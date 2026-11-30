import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseTaskfastVersion } from "./core/cli.js";
import { loadSkills } from "./core/skills.js";

export const TASKFAST_SKILL = "taskfast-agent";
export const EXPORT_LIMITS = { timeoutMs: 10_000, maxBytes: 64 * 1024 } as const;
export interface CaptureLimits { timeoutMs: number; maxBytes: number }
export type Capture = (cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, limits: CaptureLimits) => { status: number; stdout: string };
export interface ExportedSkill { version: string; files: Map<string, string>; hashes: Record<string, string> }

export class SkillExportError extends Error {
  constructor(readonly step: "version" | "command" | "skill", message: string) { super(message); this.name = "SkillExportError"; }
}

export const captureCli: Capture = (cmd, args, cwd, env, limits) => {
  const result = spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: limits.timeoutMs, maxBuffer: limits.maxBytes });
  return { status: result.status ?? -1, stdout: result.stdout ?? "" };
};

export function exportTaskfastSkill(o: { bin: string; cliEnv: string; path: string; parent: string; capture?: Capture }): ExportedSkill {
  const capture = o.capture ?? captureCli;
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

export function mergeProvenance(existing: string | undefined, exported: ExportedSkill): string {
  let current: unknown = {};
  if (existing !== undefined) {
    try { current = JSON.parse(existing); } catch { throw new Error("provenance.json is not valid JSON"); }
  }
  if (typeof current !== "object" || current === null || Array.isArray(current)) throw new Error("provenance.json must be a JSON object");
  return `${JSON.stringify({ ...current, [TASKFAST_SKILL]: { source: "taskfast-cli", version: exported.version, files: exported.hashes } }, null, 2)}\n`;
}

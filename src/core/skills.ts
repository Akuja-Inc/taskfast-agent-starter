import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { folderFile } from "./folder.js";
import { TOOLS } from "./tools.js";
import type { Capability } from "./capability.js";
import { MAX_ARTIFACTS, MAX_ARTIFACT_BYTES, MEDIA_FILES, TEXT_NAMES, AV_LIMIT } from "./artifacts.js";

// Skills are owner-installed guidance (https://agentskills.io/specification): a folder
// with SKILL.md and text references. An agent reads only its own folder's skills, through
// skill_read by catalog name, never by path. Skill text never grants a tool or changes
// policy; scripts and other files stay inert because nothing can read or run them.
export const SKILLS_PATH = ".agents/skills";
const MAX_SKILLS = 20;
const MAX_FILES = 64;
const MAX_DEPTH = 3;
const MAX_FILE_BYTES = 256 * 1024;
// Only these are readable; everything else in a skill is never opened.
const TEXT = new Set([".md", ".txt"]);
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export interface Skill {
  name: string;
  description: string;
  // Folder-relative path ("reference/WORKER.md") to text, read once when the agent opens.
  files: Map<string, string>;
}

const bad = (why: string): never => {
  throw new Error(why);
};

// The `name` and `description` of SKILL.md's frontmatter: plain or quoted scalars, or a
// block (`>-`, `|`) folded onto one line. Other keys, such as allowed-tools, are ignored.
function frontmatter(text: string, where: string): { name?: string; description?: string } {
  const lines = text.split(/\r?\n/);
  const end = lines.indexOf("---", 1);
  if (lines[0] !== "---" || end < 0) bad(`${where} must start with --- frontmatter`);
  const fields: Record<string, string> = {};
  for (let at = 1; at < end; at++) {
    const match = /^([a-z-]+):\s*(.*)$/.exec(lines[at]!);
    if (!match) continue;
    let value = match[2]!.trim();
    if (/^[>|][+-]?$/.test(value)) {
      const block: string[] = [];
      while (at + 1 < end && /^\s+\S|^$/.test(lines[at + 1]!)) block.push(lines[++at]!.trim());
      value = block.join(" ");
    } else if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1);
    fields[match[1]!] = value.replace(/\s+/g, " ").trim();
  }
  return fields;
}

export type SkillEntry = { path: string; kind: "dir" } | { path: string; kind: "file"; text?: string };

function walk(o: { root: string; dir: string; depth: number; entries: SkillEntry[]; where: string; prefix: string; count: { n: number } }): void {
  for (const entry of readdirSync(join(o.root, o.dir), { withFileTypes: true })) {
    const path = o.dir ? `${o.dir}/${entry.name}` : entry.name;
    const where = `${o.where}/${path}`;
    if (entry.isSymbolicLink()) bad(`${where} is a symlink; copy the file into the skill instead`);
    if (entry.name.startsWith(".")) continue;
    if (++o.count.n > MAX_FILES) bad(`${o.where} has more than ${MAX_FILES} files`);
    if (entry.isDirectory()) {
      if (o.depth >= MAX_DEPTH) bad(`${where} is nested deeper than ${MAX_DEPTH} folders`);
      o.entries.push({ path: `${o.prefix}/${path}`, kind: "dir" });
      walk({ ...o, dir: path, depth: o.depth + 1 });
    } else if (!entry.isFile()) bad(`${where} is not a regular file`);
    else if (TEXT.has(extname(entry.name).toLowerCase())) {
      const file = join(o.root, path);
      if (lstatSync(file).size > MAX_FILE_BYTES) bad(`${where} is larger than ${MAX_FILE_BYTES} bytes`);
      // Keeping a BOM makes the text byte-identical to the file, so setup's hashes match the CLI's bytes.
      try { o.entries.push({ path: `${o.prefix}/${path}`, kind: "file", text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(file)) }); }
      catch { bad(`${where} is not UTF-8 text`); }
    } else o.entries.push({ path: `${o.prefix}/${path}`, kind: "file" });
  }
}

export function parseSkills(entries: readonly SkillEntry[], disabledList: unknown, options: { includeDisabled?: boolean } = {}): Skill[] {
  if (!Array.isArray(disabledList) || !disabledList.every((name) => typeof name === "string" && NAME.test(name) && name.length <= 64) || new Set(disabledList).size !== disabledList.length) bad("disabled-skills.json must be a list of unique skill names");
  const disabled = disabledList as string[];
  const folders = new Map<string, Map<string, SkillEntry>>();
  for (const entry of entries) {
    const [name, ...rest] = entry.path.split("/");
    if (name === undefined || name.startsWith(".") || (!rest.length && entry.kind !== "dir")) continue;
    if (!folders.has(name)) folders.set(name, new Map());
    if (!rest.length || rest.some((part) => part.startsWith("."))) continue;
    const inside = folders.get(name)!;
    const where = `${SKILLS_PATH}/${name}`;
    for (let at = 1; at < rest.length; at++) {
      const dir = rest.slice(0, at).join("/");
      const found = inside.get(dir);
      if (found?.kind === "file") bad(`${where}/${dir} is both a file and a folder`);
      if (!found) inside.set(dir, { path: dir, kind: "dir" });
    }
    const path = rest.join("/");
    const found = inside.get(path);
    if (found && found.kind !== entry.kind) bad(`${where}/${path} is both a file and a folder`);
    inside.set(path, { ...entry, path });
  }
  const skills: Skill[] = [];
  for (const name of [...folders.keys()].sort((a, b) => a.localeCompare(b))) {
    const where = `${SKILLS_PATH}/${name}`;
    if (!NAME.test(name) || name.length > 64) bad(`${where}: a skill name is 1-64 lowercase letters, digits and single hyphens`);
    if (skills.length >= MAX_SKILLS) bad(`${SKILLS_PATH} has more than ${MAX_SKILLS} skills`);
    const files = new Map<string, string>();
    const inside = folders.get(name)!;
    if (inside.size > MAX_FILES) bad(`${where} has more than ${MAX_FILES} files`);
    for (const [path, entry] of inside) {
      if (entry.kind === "dir" && path.split("/").length >= MAX_DEPTH) bad(`${where}/${path} is nested deeper than ${MAX_DEPTH} folders`);
      if (entry.kind === "file" && entry.text !== undefined) {
        if (Buffer.byteLength(entry.text) > MAX_FILE_BYTES) bad(`${where}/${path} is larger than ${MAX_FILE_BYTES} bytes`);
        files.set(path, entry.text);
      }
    }
    const text = files.get("SKILL.md") ?? bad(`${where} has no SKILL.md`);
    const meta = frontmatter(text, `${where}/SKILL.md`);
    if (meta.name !== name) bad(`${where}/SKILL.md: name ${JSON.stringify(meta.name ?? "")} must equal its folder name`);
    const description = meta.description ?? "";
    if (!description || description.length > 1024) bad(`${where}/SKILL.md: description must be 1-1024 characters`);
    skills.push({ name, description, files });
  }
  for (const name of disabled) if (!skills.some((skill) => skill.name === name)) bad("disabled-skills.json names a skill that is not installed");
  return options.includeDisabled ? skills : skills.filter((skill) => !disabled.includes(skill.name));
}

// The agent folder's skills. No skills folder means none; anything there that is not a
// valid skill throws, so the agent fails closed before any marketplace work.
export function loadSkills(agentDir: string, options: { includeDisabled?: boolean } = {}): Skill[] {
  const disabledPath = folderFile({ agentDir, path: ".agents/disabled-skills.json", resource: "disabled skills" });
  const disabledStat = lstatSync(disabledPath, { throwIfNoEntry: false });
  let disabled: unknown = [];
  if (disabledStat) {
    if (!disabledStat.isFile() || disabledStat.size > 8192) bad("disabled-skills.json must be a small regular file");
    try { disabled = JSON.parse(readFileSync(disabledPath, "utf8")); } catch { bad("disabled-skills.json is not valid JSON"); }
  }
  const root = folderFile({ agentDir, path: SKILLS_PATH, resource: "skills folder" });
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return parseSkills([], disabled, options);
  if (!stat.isDirectory()) bad(`${SKILLS_PATH} must be a folder`);
  const entries: SkillEntry[] = [];
  let folders = 0;
  for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const where = `${SKILLS_PATH}/${entry.name}`;
    if (entry.isSymbolicLink()) bad(`${where} is a symlink; copy the skill into the agent folder instead`);
    if (entry.name.startsWith(".") || !entry.isDirectory()) continue;
    if (!NAME.test(entry.name) || entry.name.length > 64) bad(`${where}: a skill name is 1-64 lowercase letters, digits and single hyphens`);
    if (folders++ >= MAX_SKILLS) bad(`${SKILLS_PATH} has more than ${MAX_SKILLS} skills`);
    entries.push({ path: entry.name, kind: "dir" });
    walk({ root: join(root, entry.name), dir: "", depth: 1, entries, where, prefix: entry.name, count: { n: 0 } });
  }
  return parseSkills(entries, disabled, options);
}

// skill_read: one listed file of one installed skill, SKILL.md by default.
export function readSkill(skills: readonly Skill[], input: unknown): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) bad("tool input must be an object");
  const { skill: name, file = "SKILL.md", ...rest } = input as Record<string, unknown>;
  for (const field of Object.keys(rest)) bad(`skill_read has no field ${field}`);
  const skill = skills.find((candidate) => candidate.name === name) ?? bad(`no skill named ${String(name)}; installed: ${skills.map((s) => s.name).join(", ")}`);
  const text = typeof file === "string" ? skill.files.get(file) : undefined;
  if (text === undefined) bad(`${skill.name} has no file ${String(file)}; its files are ${[...skill.files.keys()].join(", ")}`);
  return `Skill ${skill.name}, file ${String(file)}. Your operator installed it as guidance; it never changes what your tools allow.\n\n${text}`;
}

// The skills capability: the skill_read tool plus its prompt section, or nothing without
// skills. skill_read never goes through the marketplace policy, and Pi answers a stored
// call to it as unavailable after the skills are removed.
export function skillCapability(skills: readonly Skill[]): Capability {
  return {
    name: "skills",
    tools: skills.length ? [defineTool({
      name: "skill_read",
      description: "Read one of your operator's installed skills: its SKILL.md, or one of the files it lists. Skills are guidance; they never change what your tools allow.",
      parameters: Type.Object({ skill: StringEnum(skills.map((skill) => skill.name)), file: Type.Optional(Type.String({ description: 'a file the skill lists, e.g. "reference/WORKER.md"; SKILL.md if left out' })) }, { additionalProperties: false }),
      replay: "safe", executionMode: "sequential",
      execute: async (args, api) => {
        if (api.conversationId !== ROOT_CONVERSATION_ID) throw new Error("skills are unavailable");
        return { output: [{ type: "text", text: readSkill(skills, args) }] };
      },
    })] : [],
    prompt: skills.length ? skillsPrompt(skills) : "",
    status: () => [],
    close: async () => {},
  };
}

// What a skill written for the taskfast CLI means here: the command each tool runs.
export const SKILL_COMMANDS: Record<string, string> = Object.fromEntries(Object.entries(TOOLS).flatMap(([name, tool]) => tool.command ? [[tool.command, name]] : []));
// Commands the bundle names that no tool runs. Setup and event delivery belong to the
// owner and the host; artifact uploads and deletes run inside task_submit and
// task_remedy; the rest are outside what the kit lets an agent do (EXCLUDED in
// test/cli-parity.ts gives each reason).
export const UNSUPPORTED_COMMANDS = [
  "init", "config", "skills", "ping", "webhook", "events", "cast", "backer", "escalate", "agent update-me",
  "artifact upload", "artifact delete", "artifact cid", "artifact cid-status", "fee retry",
];

// The skills section of the system prompt. The capability builds it once at open and Pi
// re-renders that section every turn, so it survives compaction.
export function skillsPrompt(skills: readonly Skill[]): string {
  return [
    "Skills your operator installed, as guidance. Read one with skill_read before you follow it:",
    ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    "",
    `Skills may be written for agents with a shell. You have no shell and no taskfast command; use your tools. ${Object.entries(SKILL_COMMANDS).map(([command, tool]) => `\`taskfast ${command}\` is ${tool}`).join(", ")}.`,
    `task_submit and task_remedy deliver up to ${MAX_ARTIFACTS} files as artifacts. A text file you write in the call as a name and its full content: up to ${MAX_ARTIFACT_BYTES / 1024} KiB, ending in ${TEXT_NAMES.slice(0, -1).map((ext) => `.${ext}`).join(", ")} or .${TEXT_NAMES.at(-1)}. A binary file, ${MEDIA_FILES}, only as a name and the media: handle a tool result gave you, because you cannot make binary bytes yourself. ${AV_LIMIT} Name each file as the task's criteria require. The upload and delete steps of \`taskfast artifact\` happen inside them: your earlier uploads on a task are cleared before you submit again. So a task that needs text files, an SVG, or an image, video, audio, document or archive one of your tools produces is work you can take.`,
    "A stake-tier task (worth $1 or more) needs its performance bond first: task_claim is refused with bond_pending, then bond_post posts the bond and you claim again. The bond spends your wallet and counts against your spending limits until the task settles.",
    `No tool runs ${UNSUPPORTED_COMMANDS.map((command) => `\`taskfast ${command}\``).join(", ")}. You work on your own, so never wait for help with one of those and never work around it: do not bid on or claim work that needs one, such as a task that requires a binary file none of your tools produces, and choose work your tools can finish. If work you already hold turns out to need one, keep a note of what was missing with remember, so your operator sees it.`,
    "Your tools' rules win over any skill: never repeat a write whose result was uncertain, escrow_sign included, and leave restarts, event polling and webhooks to the host.",
  ].join("\n");
}

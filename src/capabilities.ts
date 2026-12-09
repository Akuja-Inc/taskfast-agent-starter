import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { parseEnv } from "node:util";
import { taskfastBin } from "./core/cli.js";
import { folderFile, syncDirectory, writeFileAtomic } from "./core/folder.js";
import { exportTaskfastSkill, mergeProvenance, SkillExportError, TASKFAST_SKILL, type ExportedSkill } from "./skill-export.js";
import { loadSkills, MAX_FILE_BYTES, parseSkills, SKILLS_PATH, type SkillEntry } from "./core/skills.js";
import { loadMcpConfig, MAX_CONFIG_BYTES, MAX_SECRETS_BYTES, MCP_CONFIG, MCP_SECRETS, parseMcpConfig, redact, SECRET_NAME, SERVER_NAME } from "./core/mcp-config.js";
import { callMcpImage, discoverMcp } from "./core/mcp.js";
import type { CapabilityApply, CapabilityCommand, CapabilityManagerOptions, CapabilityPreset, CapabilityServer, CapabilityServerConfig, CapabilitySkill, CapabilityTest, CapabilityView } from "./capability-types.js";

function imagePreset(): CapabilityPreset[] {
  const root = [join(import.meta.dirname, ".."), join(import.meta.dirname, "../..")].find((dir) => existsSync(join(dir, "scripts/image-mcp.mjs")));
  if (!root) return [];
  return [{ name: "images", config: { command: join(root, "scripts/image-mcp.mjs"), args: [], cwd: ".", env: { CLOUDFLARE_ACCOUNT_ID: "CLOUDFLARE_ACCOUNT_ID", CLOUDFLARE_API_TOKEN: "CLOUDFLARE_API_TOKEN" } } }];
}

export class CapabilityError extends Error {
  constructor(message: string, readonly status = 400) { super(message); this.name = "CapabilityError"; }
}
interface FileImage { text: string; mode: number }
type Snapshot = Record<string, FileImage>;
interface Pending {
  version: 1; baseRevision: string; snapshot: Snapshot;
  requests: Record<string, { revision: string; result: CapabilityApply }>;
}
interface Journal { version: 1; before: Snapshot; after: Snapshot; requestId: string; phase: "publishing" | "committed" }
interface TestRecord { fingerprint: string; view: CapabilityTest }
interface SkillPreview { revision: string; snapshot: Snapshot; skill: CapabilitySkill }
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_TOTAL = 4 * 1024 * 1024;
const MAX_FILE = MAX_FILE_BYTES;
const PRIVATE = ".capabilities";
const PENDING = `${PRIVATE}/pending.json`;
const JOURNAL = `${PRIVATE}/journal.json`;
const managed = (path: string) => [MCP_CONFIG, MCP_SECRETS, ".agents/provenance.json", ".agents/disabled-skills.json"].includes(path) || /^\.agents\/skills\/[a-z0-9][a-z0-9-]*\/(?:[^/]+\/)*[^/]+$/.test(path);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const revision = (snapshot: Snapshot) => hash(Object.keys(snapshot).sort().map((path) => [path, snapshot[path]!.text, snapshot[path]!.mode]));
const clone = <T>(value: T): T => structuredClone(value);
function redactView(value: unknown, values: string[]): unknown {
  if (typeof value === "string") return redact(value, values);
  if (Array.isArray(value)) return value.map((item) => redactView(item, values));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactView(item, values)]));
  return value;
}
function fail(message: string): never { throw new CapabilityError(message); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("Expected an object");
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) fail("Unexpected request field");
}
function text(value: unknown, max = 128): string {
  if (typeof value !== "string" || !value || value.length > max || value.includes("\0")) return fail("Invalid text value");
  return value;
}
function boolean(value: unknown): boolean { if (typeof value !== "boolean") return fail("Expected boolean"); return value; }
function named(value: unknown): string { const name = text(value, 32); if (!SERVER_NAME.test(name)) fail("Invalid server name"); return name; }
function skillName(value: unknown): string { const name = text(value, 64); if (!SKILL_NAME.test(name)) fail("Invalid skill name"); return name; }
function pathIn(agentDir: string, path: string): string { return folderFile({ agentDir, path, resource: "Capability file" }); }
function safeDirectory(agentDir: string, path: string): string {
  const dir = pathIn(agentDir, path);
  const parent = dirname(dir);
  if (!existsSync(dir)) {
    if (!existsSync(parent)) safeDirectory(agentDir, dirname(path));
    mkdirSync(dir, { mode: 0o700 }); syncDirectory(parent);
  }
  if (!lstatSync(dir).isDirectory()) fail("Capability directory is not a directory");
  return dir;
}
function atomic(agentDir: string, path: string, file: FileImage): void {
  const destination = pathIn(agentDir, path);
  safeDirectory(agentDir, dirname(path));
  writeFileAtomic(destination, file.text, file.mode);
}
function privateJson(agentDir: string, path: string, value: unknown): void { atomic(agentDir, path, { text: JSON.stringify(value), mode: 0o600 }); }
function readImage(agentDir: string, path: string, privateFile = false): FileImage | undefined {
  const file = pathIn(agentDir, path);
  if (!lstatSync(file, { throwIfNoEntry: false })) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > (privateFile ? MAX_TOTAL * 3 : MAX_FILE)) fail("Capability input must be a bounded regular file");
    if (privateFile && (stat.mode & 0o077)) fail("Private capability input must have mode 600");
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(fd)); }
    catch { return fail("Capability input is not UTF-8"); }
    return { text: content, mode: stat.mode & 0o777 };
  } finally { closeSync(fd); }
}
function validateSnapshot(value: unknown): Snapshot {
  const raw = object(value); let total = 0; let count = 0;
  const result: Snapshot = {};
  for (const [path, item] of Object.entries(raw)) {
    if (!managed(path) || path.split("/").some((part) => part === ".." || part === ".") || path.includes("\\")) fail("Invalid capability snapshot path");
    const file = object(item);
    if (typeof file.text !== "string" || Buffer.byteLength(file.text) > MAX_FILE || typeof file.mode !== "number" || !Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777) fail("Invalid capability snapshot file");
    if (path === MCP_SECRETS && (file.mode & 0o077)) fail("Invalid private file permissions");
    total += Buffer.byteLength(file.text); if (total > MAX_TOTAL || ++count > 1400) fail("Capability snapshot exceeds limits");
    result[path] = { text: file.text, mode: file.mode };
  }
  return result;
}
function actual(agentDir: string): Snapshot {
  const result: Snapshot = {};
  for (const path of [MCP_CONFIG, MCP_SECRETS, ".agents/provenance.json", ".agents/disabled-skills.json"]) {
    const file = readImage(agentDir, path, path === MCP_SECRETS); if (file) result[path] = file;
  }
  const walk = (path: string, depth: number) => {
    const dir = pathIn(agentDir, path); const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || depth > 5) fail("Invalid skill directory");
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = `${path}/${item.name}`;
      if (item.isDirectory()) walk(child, depth + 1);
      else { const image = readImage(agentDir, child); if (image) result[child] = image; }
    }
  };
  walk(".agents/skills", 0);
  return validateSnapshot(result);
}
function pruneSkills(agentDir: string): void {
  const walk = (path: string) => {
    const dir = pathIn(agentDir, path); if (!existsSync(dir)) return;
    for (const item of readdirSync(dir, { withFileTypes: true })) if (item.isDirectory()) walk(`${path}/${item.name}`);
    if (!readdirSync(dir).length) { rmdirSync(dir); syncDirectory(dirname(dir)); }
  };
  walk(".agents/skills");
}
function publishSnapshot(agentDir: string, snapshot: Snapshot): void {
  const current = actual(agentDir);
  for (const [path, file] of Object.entries(snapshot)) atomic(agentDir, path, file);
  for (const path of Object.keys(current)) if (!snapshot[path]) { const file = pathIn(agentDir, path); rmSync(file); syncDirectory(dirname(file)); }
  pruneSkills(agentDir);
}
function removePrivate(agentDir: string, path: string): void {
  const file = pathIn(agentDir, path); if (existsSync(file)) { rmSync(file); syncDirectory(dirname(file)); }
}
function cleanupScratch(agentDir: string): void {
  const root = pathIn(agentDir, PRIVATE); const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) fail("Private capability staging must be a directory");
  const entries = readdirSync(root, { withFileTypes: true });
  if (entries.length > 256) fail("Too many private capability files; owner cleanup is required");
  let count = 0; let bytes = 0; let trees = 0;
  const inspect = (path: string, depth: number): void => {
    if (++count > 4096 || depth > 8) fail("Private scratch trees exceed cleanup limits; owner cleanup is required");
    const file = pathIn(agentDir, path); const item = lstatSync(file);
    if (item.isDirectory()) {
      const children = readdirSync(file); if (count + children.length > 4096) fail("Private scratch trees exceed cleanup limits; owner cleanup is required");
      for (const child of children) inspect(`${path}/${child}`, depth + 1);
    } else if (!item.isFile()) fail("Private scratch contains a nonregular file; owner cleanup is required");
    else { bytes += item.size; if (bytes > 64 * 1024 * 1024) fail("Private scratch exceeds 64 MiB; owner cleanup is required"); }
  };
  for (const entry of entries) {
    if (!/^(inspect|export)-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
    if (++trees > 64) fail("Too many private scratch trees; owner cleanup is required");
    const path = `${PRIVATE}/${entry.name}`; inspect(path, 0);
    const file = pathIn(agentDir, path);
    if (Date.now() - lstatSync(file).mtimeMs > 24 * 60 * 60 * 1000) { rmSync(file, { recursive: true }); syncDirectory(root); }
  }
}
// Must run before core loaders on startup. An interrupted publication rolls back, but
// never overwrites an unrelated manual edit. Such conflicts stop that folder closed.
export function recoverCapabilities(agentDir: string): void {
  cleanupScratch(agentDir);
  const saved = readImage(agentDir, JOURNAL, true); if (!saved) return;
  let raw: Record<string, unknown>;
  try { raw = object(JSON.parse(saved.text)); } catch { return fail("Invalid capability recovery journal"); }
  if (raw.version !== 1) fail("Unsupported capability recovery journal");
  if (raw.phase !== "publishing" && raw.phase !== "committed" || typeof raw.requestId !== "string") fail("Invalid capability recovery journal state");
  const before = validateSnapshot(raw.before); const after = validateSnapshot(raw.after); const current = actual(agentDir);
  if (raw.phase === "committed") {
    if (revision(current) !== revision(after)) fail("Committed capabilities conflict with a manual edit; preserve the journal");
    removePrivate(agentDir, JOURNAL); return;
  }
  for (const path of new Set([...Object.keys(before), ...Object.keys(after), ...Object.keys(current)])) {
    const present = current[path];
    if (JSON.stringify(present) !== JSON.stringify(before[path]) && JSON.stringify(present) !== JSON.stringify(after[path])) fail("Capability recovery conflicts with a manual edit; preserve the journal");
  }
  publishSnapshot(agentDir, before);
  const savedPending = readImage(agentDir, PENDING, true);
  if (savedPending) {
    const pending = object(JSON.parse(savedPending.text));
    if (pending.version !== 1 || revision(validateSnapshot(pending.snapshot)) !== revision(after)) fail("Recovery draft does not match publication; preserve the journal");
    pending.baseRevision = revision(before);
    const requests = object(pending.requests);
    const row = object(requests[raw.requestId]);
    row.result = { state: "failed", requestId: raw.requestId, error: "Apply interrupted; previous configuration restored and changes remain pending" };
    privateJson(agentDir, PENDING, pending);
  }
  removePrivate(agentDir, JOURNAL);
}
function json(snapshot: Snapshot, path: string): unknown { return snapshot[path] ? JSON.parse(snapshot[path]!.text) as unknown : {}; }
function vault(snapshot: Snapshot): Record<string, string> {
  const parsed = parseEnv(snapshot[MCP_SECRETS]?.text ?? "");
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1] !== ""));
}
function setVault(snapshot: Snapshot, values: Record<string, string>): void {
  // Use a delimiter absent from the value. Verify Node's exact round trip rather
  // than invent dotenv escaping rules that might change private credential bytes.
  const encoded = Object.entries(values).sort(([a], [b]) => a.localeCompare(b)).map(([name, value]) => {
    if (!SECRET_NAME.test(name)) fail("Invalid credential binding name");
    const quote = ["'", '"', "`"].find((candidate) => !value.includes(candidate));
    if (!quote) fail("Credential contains unsupported quoting characters");
    const line = `${name}=${quote}${value}${quote}`;
    if (parseEnv(line)[name] !== value) fail("Credential cannot be represented without changing its bytes");
    return line;
  }).join("\n") + "\n";
  if (Buffer.byteLength(encoded) > MAX_SECRETS_BYTES) fail("MCP credentials exceed the 64 KiB private file limit");
  snapshot[MCP_SECRETS] = { text: encoded, mode: snapshot[MCP_SECRETS]?.mode ?? 0o600 };
}
function secretInput(input: unknown): Record<string, string> {
  if (input === undefined) return {};
  const result: Record<string, string> = {};
  const entries = Object.entries(object(input)); if (entries.length > 64) fail("Too many credentials");
  for (const [name, value] of entries) {
    if (!SECRET_NAME.test(name) || typeof value !== "string" || !value || value.length > 8192 || value.includes("\0")) fail("Invalid credential name or value");
    result[name] = value;
  }
  return result;
}
function servers(snapshot: Snapshot): Record<string, unknown> {
  const config = object(json(snapshot, MCP_CONFIG)); return snapshot[MCP_CONFIG] ? object(config.servers) : {};
}
function setServers(snapshot: Snapshot, entries: Record<string, unknown>): void {
  const text = JSON.stringify({ servers: entries }, null, 2) + "\n";
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) fail("MCP configuration exceeds the 128 KiB file limit");
  snapshot[MCP_CONFIG] = { text, mode: snapshot[MCP_CONFIG]?.mode ?? 0o600 };
}
function disabled(snapshot: Snapshot): string[] {
  const value = snapshot[".agents/disabled-skills.json"] ? json(snapshot, ".agents/disabled-skills.json") : [];
  if (!Array.isArray(value) || !value.every((name) => typeof name === "string")) fail("Invalid disabled skill list");
  return value as string[];
}
function setDisabled(snapshot: Snapshot, names: string[]): void {
  snapshot[".agents/disabled-skills.json"] = { text: JSON.stringify([...new Set(names)].sort()) + "\n", mode: snapshot[".agents/disabled-skills.json"]?.mode ?? 0o600 };
}
function serverConfig(value: unknown): CapabilityServerConfig {
  const config = object(value); const local = "command" in config;
  fields(config, local ? ["command", "args", "cwd", "env"] : ["url", "headers"]);
  if (local) {
    const command = text(config.command, 4096);
    const args = config.args ?? [];
    if (!Array.isArray(args) || args.length > 64 || !args.every((arg) => typeof arg === "string" && arg.length <= 4096 && !arg.includes("\0"))) return fail("Invalid argument vector");
    const bindings = binding(config.env);
    return { command, args, cwd: config.cwd === undefined ? "." : text(config.cwd, 4096), env: bindings };
  }
  return { url: text(config.url, 4096), headers: binding(config.headers) };
}
function binding(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  const result: Record<string, string> = {};
  for (const [target, name] of Object.entries(object(value))) result[target] = text(name);
  return result;
}
function configSecrets(config: CapabilityServerConfig): string[] { return Object.values("command" in config ? config.env ?? {} : config.headers ?? {}); }

// Every request body is parsed once here, with its allowed fields and value types.
function parseCommand(action: string, input: unknown): CapabilityCommand {
  const body = object(input); const { revision } = body;
  const only = (...allowed: string[]) => fields(body, ["revision", ...allowed]);
  const optionalText = (value: unknown) => value === undefined ? undefined : text(value);
  switch (action) {
    case "apply": {
      only("requestId"); const requestId = text(body.requestId, 128);
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(requestId) || ["constructor", "prototype"].includes(requestId)) fail("Invalid apply request ID");
      return { action, revision, requestId };
    }
    case "cancel": only("requestId"); return { action, revision, requestId: typeof body.requestId === "string" ? body.requestId : "" };
    case "discard": case "preview-taskfast": only(); return { action, revision };
    case "discard-item": only("kind", "name"); return { action, revision, kind: body.kind, name: body.name };
    case "stage-skill": only("files", "replace", "enabled"); return { action, revision, files: body.files, replace: boolean(body.replace), enabled: boolean(body.enabled) };
    case "taskfast-skill": only("replace", "enabled", "previewId"); return { action, revision, replace: boolean(body.replace), enabled: boolean(body.enabled), previewId: optionalText(body.previewId) };
    case "skill": only("name", "operation"); return { action, revision, name: skillName(body.name), operation: body.operation };
    case "remove-server": only("name"); return { action, revision, name: named(body.name) };
    case "remove-credential": only("name"); return { action, revision, name: text(body.name) };
    case "test": only("name", "config", "secrets", "consent"); return { action, revision, name: named(body.name), config: serverConfig(body.config), secrets: body.secrets, consent: body.consent };
    case "generate-test": only("name", "config", "secrets", "consent", "testId", "approved"); return { action, revision, name: named(body.name), config: serverConfig(body.config), secrets: body.secrets, consent: body.consent, testId: text(body.testId), approved: body.approved };
    case "server": only("name", "config", "secrets", "enabled", "testId", "approved");
      return { action, revision, name: named(body.name), config: serverConfig(body.config), secrets: body.secrets, enabled: boolean(body.enabled), testId: optionalText(body.testId), approved: body.approved };
    default: return fail("Unknown capability action");
  }
}

export class CapabilityManager {
  private readonly dir: string;
  private pending: Pending | undefined;
  private state: CapabilityApply = { state: "idle" };
  private activeSnapshot: Snapshot | undefined;
  private tests = new Map<string, TestRecord>();
  private latestTest: CapabilityTest | undefined;
  private previews = new Map<string, SkillPreview>();
  private latestPreview: string | undefined;
  private skillViews = new Map<string, CapabilitySkill[]>();
  private initializeError: unknown;
  private recoveryBlocked = false;
  private closed = false;
  private closing = false;
  private testing: AbortController | undefined;
  private serial: Promise<unknown> = Promise.resolve();
  private applying: Promise<void> | undefined;
  private abort: AbortController | undefined;
  constructor(private readonly options: CapabilityManagerOptions) {
    this.dir = resolve(options.agentDir);
    try {
      recoverCapabilities(this.dir);
      safeDirectory(this.dir, PRIVATE);
      const file = readImage(this.dir, PENDING, true);
      if (file) {
        const saved = object(JSON.parse(file.text));
        if (saved.version !== 1 || typeof saved.baseRevision !== "string") fail("Invalid pending capabilities");
        const requests: Pending["requests"] = {};
        for (const [id, record] of Object.entries(object(saved.requests))) {
          if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id) || ["constructor", "prototype"].includes(id)) fail("Invalid persisted request ID");
          const row = object(record); const result = object(row.result);
          if (typeof row.revision !== "string" || !["succeeded", "failed", "cancelled", "waiting", "applying"].includes(String(result.state))) fail("Invalid apply request record");
          requests[id] = { revision: row.revision, result: clone(result) as CapabilityApply };
          if (result.state === "waiting" || result.state === "applying") requests[id]!.result = { state: "failed", requestId: id, error: "Apply interrupted; changes remain pending" };
        }
        this.pending = { version: 1, baseRevision: saved.baseRevision, snapshot: validateSnapshot(saved.snapshot), requests };
        this.state = Object.values(requests).at(-1)?.result ?? { state: "idle" };
      }
      const current = actual(this.dir);
      loadSkills(this.dir); loadMcpConfig(this.dir);
      if (options.active !== false) this.activeSnapshot = current;
    } catch (error) { this.initializeError = error; }
  }
  private check(): void {
    if (this.initializeError) throw new CapabilityError("Capabilities cannot be loaded safely; inspect the folder and private recovery files", 409);
    if (this.closed) throw new CapabilityError("Capabilities manager is closed", 409);
  }
  async markActive(): Promise<void> {
    try { this.activeSnapshot = actual(this.dir); }
    catch { this.activeSnapshot = undefined; }
  }
  markStopped(): void { this.activeSnapshot = undefined; }
  private persist(): void { if (this.pending) privateJson(this.dir, PENDING, this.pending); }
  private hasDraft(): boolean { return !!this.pending && revision(this.pending.snapshot) !== this.pending.baseRevision; }
  private draft(current: Snapshot): Pending {
    return clone(this.hasDraft() ? this.pending! : { version: 1, baseRevision: revision(current), snapshot: current, requests: this.pending?.requests ?? {} });
  }
  private async skillView(snapshot: Snapshot, cache = true): Promise<CapabilitySkill[]> {
    const agentFiles = Object.fromEntries(Object.entries(snapshot).filter(([path]) => path.startsWith(".agents/")));
    const key = revision(agentFiles);
    const cached = this.skillViews.get(key);
    if (cached) return cached;
    const disabledFile = snapshot[".agents/disabled-skills.json"];
    if (disabledFile && Buffer.byteLength(disabledFile.text) > 8192) fail("disabled-skills.json must be a small regular file");
    const prefix = `${SKILLS_PATH}/`;
    const entries: SkillEntry[] = Object.entries(snapshot).filter(([path]) => path.startsWith(prefix)).map(([path, image]) => ({ path: path.slice(prefix.length), kind: "file", ...([".md", ".txt"].includes(extname(path).toLowerCase()) ? { text: image.text } : {}) }));
    const all = parseSkills(entries, disabledFile ? json(snapshot, ".agents/disabled-skills.json") : [], { includeDisabled: true });
    const off = disabled(snapshot); const provenance = object(json(snapshot, ".agents/provenance.json"));
    const rows = all.map((skill) => {
      const row: CapabilitySkill = { name: skill.name, description: skill.description, enabled: !off.includes(skill.name), files: [...skill.files].map(([path, text]) => ({ path, text })).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) };
      const source = Object.hasOwn(provenance, skill.name) ? provenance[skill.name] : undefined;
      if (source !== undefined) {
        const info = object(source); const hashes = object(info.files);
        if (typeof info.source !== "string" || typeof info.version !== "string" || !Object.values(hashes).every((value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) fail("Invalid skill provenance");
        row.provenance = { source: info.source, version: info.version, files: hashes as Record<string, string> };
        row.modifiedFiles = [...new Set([...Object.keys(hashes), ...skill.files.keys()])].filter((path) => {
          const content = skill.files.get(path);
          return content === undefined || hashes[path] !== createHash("sha256").update(content).digest("hex");
        }).sort();
      }
      return row;
    });
    if (cache) {
      if (this.skillViews.size >= 8) this.skillViews.delete(this.skillViews.keys().next().value!);
      this.skillViews.set(key, rows);
    }
    return rows;
  }
  private serverView(snapshot: Snapshot): CapabilityServer[] {
    const values = vault(snapshot);
    parseMcpConfig(this.dir, snapshot[MCP_CONFIG] ? json(snapshot, MCP_CONFIG) : { servers: {} }, new Map(Object.entries(values)));
    return Object.entries(servers(snapshot)).map(([name, input]) => {
      const row = object(input); const { tools, enabled, ...rest } = row; const config = serverConfig(rest);
      const publicConfig = JSON.stringify([name, config, Object.keys(values), "url" in config ? decodeURIComponent(config.url) : ""]);
      if (Object.values(values).some((secret) => secret && publicConfig.includes(JSON.stringify(secret).slice(1, -1)))) fail("A public server field contains a configured credential");
      return { name, config, enabled: enabled !== false, approved: Object.entries(object(tools ?? {})).map(([name, hash]) => ({ name, hash: text(hash) })), credentials: [...new Set(configSecrets(config))].sort() };
    });
  }
  async view(): Promise<CapabilityView> {
    this.check(); const current = actual(this.dir); const selected = this.hasDraft() ? this.pending!.snapshot : current;
    const skills = await this.skillView(selected); const active = this.activeSnapshot;
    const currentValues = vault(current); const selectedValues = vault(selected);
    const publicRevision = hash({ actual: revision(current), draft: revision(selected) });
    const preview = this.latestPreview ? this.previews.get(this.latestPreview) : undefined;
    const credentialChanges: CapabilityView["credentialChanges"] = [];
    for (const name of new Set([...Object.keys(currentValues), ...Object.keys(selectedValues)])) {
      if (currentValues[name] === selectedValues[name]) continue;
      credentialChanges.push({ name, change: currentValues[name] === undefined ? "added" : selectedValues[name] === undefined ? "removed" : "replaced" });
    }
    credentialChanges.sort((a, b) => a.name.localeCompare(b.name));
    const view: CapabilityView = {
      agentDir: this.dir, revision: publicRevision, activeRevision: active ? revision(active) : null,
      skills, servers: this.serverView(selected), credentials: Object.keys(vault(selected)).sort(), presets: imagePreset(),
      connections: this.options.connections?.() ?? [],
      activeSkills: active ? await this.skillView(active) : [], activeServers: active ? this.serverView(active) : [], credentialChanges,
      savedSkills: await this.skillView(current), savedServers: this.serverView(current),
      ...(preview?.revision === publicRevision ? { skillPreview: { previewId: this.latestPreview!, skill: clone(preview.skill) } } : {}),
      pending: this.hasDraft(), apply: clone(this.state),
      ...(this.latestTest ? { test: clone(this.latestTest) } : {}),
    };
    // Skill text and provenance are also untrusted. Neither can echo configured secrets.
    const values = [...Object.values(vault(selected)), ...Object.values(vault(current)), ...Object.values(active ? vault(active) : {})];
    return { ...view, skills: redactView(view.skills, values) as CapabilitySkill[], activeSkills: redactView(view.activeSkills, values) as CapabilitySkill[], savedSkills: redactView(view.savedSkills, values) as CapabilitySkill[], ...(view.skillPreview ? { skillPreview: { previewId: view.skillPreview.previewId, skill: redactView(view.skillPreview.skill, values) as CapabilitySkill } } : {}) };
  }
  command(action: string, body: unknown): Promise<CapabilityView> {
    if (this.closing) return Promise.reject(new CapabilityError("Capabilities manager is closing", 409));
    const result = this.serial.then(() => this.execute(action, body)).catch((error: unknown) => {
      if (error instanceof CapabilityError) throw error;
      throw new CapabilityError("Capability request failed validation or private storage access");
    });
    this.serial = result.catch(() => {}); return result;
  }
  private async execute(action: string, input: unknown): Promise<CapabilityView> {
    this.check();
    if (this.recoveryBlocked) throw new CapabilityError("Capability recovery requires owner review; preserve the journal", 409);
    const command = parseCommand(action, input); const current = actual(this.dir); const actualRev = revision(current);
    const rev = hash({ actual: actualRev, draft: revision(this.hasDraft() ? this.pending!.snapshot : current) });
    if (command.action === "apply" && this.pending && Object.hasOwn(this.pending.requests, command.requestId)) {
      if (this.pending.requests[command.requestId]!.revision !== command.revision) throw new CapabilityError("Request ID belongs to a different revision", 409);
      return this.view();
    }
    if (command.revision !== rev) throw new CapabilityError("Configuration changed; review the current revision", 409);
    if (command.action !== "cancel" && (this.state.state === "waiting" || this.state.state === "applying")) throw new CapabilityError("Apply is already in progress", 409);
    if (command.action === "cancel") {
      const { requestId } = command;
      if (this.state.state !== "waiting" || this.state.requestId !== requestId) throw new CapabilityError("Only this waiting apply can be cancelled", 409);
      this.abort?.abort(); this.state = { state: "cancelled", requestId };
      this.pending!.requests[requestId]!.result = this.state; this.persist(); return this.view();
    }
    if (command.action === "discard") {
      this.pending = undefined; this.state = { state: "idle" }; this.tests.clear(); this.latestTest = undefined; this.previews.clear(); this.latestPreview = undefined;
      removePrivate(this.dir, PENDING); return this.view();
    }
    const draft = this.draft(current);
    if (draft.baseRevision !== actualRev) throw new CapabilityError("Pending changes conflict with a manual edit; discard and review", 409);
    if (command.action === "apply") {
      const { requestId } = command;
      if (Object.keys(draft.requests).length >= 256) fail("Too many apply requests; discard completed changes first");
      this.state = { state: "waiting", requestId }; draft.requests[requestId] = { revision: rev, result: this.state };
      this.pending = draft; this.persist(); this.abort = new AbortController();
      const signal = this.abort.signal;
      // Start on the next event-loop turn so the request always returns waiting first.
      this.applying = new Promise<void>((resolve) => setImmediate(resolve)).then(() => this.activate(requestId, current, draft.snapshot, signal));
      return this.view();
    }
    if (command.action === "preview-taskfast") {
      const snapshot: Snapshot = {}; await this.taskfastSkill(snapshot, false, true);
      const skill = (await this.skillView(snapshot))[0]!; const previewId = randomUUID();
      if (this.previews.size >= 4) this.previews.delete(this.previews.keys().next().value!);
      this.previews.set(previewId, { revision: rev, snapshot, skill }); this.latestPreview = previewId;
      return this.view();
    }
    if (command.action === "discard-item") {
      this.discardItem(draft.snapshot, current, command.kind, command.name);
    } else if (command.action === "stage-skill") {
      await this.stageSkill(draft.snapshot, command.files, command.replace, command.enabled);
    } else if (command.action === "taskfast-skill") {
      if (command.previewId === undefined) await this.taskfastSkill(draft.snapshot, command.replace, command.enabled);
      else {
        const preview = this.previews.get(command.previewId);
        if (!preview || preview.revision !== rev) throw new CapabilityError("Skill preview is stale; inspect a fresh export", 409);
        await this.stageSkill(draft.snapshot, preview.skill.files.map((file) => ({ path: `${preview.skill.name}/${file.path}`, text: file.text })), command.replace, command.enabled);
        const provenance = object(json(draft.snapshot, ".agents/provenance.json"));
        provenance[preview.skill.name] = clone(object(json(preview.snapshot, ".agents/provenance.json"))[preview.skill.name]);
        draft.snapshot[".agents/provenance.json"] = { text: JSON.stringify(provenance, null, 2) + "\n", mode: draft.snapshot[".agents/provenance.json"]?.mode ?? 0o600 };
      }
    } else if (command.action === "skill") {
      const { name } = command; const installed = await this.skillView(draft.snapshot);
      if (!installed.some((skill) => skill.name === name)) fail("Skill is not installed");
      const off = disabled(draft.snapshot).filter((item) => item !== name);
      if (command.operation === "disable") off.push(name);
      else if (command.operation === "remove") {
        for (const path of Object.keys(draft.snapshot)) if (path.startsWith(`.agents/skills/${name}/`)) delete draft.snapshot[path];
        this.removeProvenance(draft.snapshot, name);
      } else if (command.operation !== "enable") fail("Invalid skill operation");
      setDisabled(draft.snapshot, off);
    } else if (command.action === "remove-server") {
      const entries = servers(draft.snapshot); const { name } = command;
      if (!Object.hasOwn(entries, name)) fail("Server is not configured"); delete entries[name]; setServers(draft.snapshot, entries);
    } else if (command.action === "remove-credential") {
      const { name } = command;
      if (this.serverView(draft.snapshot).some((server) => server.credentials.includes(name))) fail("Credential is still used by a server");
      const values = vault(draft.snapshot); if (!(name in values)) fail("Credential is not configured"); delete values[name]; setVault(draft.snapshot, values);
    } else if (command.action === "test" || command.action === "server" || command.action === "generate-test") {
      const { name, config } = command;
      const values = { ...vault(draft.snapshot), ...secretInput(command.secrets) };
      const publicFields = JSON.stringify([name, config, Object.keys(values), "url" in config ? decodeURIComponent(config.url) : ""]);
      if (Object.values(values).some((secret) => secret && publicFields.includes(JSON.stringify(secret).slice(1, -1)))) fail("Credentials cannot appear in public server fields");
      const enabled = command.action === "server" ? command.enabled : true;
      const parsed = parseMcpConfig(this.dir, { servers: { [name]: { ...config, tools: {}, enabled } } }, new Map(Object.entries(values)))[0];
      const fingerprint = hash({ name, config, values, revision: rev, draft: revision(draft.snapshot) });
      if (command.action === "test") {
        if (command.consent !== true) fail("Explicit owner consent is required before connection testing");
        let tools;
        this.testing = new AbortController();
        try { tools = await discoverMcp(parsed!, { signal: this.testing.signal }); }
        catch { throw new CapabilityError("Connection test failed; verify server configuration and credentials"); }
        finally { this.testing = undefined; }
        const view: CapabilityTest = { name, testId: randomUUID(), tools };
        if (this.tests.size >= 8) this.tests.delete(this.tests.keys().next().value!);
        this.tests.set(view.testId, { fingerprint, view }); this.latestTest = view;
        return this.view();
      }
      if (command.action === "generate-test") {
        if (command.consent !== true) fail("Explicit owner consent is required before generating a test image");
        const record = this.tests.get(command.testId);
        if (!record || record.fingerprint !== fingerprint) throw new CapabilityError("Test is stale; test this configuration again", 409);
        const approval = object(command.approved); fields(approval, ["name", "hash", "read"]);
        const tool = record.view.tools.find((candidate) => candidate.name === "generate_image" && !candidate.blocked);
        if (!tool || approval.read !== true || approval.name !== tool.name || approval.hash !== tool.hash) fail("Approve the reviewed generate_image tool before generating a test image");
        this.testing = new AbortController();
        try { record.view.preview = await callMcpImage(parsed!, tool, { prompt: "a small red circle on a white background", steps: 1 }, { signal: this.testing.signal }); }
        catch { throw new CapabilityError("Test image failed; verify credentials and Cloudflare usage limits"); }
        finally { this.testing = undefined; }
        this.latestTest = record.view;
        return this.view();
      }
      const tested = command.testId === undefined ? undefined : this.tests.get(command.testId);
      if ((enabled || command.testId !== undefined) && (!tested || tested.fingerprint !== fingerprint)) throw new CapabilityError("Test is stale; test this configuration again", 409);
      if (!Array.isArray(command.approved) || command.approved.length > 100) fail("Expected an explicit read approval list");
      if (enabled && command.approved.length === 0) fail("An enabled server needs at least one explicitly reviewed read tool");
      const approved: Record<string, string> = {};
      for (const value of command.approved) {
        const item = object(value); fields(item, ["name", "hash", "read"]);
        if (item.read !== true) fail("Each selected tool requires explicit owner read approval");
        const tool = tested?.view.tools.find((tool) => tool.name === item.name && tool.hash === item.hash);
        if (!tool || tool.blocked || tool.name in approved) fail("Tool is blocked, duplicated or was not reviewed");
        approved[tool.name] = tool.hash;
      }
      const entries = servers(draft.snapshot); entries[name] = { ...config, tools: approved, enabled };
      setServers(draft.snapshot, entries); setVault(draft.snapshot, values);
    }
    validateSnapshot(draft.snapshot); await this.skillView(draft.snapshot); this.serverView(draft.snapshot);
    this.pending = draft; this.persist(); return this.view();
  }
  private discardItem(snapshot: Snapshot, current: Snapshot, kind: unknown, inputName: unknown): void {
    const restoreFile = (path: string) => { if (current[path]) snapshot[path] = clone(current[path]); else delete snapshot[path]; };
    if (kind === "skill") {
      const name = skillName(inputName); const prefix = `.agents/skills/${name}/`;
      for (const path of Object.keys(snapshot)) if (path.startsWith(prefix)) delete snapshot[path];
      for (const [path, image] of Object.entries(current)) if (path.startsWith(prefix)) snapshot[path] = clone(image);
      const off = disabled(snapshot).filter((item) => item !== name);
      if (disabled(current).includes(name)) off.push(name);
      if (JSON.stringify(off.sort()) === JSON.stringify(disabled(current).sort())) restoreFile(".agents/disabled-skills.json");
      else setDisabled(snapshot, off);
      const provenance = object(json(snapshot, ".agents/provenance.json"));
      const original = object(json(current, ".agents/provenance.json"));
      if (Object.hasOwn(original, name)) provenance[name] = clone(original[name]); else delete provenance[name];
      if (Object.keys(provenance).length === Object.keys(original).length && Object.entries(provenance).every(([key, value]) => JSON.stringify(value) === JSON.stringify(original[key]))) restoreFile(".agents/provenance.json");
      else snapshot[".agents/provenance.json"] = { text: JSON.stringify(provenance, null, 2) + "\n", mode: snapshot[".agents/provenance.json"]?.mode ?? 0o600 };
    } else if (kind === "server") {
      const name = named(inputName); const entries = servers(snapshot); const original = servers(current);
      if (Object.hasOwn(original, name)) entries[name] = clone(original[name]); else delete entries[name];
      if (Object.keys(entries).length === Object.keys(original).length && Object.entries(entries).every(([key, value]) => JSON.stringify(value) === JSON.stringify(original[key]))) restoreFile(MCP_CONFIG);
      else setServers(snapshot, entries);
    } else if (kind === "credential") {
      const name = text(inputName); if (!SECRET_NAME.test(name)) fail("Invalid credential name");
      const values = vault(snapshot); const original = vault(current);
      if (original[name] === undefined && this.serverView(snapshot).some((server) => server.credentials.includes(name))) fail("Credential is used by a staged server; discard that server first");
      if (original[name] === undefined) delete values[name]; else values[name] = original[name];
      if (Object.keys(values).length === Object.keys(original).length && Object.entries(values).every(([key, value]) => original[key] === value)) restoreFile(MCP_SECRETS);
      else setVault(snapshot, values);
    } else fail("Invalid discard item kind");
  }
  private removeProvenance(snapshot: Snapshot, name: string): void {
    if (!snapshot[".agents/provenance.json"]) return;
    const provenance = object(json(snapshot, ".agents/provenance.json")); delete provenance[name];
    snapshot[".agents/provenance.json"] = { text: JSON.stringify(provenance, null, 2) + "\n", mode: snapshot[".agents/provenance.json"]!.mode };
  }
  private async stageSkill(snapshot: Snapshot, input: unknown, replace: boolean, enabled: boolean): Promise<string> {
    if (!Array.isArray(input) || !input.length || input.length > 64 || Buffer.byteLength(JSON.stringify(input)) > MAX_TOTAL) return fail("Import needs 1-64 text files within 4 MiB");
    const imported: Snapshot = {}; let name: string | undefined; const paths = new Set<string>();
    for (const item of input) {
      const file = object(item); fields(file, ["path", "text"]); const path = text(file.path, 512);
      if (typeof file.text !== "string" || Buffer.byteLength(file.text) > MAX_FILE || path.includes("\\") || path.startsWith("/") || path.split("/").some((part) => !part || part.startsWith(".") || Buffer.byteLength(part) > 255 || !/^[A-Za-z0-9_. -]+$/.test(part)) || ![".md", ".txt"].includes(extname(path).toLowerCase())) fail("Import only relative skill text files, not private files or scripts");
      const [folder, ...parts] = path.split("/"); const candidate = skillName(folder);
      if (!parts.length || name && name !== candidate || paths.has(path)) fail("Import exactly one skill folder without duplicate files");
      name = candidate; paths.add(path); imported[`.agents/skills/${path}`] = { text: file.text, mode: 0o600 };
    }
    if (!name) return fail("No skill to import");
    await this.skillView(imported, false);
    const prefix = `.agents/skills/${name}/`;
    const existing = Object.keys(snapshot).some((path) => path.startsWith(prefix));
    if (existing && !replace) fail("Skill exists; explicit replace is required");
    if (!existing && replace) fail("Cannot replace a skill that is not installed");
    for (const [path, image] of Object.entries(imported)) image.mode = snapshot[path]?.mode ?? image.mode;
    for (const path of Object.keys(snapshot)) if (path.startsWith(prefix)) delete snapshot[path];
    Object.assign(snapshot, imported); this.removeProvenance(snapshot, name);
    setDisabled(snapshot, [...disabled(snapshot).filter((item) => item !== name), ...(enabled ? [] : [name])]);
    return name;
  }
  private async taskfastSkill(snapshot: Snapshot, replace: boolean, enabled: boolean): Promise<void> {
    let exported: ExportedSkill;
    try { exported = exportTaskfastSkill({ bin: taskfastBin(), cliEnv: this.options.env, path: process.env.PATH ?? "", parent: safeDirectory(this.dir, PRIVATE) }); }
    catch (error) { if (error instanceof SkillExportError) return fail(error.message); throw error; }
    await this.stageSkill(snapshot, [...exported.files].map(([path, text]) => ({ path: `${TASKFAST_SKILL}/${path}`, text })), replace, enabled);
    snapshot[".agents/provenance.json"] = { text: mergeProvenance(snapshot[".agents/provenance.json"]?.text, exported), mode: snapshot[".agents/provenance.json"]?.mode ?? 0o600 };
  }
  private async activate(requestId: string, before: Snapshot, after: Snapshot, signal: AbortSignal): Promise<void> {
    let step = "new" as "new" | "staged" | "verified" | "committed";
    const refuse = (message: string): never => { throw new CapabilityError(message, 409); };
    let rolledBack: boolean | undefined;
    let ownershipUnsafe = false;
    const rollback = async (cleanupFailed = false) => {
      if (cleanupFailed) ownershipUnsafe = true;
      if (step === "committed") refuse("Configuration is committed and cannot be rolled back");
      // Recovery verifies every current file against the write-ahead images.
      if (step !== "new") { recoverCapabilities(this.dir); step = "new"; }
      return rolledBack = revision(actual(this.dir)) === revision(before);
    };
    try {
      signal.throwIfAborted();
      await this.options.activate({
        signal, rollback,
        stage: async () => {
          if (step !== "new") refuse("Configuration is already staged");
          signal.throwIfAborted();
          if (this.state.state !== "waiting") refuse("Apply is no longer waiting");
          if (revision(actual(this.dir)) !== revision(before)) refuse("Configuration changed while waiting");
          this.state = { state: "applying", requestId }; this.pending!.requests[requestId]!.result = this.state; this.persist();
          const journal: Journal = { version: 1, before, after, requestId, phase: "publishing" }; privateJson(this.dir, JOURNAL, journal); step = "staged";
          publishSnapshot(this.dir, after);
        },
        verify: () => {
          if (step !== "staged") refuse("Stage the configuration before verifying it");
          if (revision(actual(this.dir)) !== revision(after)) refuse("Configuration changed during activation");
          step = "verified";
        },
        commit: async () => {
          if (step !== "verified") refuse("Verify the configuration before committing it");
          if (revision(actual(this.dir)) !== revision(after)) refuse("Configuration changed during activation");
          const success: CapabilityApply = { state: "succeeded", requestId };
          this.pending!.baseRevision = revision(after); this.pending!.snapshot = clone(after);
          this.pending!.requests[requestId]!.result = success; this.persist();
          privateJson(this.dir, JOURNAL, { version: 1, before, after, requestId, phase: "committed" } satisfies Journal);
          step = "committed";
          removePrivate(this.dir, JOURNAL);
          this.tests.clear(); this.latestTest = undefined;
          this.activeSnapshot = clone(after);
        },
      });
      if (signal.aborted && step === "new") return;
      if (step !== "committed") throw new Error("Activation did not commit configuration");
      this.state = { state: "succeeded", requestId };
    } catch {
      if (step === "committed") {
        // The new registry might already have dispatched a write. Never restore old
        // configuration or claim rollback after scheduling has been released.
        this.markStopped();
        if (ownershipUnsafe) this.recoveryBlocked = true;
        this.state = { state: "failed", requestId, error: ownershipUnsafe ? "Configuration committed, but activation cleanup failed; agent is stopped. Review folder ownership before restarting the host" : "Configuration committed, but activation failed; agent is stopped. Retry startup without applying again" };
      } else {
        let restored = false;
        try { restored = rolledBack ?? await rollback(); }
        catch { this.recoveryBlocked = true; this.markStopped(); }
        if (ownershipUnsafe) { this.recoveryBlocked = true; this.markStopped(); }
        if (!restored) this.markStopped();
        if (this.pending) { this.pending.baseRevision = revision(before); this.pending.snapshot = clone(after); }
        if (this.state.state !== "cancelled") this.state = { state: "failed", requestId, error: ownershipUnsafe ? "Apply failed and activation cleanup failed; agent is stopped. Review folder ownership before retrying" : this.recoveryBlocked ? "Apply and rollback failed; agent is stopped. Preserve the recovery journal for owner review" : restored ? "Apply failed; previous configuration was restored and changes remain pending" : "Apply failed; configuration changed and agent is stopped. Review the folder configuration" };
      }
      if (this.pending) {
        this.pending.requests[requestId]!.result = this.state;
        try { this.persist(); } catch { this.recoveryBlocked = true; this.markStopped(); }
      }
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closing = true; this.testing?.abort();
    if (this.state.state === "waiting") {
      const requestId = this.state.requestId; this.abort?.abort(); this.state = { state: "cancelled", requestId };
      if (this.pending) { this.pending.requests[requestId]!.result = this.state; this.persist(); }
    }
    await this.serial; await this.applying; this.closed = true; this.tests.clear(); this.previews.clear();
  }
}

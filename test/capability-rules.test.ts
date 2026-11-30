import { mkdtempSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { CapabilityManager } from "../src/capabilities.js";
import { capabilityRules, readCapabilityFolder } from "../src/console-capabilities-page.js";
import { startConsole } from "../src/console.js";
import { parseMcpConfig } from "../src/core/mcp-config.js";
import { TOOLS } from "../src/core/tools.js";
import { EXCLUDED } from "./cli-parity.js";

const token = "e".repeat(64);
const MIB = 1024 * 1024;
const rules = () => capabilityRules();
const SKILL = "---\nname: research\ndescription: Read source material.\n---\nRead the task carefully.\n";
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closers.splice(0).map((close) => close())); });

async function serve() {
  const dir = mkdtempSync(join(tmpdir(), "capability-rules-"));
  const manager = new CapabilityManager({ agentDir: dir, env: "local", active: false, activate: async () => {} });
  const server = await startConsole({ port: 0, token, env: "local", agents: () => [], roster: () => [{ id: "a", generation: 1, state: "stopped", reason: "held" }], capabilities: () => manager });
  closers.push(async () => { await server.close(); await manager.close(); rmSync(dir, { recursive: true, force: true }); });
  const stage = async (files: { path: string; text: string }[]) => {
    const revision = (await manager.view()).revision;
    const body = JSON.stringify({ files, replace: false, enabled: true, revision });
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/api/agents/a/capabilities/stage-skill", method: "POST", headers: { host: `127.0.0.1:${server.port}`, authorization: `Bearer ${token}`, "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject);
      req.end(body);
    });
    return { status, body: { files, replace: false, enabled: true, revision } };
  };
  return { stage, manager };
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const reference = (n: number, text: string) => ({ path: `research/reference/part-${String(n).padStart(2, "0")}.md`, text });
function paddedTo(total: number, revision: string) {
  const files = [{ path: "research/SKILL.md", text: SKILL }];
  for (let n = 0; n < 16; n++) files.push(reference(n, "a".repeat(240 * 1024)));
  const rest = total - bytes({ files, replace: false, enabled: true, revision });
  files.push(reference(16, "a".repeat(rest - bytes(reference(16, "")) - 1)));
  return files;
}

it("names as unavailable only commands the tools never run, each with a recorded reason", () => {
  const run = Object.values(TOOLS).flatMap((spec) => ("command" in spec && spec.command ? [spec.command] : []));
  expect(rules().unavailable.length).toBeGreaterThan(0);
  for (const { command, words } of rules().unavailable) {
    expect(Object.keys(EXCLUDED), command).toContain(command);
    expect(run.filter((name) => name === command || name.startsWith(command + " ")), command).toEqual([]);
    expect(words.length).toBeGreaterThan(0);
  }
});

it("no longer claims that artifacts, payments or reviews are unavailable", () => {
  const run = Object.values(TOOLS).flatMap((spec) => ("command" in spec && spec.command ? [spec.command] : []));
  for (const family of ["artifact list", "payment get", "review create", "task submit"]) expect(run, family).toContain(family);
  const copy = rules().unavailable.map((item) => item.words).join(" ").toLowerCase();
  expect(copy).not.toMatch(/file artifacts|payments|reviews/);
});

it("measures an import by the exact command body, against the server's own 4 MiB request cap", async () => {
  const probe = await (await serve()).stage([{ path: "research/SKILL.md", text: SKILL }]);
  expect(probe.status).toBe(200);
  const exact = paddedTo(4 * MIB, probe.body.revision);
  const just = await (await serve()).stage(exact);
  expect(bytes(just.body)).toBe(4 * MIB);
  expect(just.status).toBe(200);
  expect(rules().importProblem(just.body)).toBeNull();
  const over = await (await serve()).stage([...exact.slice(0, -1), { ...exact.at(-1)!, text: exact.at(-1)!.text + "a" }]);
  expect(bytes(over.body)).toBe(4 * MIB + 1);
  expect(over.status).toBeGreaterThanOrEqual(400);
  expect(rules().importProblem(over.body)).not.toBeNull();
});

it("refuses a folder whose file sizes pass but whose escaped body does not fit", async () => {
  const { stage } = await serve();
  const heavy = "\u0001".repeat(200 * 1024);
  const files = [{ path: "research/SKILL.md", text: SKILL }, ...[0, 1, 2, 3].map((n) => reference(n, heavy))];
  expect(files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0)).toBeLessThan(MIB);
  const sent = await stage(files);
  expect(sent.status).toBeGreaterThanOrEqual(400);
  expect(rules().importProblem(sent.body)).not.toBeNull();
});

it("refuses 65 files on both sides", async () => {
  const { stage } = await serve();
  const many = [{ path: "research/SKILL.md", text: SKILL }, ...Array.from({ length: 64 }, (_, n) => reference(n, "note"))];
  const sent = await stage(many);
  expect(sent.status).toBeGreaterThanOrEqual(400);
  expect(rules().importProblem(sent.body)).not.toBeNull();
});

it("lets the folder reader pass 1.5 MiB of files the server accepts", async () => {
  const { stage } = await serve();
  const file = (path: string, text: string) => ({ name: path.split("/").at(-1)!, webkitRelativePath: path, size: Buffer.byteLength(text), arrayBuffer: async () => Uint8Array.from(Buffer.from(text)).buffer });
  const folder = [file("research/SKILL.md", SKILL), ...Array.from({ length: 6 }, (_, n) => file(reference(n, "").path, "a".repeat(250 * 1024)))];
  const read = await readCapabilityFolder(folder);
  expect(read.files).toHaveLength(7);
  const accepted = await stage(read.files.map((item) => ({ path: `${read.name}/${item.path}`, text: item.text })));
  expect(accepted.status).toBe(200);
  expect(rules().importProblem(accepted.body)).toBeNull();
});

const binding = (target: string, name: string, value = "", configured = false) => ({ target, name, value, configured });
const secretA = "synthetic-credential-value-0001";
const secretB = "synthetic-credential-value-0002";

it("accepts one secret name bound to two targets, as the server's config parser does", () => {
  const bindings = [binding("DOCS_API", "DOCS_TOKEN", secretA), binding("DOCS_ALT", "DOCS_TOKEN", secretA)];
  expect(rules().bindingProblem(bindings, "local")).toBeNull();
  const config = { servers: { docs: { command: "/usr/bin/true", args: [], cwd: ".", env: { DOCS_API: "DOCS_TOKEN", DOCS_ALT: "DOCS_TOKEN" }, tools: {}, enabled: true } } };
  const agentDir = mkdtempSync(join(tmpdir(), "capability-rules-agent-"));
  try { expect(() => parseMcpConfig(agentDir, config, new Map([["DOCS_TOKEN", secretA]]))).not.toThrow(); }
  finally { rmSync(agentDir, { recursive: true, force: true }); }
});

it("refuses one secret name given two different new values, and still refuses a reused destination", () => {
  expect(rules().bindingProblem([binding("DOCS_API", "DOCS_TOKEN", secretA), binding("DOCS_ALT", "DOCS_TOKEN", secretB)], "local")).toMatch(/DOCS_TOKEN/);
  expect(rules().bindingProblem([binding("DOCS_API", "DOCS_TOKEN", secretA), binding("DOCS_API", "OTHER_TOKEN", secretB)], "local")).toMatch(/destination/i);
  expect(rules().bindingProblem([binding("DOCS_API", "DOCS_TOKEN")], "local")).toMatch(/DOCS_TOKEN/);
  expect(rules().bindingProblem([binding("DOCS_API", "DOCS_TOKEN", "", true)], "local")).toBeNull();
});

it("treats remote header names as one destination whatever their case, and still shares a credential between different headers", () => {
  const same = [binding("Authorization", "DOCS_TOKEN", secretA), binding("authorization", "DOCS_TOKEN", secretA)];
  expect(rules().bindingProblem(same, "remote")).toMatch(/destination/i);
  const different = [binding("Authorization", "DOCS_TOKEN", secretA), binding("X-Api-Key", "DOCS_TOKEN", secretA)];
  expect(rules().bindingProblem(different, "remote")).toBeNull();
});

it("refuses a folder that cannot fit the request cap before the preview calls it valid, and keeps the check on the submitted body", () => {
  const big = { name: "research", files: [{ path: "SKILL.md", text: SKILL }, ...Array.from({ length: 17 }, (_, n) => ({ path: `reference/part-${n}.md`, text: "a".repeat(250 * 1024) }))] };
  expect(rules().folderProblem(big, "r".repeat(64), false)).toMatch(/4 MiB/);
  const small = { name: "research", files: [{ path: "SKILL.md", text: SKILL }] };
  expect(rules().folderProblem(small, "r".repeat(64), false)).toBeNull();
});

it("previews a folder whose request is exactly 4 MiB under the default options", () => {
  const revision = "r".repeat(64);
  const upload = { name: "research", files: [{ path: "SKILL.md", text: SKILL }, ...Array.from({ length: 16 }, (_, n) => ({ path: `reference/part-${String(n).padStart(2, "0")}.md`, text: "a".repeat(240 * 1024) })), { path: "reference/last.md", text: "" }] };
  const sent = (u: typeof upload) => ({ files: u.files.map((file) => ({ path: `${u.name}/${file.path}`, text: file.text })), replace: false, enabled: true, revision });
  const last = upload.files.at(-1)!;
  last.text = "a".repeat(4 * MIB - bytes(sent(upload)));
  expect(bytes(sent(upload))).toBe(4 * MIB);
  expect(rules().importProblem(sent(upload))).toBeNull();
  expect(rules().folderProblem(upload, revision, false)).toBeNull();
  last.text += "aa";
  expect(rules().folderProblem(upload, revision, false)).toMatch(/4 MiB/);
});

it("labels each credential row from the value that will be sent for its name", () => {
  const rows = [binding("Authorization", "DOCS_TOKEN", "", true), binding("X-Api-Key", "DOCS_TOKEN", secretA, true)];
  expect(rules().bindingProblem(rows, "remote")).toBeNull();
  expect(rules().bindingLabels(rows)).toEqual(["Authorization ← DOCS_TOKEN (new value)", "X-Api-Key ← DOCS_TOKEN (new value)"]);
  expect(rules().credentialChanges(rows)).toEqual(["DOCS_TOKEN · Replaced"]);
  const saved = [binding("Authorization", "DOCS_TOKEN", "", true), binding("X-Api-Key", "OTHER_TOKEN", "", true)];
  expect(rules().bindingLabels(saved)).toEqual(["Authorization ← DOCS_TOKEN (Configured)", "X-Api-Key ← OTHER_TOKEN (Configured)"]);
  expect(rules().credentialChanges(saved)).toEqual([]);
});

function exactFolder(replace: boolean, extra: number) {
  const revision = "r".repeat(64);
  const upload = { name: "research", files: [{ path: "SKILL.md", text: SKILL }, ...Array.from({ length: 16 }, (_, n) => ({ path: `reference/part-${String(n).padStart(2, "0")}.md`, text: "a".repeat(240 * 1024) })), { path: "reference/last.md", text: "" }] };
  const body = () => rules().skillBody(upload, replace, true);
  upload.files.at(-1)!.text = "a".repeat(4 * MIB - bytes({ ...body(), revision }));
  upload.files.at(-1)!.text += "a".repeat(extra);
  return { upload, revision, sent: () => ({ ...body(), revision }) };
}

it("previews a new skill whose request is exactly 4 MiB and refuses it one byte over, using the body staging sends", () => {
  const exact = exactFolder(false, 0);
  expect(exact.sent().replace).toBe(false);
  expect(bytes(exact.sent())).toBe(4 * MIB);
  expect(rules().importProblem(exact.sent())).toBeNull();
  expect(rules().folderProblem(exact.upload, exact.revision, false)).toBeNull();
  const over = exactFolder(false, 1);
  expect(bytes(over.sent())).toBe(4 * MIB + 1);
  expect(rules().importProblem(over.sent())).toMatch(/4 MiB/);
  expect(rules().folderProblem(over.upload, over.revision, false)).toMatch(/4 MiB/);
});

it("previews a replacement whose request is exactly 4 MiB with the replace flag set", () => {
  const exact = exactFolder(true, 0);
  expect(exact.sent().replace).toBe(true);
  expect(rules().folderProblem(exact.upload, exact.revision, true)).toBeNull();
});

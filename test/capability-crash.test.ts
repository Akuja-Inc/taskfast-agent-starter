import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, it } from "vitest";
import { CapabilityManager } from "../src/capabilities.js";
import { openAgentStorage } from "../src/core/storage.js";
import { loadSkills } from "../src/core/skills.js";

const ROOT = join(import.meta.dirname, "..");

it("a crash between stage and commit recovers on restart: old files, a failed request row, no journal, and a store that reopens", async () => {
  const dir = mkdtempSync(join(tmpdir(), "capability-crash-"));
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, "mcp.json"), '{"servers":{}}');
  const child = spawn(process.execPath, [join(ROOT, "test", "fixtures", "capability-crash.mjs"), dir], { cwd: ROOT, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let diagnostics = "";
  child.stderr?.on("data", (chunk: Buffer) => { diagnostics += chunk.toString(); });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child never staged: ${diagnostics}`)), 15_000);
      child.on("message", (message: { kind?: string }) => { if (message.kind === "staged") { clearTimeout(timer); resolve(); } });
      child.on("exit", () => reject(new Error(`child exited early: ${diagnostics}`)));
    });
    expect(loadSkills(dir)[0]?.name).toBe("sample");
    expect(existsSync(join(dir, ".capabilities/journal.json"))).toBe(true);
    const exited = new Promise((resolve) => child.on("close", resolve));
    child.kill("SIGKILL");
    await exited;
    const manager = new CapabilityManager({ agentDir: dir, env: "staging", activate: async () => {} });
    try {
      expect(loadSkills(dir)).toEqual([]);
      expect(readFileSync(join(dir, "mcp.json"), "utf8")).toBe('{"servers":{}}');
      expect(existsSync(join(dir, ".capabilities/journal.json"))).toBe(false);
      const view = await manager.view();
      expect(view.pending).toBe(true);
      expect(JSON.parse(readFileSync(join(dir, ".capabilities/pending.json"), "utf8")).requests.crash.result).toMatchObject({ state: "failed", requestId: "crash" });
    } finally { await manager.close(); }
    const store = await openAgentStorage(join(dir, ".pi-state", "staging", "state.sqlite"));
    await store.close(BACKGROUND_CONTEXT);
  } finally { child.kill("SIGKILL"); rmSync(dir, { recursive: true, force: true }); }
}, 60_000);

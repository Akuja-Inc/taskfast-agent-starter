import { expect, it } from "vitest";
import { stubAgent } from "../test/agent-stub.js";
import { copyExample } from "../test/example.js";
import { hostArgs, runAgents } from "./run.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

it("run (gh#271): hostArgs sets unattended only when --unattended is passed", () => {
  expect(hostArgs({ unattended: true })).toEqual({ unattended: true });
  expect("unattended" in hostArgs({})).toBe(false);
  expect("unattended" in hostArgs({ unattended: false })).toBe(false);
});

it("run (gh#271): runAgents hands unattended to the agent opener only when it is set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "run-unattended-"));
  try {
    mkdirSync(join(dir, "a", ".taskfast"), { recursive: true });
    copyExample("careful-worker", join(dir, "a"));
    writeFileSync(join(dir, "a", ".taskfast", "config.json"), JSON.stringify({ environment: "staging" }));
    const seen: unknown[] = [];
    for (const extra of [{}, { unattended: true }]) {
      const stop = new AbortController();
      await runAgents({ agentsDir: dir, env: "staging", signal: stop.signal, log: () => {}, listen: () => ({ close: async () => {} }), ...extra, openAgent: async (item) => {
        seen.push(item.unattended);
        return { ...stubAgent(), closed: Promise.resolve({ kind: "closed" }), deliver: async () => {}, ping: async () => { stop.abort(); }, close: async () => {} };
      } });
    }
    expect(seen).toEqual([undefined, true]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("run (gh#271): --help lists --unattended without opening agents", () => {
  const dir = mkdtempSync(join(tmpdir(), "run-help-"));
  try {
    const result = spawnSync(process.execPath, [resolve(import.meta.dirname, "../dist/src/run.js"), "--help"], { cwd: dir, env: { PATH: "", HOME: dir }, encoding: "utf8", timeout: 5_000 });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("--unattended");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

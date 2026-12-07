import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { stubAgent } from "./agent-stub.js";
import { copyExample } from "./example.js";
import { runAgents } from "../src/run.js";

// Node sorts a directory listing and Bun does not, so these tests hand the host the listing
// in reverse and check that discovery still opens agents in name order.
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, readdirSync: vi.fn(real.readdirSync) };
});

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

it("opens agents in name order whatever order the directory listing comes back in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-order-"));
  dirs.push(dir);
  for (const id of ["two", "me", "alpha"]) {
    mkdirSync(join(dir, id, ".taskfast"), { recursive: true });
    copyExample("careful-worker", join(dir, id));
    writeFileSync(join(dir, id, ".taskfast", "config.json"), JSON.stringify({ environment: "staging" }));
  }
  const real = vi.mocked(fs.readdirSync).getMockImplementation()!;
  const listing = real as unknown as (...args: unknown[]) => string[];
  vi.mocked(fs.readdirSync).mockImplementation(((...args: unknown[]) => [...listing(...args)].sort().reverse()) as unknown as typeof fs.readdirSync);
  const opened: string[] = [];
  const stop = new AbortController();
  try {
    await runAgents({ agentsDir: dir, env: "staging", signal: stop.signal, log: () => {}, listen: () => ({ close: async () => {} }), openAgent: async ({ id }) => {
      opened.push(id);
      return { ...stubAgent(), closed: Promise.resolve({ reason: "closed" }), deliver: async () => {}, ping: async () => { stop.abort(); }, close: async () => {} };
    } });
  } finally { vi.mocked(fs.readdirSync).mockImplementation(real); }
  expect(opened).toEqual(["alpha", "me", "two"]);
});

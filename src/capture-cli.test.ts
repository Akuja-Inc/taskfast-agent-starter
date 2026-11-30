import { beforeEach, expect, it, vi } from "vitest";

const spawned = vi.hoisted(() => ({ result: {} as Record<string, unknown> }));
vi.mock("node:child_process", async (original) => ({ ...await original<typeof import("node:child_process")>(), spawnSync: vi.fn(() => spawned.result) }));

import { captureProcess } from "./setup.js";
import { captureCli } from "./skill-export.js";

const limits = { timeoutMs: 10_000, maxBytes: 64 * 1024 };
beforeEach(() => { spawned.result = { status: 0, stdout: "taskfast 0.21.0\n", error: Object.assign(new Error("spawnSync taskfast ENOBUFS"), { code: "ENOBUFS" }) }; });

it("fails a command that Node reports an error for, even when its exit code is 0", () => {
  const result = captureCli("taskfast", ["--version"], "/tmp", {}, limits);
  expect(result.status).not.toBe(0);
  expect(result.error).toMatch(/ENOBUFS/);
});

it("gives setup the same failure through the same capture", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  expect(captureProcess("taskfast", ["--version"], "/tmp", {}, limits).status).not.toBe(0);
});

it("passes a command that exits 0 with no error", () => {
  spawned.result = { status: 0, stdout: "taskfast 0.21.0\n" };
  expect(captureCli("taskfast", ["--version"], "/tmp", {}, limits)).toEqual({ status: 0, stdout: "taskfast 0.21.0\n" });
});

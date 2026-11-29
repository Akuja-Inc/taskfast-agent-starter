import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  fchmodSync: () => { throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" }); },
}));

it.skipIf(process.platform === "win32")("leaves the original bytes and mode when making a file private fails", async () => {
  const { syncRegularFile } = await import("./artifact-files.js");
  const dir = mkdtempSync(join(tmpdir(), "artifact-chmod-"));
  try {
    const path = join(dir, "leaf");
    writeFileSync(path, "original");
    chmodSync(path, 0o664);
    expect(() => syncRegularFile(path, Buffer.from("replaced"), "artifact", "leaf")).toThrow("EPERM");
    expect(readFileSync(path, "utf8")).toBe("original");
    expect(statSync(path).mode & 0o777).toBe(0o664);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

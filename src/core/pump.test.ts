import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertPumpCli } from "./pump.js";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); });
function cli(output: string, status = 0) {
  const dir = mkdtempSync(join(tmpdir(), "pump-cli-"));
  dirs.push(dir);
  const path = join(dir, "taskfast");
  writeFileSync(path, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(output)});\nprocess.stderr.write("synthetic-private-stderr");\nprocess.exit(${status});\n`);
  chmodSync(path, 0o700);
  return path;
}
const message = (bin: string) => { try { assertPumpCli(bin); } catch (e) { return (e as Error).message; } return ""; };

describe("assertPumpCli", () => {
  it("accepts a version followed by build lines", () => {
    expect(assertPumpCli(cli("taskfast 0.24.0\nbuilt 2026-11-01 abc123\n"))).toBe("0.24.0");
  });
  it("refuses a CLI older than 0.19.0", () => {
    expect(message(cli("taskfast 0.18.9\n"))).toBe("taskfast 0.18.9 is older than 0.19.0, which added events stream --ack-stdin");
  });
  it("gives a fixed reason that never echoes the child's output", () => {
    expect(message(cli("synthetic-private-stdout\n"))).toBe("cannot read a taskfast version from `taskfast --version`");
    expect(message(cli("taskfast 0.24.0\n", 3))).toBe("cannot run `taskfast --version`");
    expect(message(join(tmpdir(), "no-such-taskfast"))).toBe("cannot run `taskfast --version`");
  });
});

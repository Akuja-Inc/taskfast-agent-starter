// scripts/console-explore.mjs, the command behind `bun run explore` (README.md, "Look for console faults").
// The script and the synthetic host are real. Only Bombadil is fake, named through BOMBADIL.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { cleanThenCheck } from "./agent-kit.js";

const script = join(import.meta.dirname, "..", "scripts", "console-explore.mjs");
const TIMEOUT = 90_000;

// Records what it was given, then ends the way FAKE_MODE says. It starts a child of its own,
// as the npm launcher of Bombadil does, so a signal to the launcher alone leaves one behind.
const FAKE = `#!/usr/bin/env node
const { spawn } = require("node:child_process");
const { readdirSync, readFileSync, writeFileSync } = require("node:fs");
const argv = process.argv.slice(2);
const link = argv.find((arg) => arg.startsWith("http:")) ?? process.env.TASKFAST_CONSOLE_URL;
const trace = argv[argv.indexOf("--output-path") + 1];
spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" }).unref();
writeFileSync(trace, "trace");
writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv, link, envLink: process.env.TASKFAST_CONSOLE_URL ?? null, cwd: process.cwd() }));
const mode = process.env.FAKE_MODE;
if (mode === "broken") {
  process.stdout.write("violation at " + link + "\\n");
  process.stdout.write("\\u001b[1mscreen " + [...link].join("\\u001b[0m") + "\\n");
  process.stderr.write("reproduce: bombadil browser test " + link + "\\n");
  process.exitCode = 2;
} else if (mode === "sleep") {
  process.on("SIGTERM", () => process.stdout.write("bye\\n", () => process.exit(0)));
  setInterval(() => {}, 1000);
} else if (mode === "kill-host") {
  const host = readdirSync("/proc").map(Number).filter(Boolean).find((pid) => {
    try {
      return readFileSync("/proc/" + pid + "/cmdline", "utf8").includes("tui-host.mjs")
        && readFileSync("/proc/" + pid + "/status", "utf8").includes("PPid:\\t" + process.ppid + "\\n");
    } catch { return false; }
  });
  process.kill(host, "SIGKILL");
  setTimeout(() => process.exit(0), 500);
}
`;

const bases: string[] = [];

/** Processes whose environment names this folder: everything the script started inherits its TMPDIR. */
function processes(folder: string): number[] {
  return readdirSync("/proc").map(Number).filter(Boolean).filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/environ`, "utf8").includes(folder);
    } catch {
      return false;
    }
  });
}

afterEach(() => {
  let unexpected: string[] = [];
  return cleanThenCheck(async () => {
    const dirs = bases.splice(0);
    for (const base of dirs) for (const pid of processes(base)) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    try { unexpected = dirs.flatMap((base) => readFileSync(join(base, "unexpected.log"), "utf8").split("\n").filter(Boolean)); }
    finally { dirs.forEach((base) => rmSync(base, { recursive: true, force: true })); }
  }, () => unexpected);
});

function start(args: string[], env: Record<string, string> = {}) {
  const base = mkdtempSync(join(tmpdir(), "cx-"));
  bases.push(base);
  const tmp = join(base, "t");
  mkdirSync(tmp);
  const fake = join(base, "fake.cjs");
  writeFileSync(fake, FAKE);
  chmodSync(fake, 0o755);
  const record = join(base, "record.json");
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, TMPDIR: tmp, BOMBADIL: fake, FAKE_RECORD: record, TUI_HOST_UNEXPECTED: join(base, "unexpected.log"), ...env },
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const done = new Promise<{ code: number | null; output: string }>((resolve) => child.on("close", (code) => resolve({ code, output })));
  const recorded = () => JSON.parse(readFileSync(record, "utf8")) as { argv: string[]; link: string; envLink: string | null; cwd: string };
  return { child, done, tmp, record, recorded };
}

const tokenOf = (link: string) => {
  const token = /#token=([0-9a-f]+)/.exec(link)?.[1];
  if (!token) throw new Error("the fake got no console link");
  return token;
};
const traceOf = (output: string) => /^trace: (.+)$/m.exec(output)?.[1] ?? "";

// The script reads /proc. No describe block: the leg's gate rows name these cases by their bare titles.
const onLinux = it.skipIf(process.platform !== "linux");

onLinux("a broken rule exits 2, names the trace and prints no token", async () => {
  const run = start(["web", "5s"], { FAKE_MODE: "broken" });
  const { code, output } = await run.done;
  expect(code).toBe(2);
  expect(output).toContain("violation at http://127.0.0.1:");
  expect(output).toContain("#token=<token>");
  // A screen dump, where escape codes split the token, is not printed.
  expect(output).not.toContain("\u001b[");
  expect(output).not.toContain(tokenOf(run.recorded().link));
  const trace = traceOf(output);
  expect(readFileSync(trace, "utf8")).toBe("trace");
  // Readable by this user alone.
  expect(statSync(trace).mode & 0o077).toBe(0);
  expect(readdirSync(run.tmp)).toEqual([trace.slice(run.tmp.length + 1)]);
  expect(processes(run.tmp)).toEqual([]);
}, TIMEOUT);

onLinux("a missing bombadil program exits 1 and leaves no host or folder", async () => {
  const run = start(["web", "5s"], { BOMBADIL: "/nonexistent/bombadil" });
  const { code, output } = await run.done;
  expect(code).toBe(1);
  expect(output).toContain("/nonexistent/bombadil");
  expect(readdirSync(run.tmp)).toEqual([]);
  expect(processes(run.tmp)).toEqual([]);
}, TIMEOUT);

onLinux("a host that does not start exits 1 before bombadil runs", async () => {
  const run = start(["web", "5s"], { TUI_HOST_PORT: "99999" });
  const { code, output } = await run.done;
  expect(code).toBe(1);
  expect(output).toContain("the host ended");
  expect(existsSync(run.record)).toBe(false);
  expect(readdirSync(run.tmp)).toEqual([]);
  expect(processes(run.tmp)).toEqual([]);
}, TIMEOUT);

onLinux("an interrupt exits 130, ends bombadil and the host and removes the folder", async () => {
  for (const [signal, expected] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    const run = start(["web", "5s"], { FAKE_MODE: "sleep" });
    while (!existsSync(run.record) && run.child.exitCode === null) await new Promise((resolve) => setTimeout(resolve, 100));
    // The script, the host, the fake and the fake's child.
    expect(processes(run.tmp).length).toBeGreaterThanOrEqual(4);
    // A closed terminal also takes the output away: the launcher's writes fail from then on.
    if (signal === "SIGHUP") {
      run.child.stdout.destroy();
      run.child.stderr.destroy();
    }
    run.child.kill(signal);
    const { code } = await run.done;
    expect(code).toBe(expected);
    // Only the trace is left.
    expect(readdirSync(run.tmp)).toEqual([expect.stringMatching(/^console-explore-web-.*\.trace$/)]);
    expect(processes(run.tmp)).toEqual([]);
  }
}, TIMEOUT);

onLinux("a host that ends during the run exits 1", async () => {
  const run = start(["web", "5s"], { FAKE_MODE: "kill-host" });
  const { code, output } = await run.done;
  expect(code).toBe(1);
  expect(output).toContain("the host ended");
  expect(readdirSync(run.tmp)).toEqual([traceOf(output).slice(run.tmp.length + 1)]);
  expect(processes(run.tmp)).toEqual([]);
}, TIMEOUT);

onLinux("a clean run of each client exits 0 with its own arguments", async () => {
  const root = join(import.meta.dirname, "..");
  for (const client of ["web", "tui"] as const) {
    const run = start([client, "5s"]);
    const { code, output } = await run.done;
    expect(code).toBe(0);
    const { argv, link, envLink, cwd } = run.recorded();
    expect(output).not.toContain(tokenOf(link));
    const trace = traceOf(output);
    if (client === "web") {
      expect(argv).toEqual(["browser", "test", "--headless", "--no-screenshots", "--time-limit", "5s", "--output-path", trace, link, join(root, "explore", "web.ts")]);
      expect(envLink).toBeNull();
    } else {
      expect(argv).toEqual(["terminal", "test", "--time-limit", "5s", "--columns", "130", "--quiescence-timeout-ms", "40", "--output-path", trace, "--specification", join(root, "explore", "tui.ts"), "--", "bun", "main.tsx"]);
      expect(envLink).toBe(link);
      expect(cwd).toBe(join(root, "src", "tui"));
    }
    expect(processes(run.tmp)).toEqual([]);
  }
}, TIMEOUT);

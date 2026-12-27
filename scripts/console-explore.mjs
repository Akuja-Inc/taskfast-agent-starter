// `bun run explore web|tui [time]`: lets Bombadil (explore/) use one console client of a
// throwaway host (test/fixtures/tui-host.mjs: synthetic agents, scripted model, fake CLI) for a
// fixed time. Exit 0: no rule broke. 2: a rule broke. 1: no run, or the host ended.
// BOMBADIL names another Bombadil program and skips the installs; the tests use it.
// EXPLORE_SCREENSHOTS=1 keeps a picture of every web state in the trace, which then grows large.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const [client, time = "10m"] = process.argv.slice(2);
if (!["web", "tui"].includes(client) || !/^\d+[smh]$/.test(time)) {
  process.stderr.write("usage: bun run explore web|tui [time, such as 30s or 10m; default 10m]\n");
  process.exit(1);
}

let bombadil = process.env.BOMBADIL;
if (!bombadil) {
  for (const folder of client === "tui" ? ["explore", "src/tui"] : ["explore"]) {
    const install = spawnSync("bun", ["install", "--frozen-lockfile", "--silent"], { cwd: join(root, folder), stdio: "inherit" });
    if (install.status !== 0) {
      process.stderr.write(`bun install failed in ${folder}${install.error ? `: ${install.error.message}` : ""}\n`);
      process.exit(1);
    }
  }
  bombadil = join(root, "explore/node_modules/.bin/bombadil");
}

// A closed terminal fails every later write. That must not stop the cleanup.
for (const out of [process.stdout, process.stderr]) out.on("error", () => {});

let finish;
const done = new Promise((resolve) => (finish = resolve));
process.on("SIGINT", () => finish({ code: 130 }));
process.on("SIGTERM", () => finish({ code: 143 }));
process.on("SIGHUP", () => finish({ code: 129 }));

// The trace holds the console token: only this user may read what the run writes.
process.umask(0o077);
// Directly in the temporary folder: Chrome does not start when its socket path passes 108 bytes.
const run = mkdtempSync(join(tmpdir(), "bx-"));
// Outside the run folder, so it stays. It holds the console token, which ends with the host.
const trace = join(tmpdir(), `console-explore-${client}-${Date.now()}-${process.pid}.trace`);
const env = { ...process.env, TMPDIR: run };

// Every line a child prints leaves through here, so none carries the console token.
const redact = (line) => line.replace(/token=[0-9a-f]+/gi, "token=<token>");
// The terminal run also prints every screen, gigabytes of it, with escape codes between the
// letters that would hide a token from redact. The trace holds the screens.
const print = (out) => (line) => { if (!line.includes("\x1b[")) out.write(`${redact(line)}\n`); };
const lines = (stream, take) => createInterface({ input: stream }).on("line", take);
const closed = (child) => new Promise((resolve) => child.once("close", resolve));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const running = (child) => child.pid !== undefined && child.exitCode === null && child.signalCode === null;

let host, explorer, hostClosed, explorerClosed, result;
const hostLines = [];
try {
  host = spawn(process.execPath, [join(root, "test/fixtures/tui-host.mjs")], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  hostClosed = closed(host);
  host.on("error", (error) => finish({ code: 1, why: `the host did not start: ${error.message}` }));
  // "close", not "exit": the last lines the host printed are read by then.
  host.on("close", () => finish({ code: 1, why: "the host ended" }));
  const link = new Promise((resolve) => {
    for (const stream of [host.stdout, host.stderr]) lines(stream, (line) => {
      const found = /^console: (http:\S+)/.exec(line);
      if (found) resolve({ link: found[1] });
      hostLines.push(redact(line));
      if (hostLines.length > 20) hostLines.shift();
    });
  });
  const deadline = setTimeout(() => finish({ code: 1, why: "the host printed no console link in 30 s" }), 30_000);
  const first = await Promise.race([link, done]);
  clearTimeout(deadline);

  if (!first.link) result = first;
  else {
    const spec = join(root, "explore", `${client}.ts`);
    const args = client === "web"
      ? ["browser", "test", "--headless", ...(process.env.EXPLORE_SCREENSHOTS ? [] : ["--no-screenshots"]), "--time-limit", time, "--output-path", trace, first.link, spec]
      // 40 ms of quiet before a state is read, so a half-drawn screen is not judged.
      : ["terminal", "test", "--time-limit", time, "--columns", "130", "--quiescence-timeout-ms", "40", "--output-path", trace, "--specification", spec, "--", "bun", "main.tsx"];
    // Its own process group: the npm launcher of Bombadil passes no signal on.
    explorer = spawn(bombadil, args, {
      cwd: client === "web" ? root : join(root, "src/tui"),
      env: client === "web" ? env : { ...env, TASKFAST_CONSOLE_URL: first.link },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    explorerClosed = closed(explorer);
    lines(explorer.stdout, print(process.stdout));
    lines(explorer.stderr, print(process.stderr));
    explorer.on("error", (error) => finish({ code: 1, why: `${bombadil} did not start: ${error.message}` }));
    explorer.on("exit", (code) => finish({ code: code ?? 1 }));
    result = await done;
    // Bombadil can report success against the error screen of a host that died under it.
    if (result.code === 0 && !running(host)) result = { code: 1, why: "the host ended" };
  }
} finally {
  if (explorer?.pid !== undefined) {
    // The group, not the launcher: the native program and Chrome are in it.
    const group = (signal) => { try { process.kill(-explorer.pid, signal); return true; } catch { return false; } };
    group("SIGTERM");
    for (let waited = 0; group(0) && waited < 10_000; waited += 100) await wait(100);
    group("SIGKILL");
    await explorerClosed;
  }
  if (host?.pid !== undefined) {
    host.kill("SIGTERM");
    const kill = setTimeout(() => host.kill("SIGKILL"), 10_000);
    await hostClosed;
    clearTimeout(kill);
  }
  rmSync(run, { recursive: true, force: true, maxRetries: 5 });
}

if (result.why) process.stderr.write(`${[result.why, ...(result.why.includes("host") ? hostLines : [])].join("\n")}\n`);
if (existsSync(trace)) process.stdout.write(`trace: ${trace}\n`);
process.exitCode = result.code;

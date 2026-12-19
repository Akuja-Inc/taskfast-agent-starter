import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { AgentSlot, type AgentHandle, type SlotHost } from "./agent-slot.js";
import { startConsole } from "./console.js";
import { CapabilityManager, recoverCapabilities } from "./capabilities.js";
import { runCli } from "./core/cli.js";
import type { Command } from "./core/cli.js";
import { openMarketplaceAgent } from "./core/agent.js";
import { deadLettersFor, startListener } from "./core/listener.js";
import { hasStaleCharacter, INSTRUCTIONS_PATH, parseAgentFile, parseAgentSpec, POLL_MINUTES, STALE_CHARACTER } from "./core/spec.js";
import { parseWalletPasswordFile } from "./core/cli.js";
import { ENVIRONMENTS, parseTaskfastConfig, taskfastEnv } from "./core/environment.js";
import { PASSWORD_PATH, folderFile, portableFile, providerSettings } from "./core/folder.js";
import type { AgentSpec, Env, Runtime } from "./core/types.js";

export type { AgentHandle };
export interface RunOptions {
  agentsDir: string;
  env: Env;
  walletPasswordFile?: string;
  console?: { port: number };
  command?: Command;
  openAgent?(agent: { id: string; spec: AgentSpec; runtime: Runtime; storePath: string; signal?: AbortSignal; startHeld?: boolean; unattended?: boolean }): Promise<AgentHandle>;
  listen?: typeof startListener;
  // Host flag --unattended: ask_operator answers at once instead of waiting for a person.
  unattended?: boolean;
  signal: AbortSignal;
  log(line: string): void;
  // Explicit embedding/test override. Takes precedence over each saved agent interval.
  pingEveryMs?: number;
}

export class NoMatchingAgents extends Error {}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function runAgents(o: RunOptions): Promise<void> {
  const walletPasswordFile = o.walletPasswordFile === undefined ? undefined : parseWalletPasswordFile(o.walletPasswordFile);
  function findUnlockFile(agentDir: string): string | undefined {
    const local = folderFile({ agentDir, path: PASSWORD_PATH, resource: "wallet unlock file" });
    return existsSync(local) ? local : walletPasswordFile;
  }
  function selectedConfig(id: string, env: Env = o.env) {
    const configPath = folderFile({ agentDir: resolve(o.agentsDir, id), path: ".taskfast/config.json", resource: "TaskFast config" });
    if (!existsSync(configPath)) throw new Error(`no ${configPath}; run \`taskfast --env ${o.env} init\` in ${join(o.agentsDir, id)}`);
    const config = parseTaskfastConfig(readFileSync(configPath, "utf8"), env, ".taskfast/config.json", "set it explicitly with taskfast config set environment prod|staging|local in this folder after checking the account");
    return { configPath, config };
  }
  const discovered = existsSync(o.agentsDir) ? readdirSync(o.agentsDir).sort().filter((id) => existsSync(join(o.agentsDir, id, "agent.json"))) : [];
  if (!discovered.length) throw new Error(`no agents: put one in ${o.agentsDir}/<id>/ with agent.json and ${INSTRUCTIONS_PATH} (copy a folder from examples/)`);
  const excluded: string[] = [];
  const elsewhere = new Set<string>();
  const ids = discovered.filter((id) => {
    try { selectedConfig(id); return true; }
    catch (error) {
      excluded.push(`${id}: ${message(error)}`); o.log(`${id}: skipped: ${message(error)}`);
      const name = Object.entries(ENVIRONMENTS).find(([, env]) => { try { selectedConfig(id, env); return true; } catch { return false; } })?.[0];
      if (name !== undefined) elsewhere.add(name);
      return false;
    }
  });
  if (!ids.length) throw new NoMatchingAgents([`no agents match ${o.env}${o.env === "prod" ? " (production is the default)" : ""}. Skipped: ${excluded.join("; ")}`, ...[...elsewhere].flatMap((name) => [`To run the folders configured for ${name}:`, `  bun run agents --env ${name}`])].join("\n"));
  // Re-read each folder only when its previous owner has finished closing. A bad
  // folder stops that slot, never validation or marketplace work in its siblings.
  function load(id: string) {
    const { configPath, config } = selectedConfig(id);
    const agentDir = resolve(o.agentsDir, id);
    const specPath = folderFile({ agentDir, path: "agent.json", resource: "agent specification" });
    const instructionsPath = folderFile({ agentDir, path: INSTRUCTIONS_PATH, resource: "agent instructions" });
    const raw: unknown = JSON.parse(readFileSync(specPath, "utf8"));
    const parsed = parseAgentFile(raw);
    if (hasStaleCharacter(raw)) o.log(`${id}: ${STALE_CHARACTER}`);
    if (!existsSync(instructionsPath)) throw new Error(`${id}: no ${instructionsPath}; write the agent's instructions there (see examples/)`);
    const spec = parseAgentSpec({ ...parsed, instructions: readFileSync(instructionsPath, "utf8") });
    const previous = [resolve(o.agentsDir, "..", ".pi-state", o.env, id, "state.sqlite"), resolve(".pi-state", o.env, id, "state.sqlite")];
    if (previous.some((path) => ["", ".owner", "-wal", "-shm"].some((suffix) => existsSync(path + suffix)))) throw new Error(`${id}: prior shared store exists; preserve it, do not start a blank ledger`);
    if (config.keystore_path !== undefined) portableFile({ agentDir, path: config.keystore_path, resource: "wallet reference", wallet: true });
    providerSettings(agentDir);
    const file = findUnlockFile(agentDir);
    return { id, agentDir, spec, specPath, instructionsPath, storePath: folderFile({ agentDir, path: `.pi-state/${o.env}/state.sqlite`, resource: "permanent state" }), runtime: { env: o.env, configPath, ...(file === undefined ? {} : { walletPasswordFile: file }) } };
  }
  let consoleServer: Awaited<ReturnType<typeof startConsole>> | undefined;
  let shuttingDown = false;
  let opened = 0;
  const ended = () => shuttingDown || o.signal.aborted;
  const pollIntervalMs = (spec: AgentSpec) => o.pingEveryMs ?? (spec.pollIntervalMinutes ?? POLL_MINUTES.default) * 60_000;
  const host: SlotHost = {
    ended, log: (line) => o.log(line), load, selectConfig: (id) => void selectedConfig(id),
    recover: (id) => recoverCapabilities(resolve(o.agentsDir, id)),
    open: (item, signal, startHeld) => o.openAgent
      ? o.openAgent({ ...item, signal, startHeld, ...(o.unattended ? { unattended: true } : {}) })
      : openMarketplaceAgent({ spec: item.spec, runtime: item.runtime, storePath: item.storePath, signal, startHeld, ...(o.unattended ? { unattended: true } : {}), log: (line) => o.log(`${item.id}: ${line}`) }),
    listen: (item, agent, hooks) => (o.listen ?? startListener)({ runtime: item.runtime, checked: agent.checkedCli, deliver: (event) => agent.deliver(event), ...hooks }),
    closeStreams: async (id) => { await consoleServer?.closeStreams(id); },
    factSource: (item) => ({
      run: (args) => (o.command ?? runCli)(item.runtime, args), unlockFile: () => findUnlockFile(item.agentDir),
      pollIntervalMs: pollIntervalMs(item.spec), deadLetters: deadLettersFor(item.runtime),
    }),
    pollIntervalMs,
    sleep: (ms, signal) => sleep(ms, undefined, { signal }),
    opened: () => { opened++; },
  };
  const slots = ids.map((id) => new AgentSlot(id, host));

  let wake = () => {};
  const abort = new Promise<void>((resolve) => { wake = resolve; });
  const stop = () => {
    shuttingDown = true;
    for (const slot of slots) slot.abort();
    wake();
  };
  o.signal.addEventListener("abort", stop, { once: true });
  try {
    if (o.console) {
      for (const slot of slots) slot.capabilities = new CapabilityManager({
        agentDir: resolve(o.agentsDir, slot.entry.id), env: o.env, active: false,
        activate: (change) => slot.activateCapabilities(change),
        connections: () => slot.connections(),
      });
      consoleServer = await startConsole({
        port: o.console.port, token: randomBytes(32).toString("hex"), env: o.env,
        roster: () => slots.map((slot) => slot.rosterEntry()),
        startup: ({ id, generation, action }) => slots.find((slot) => slot.entry.id === id)?.startup(generation, action) ?? false,
        capabilities: (id) => slots.find((slot) => slot.entry.id === id)?.capabilities,
        agents: () => slots.flatMap((slot) => slot.readyAgent() ?? []),
      });
      o.log(`console: ${consoleServer.url}`);
    }
    // Validate even a pre-aborted nonconsole invocation, without opening resources.
    if (o.signal.aborted) {
      if (!o.console) for (const slot of slots) load(slot.entry.id);
      return;
    }
    for (const slot of slots) slot.schedule();
    o.log(`running ${ids.length} agent slot(s) on ${o.env}: ${ids.join(", ")}`);
    if (!o.console) {
      await Promise.race([Promise.all(slots.map((slot) => slot.pending)), abort]);
      if (!ended() && !opened) throw new Error(`no agents opened: ${slots.map((slot) => `${slot.entry.id}: ${message(slot.failure)}`).join("; ")}`);
    }
    if (!ended()) await abort;
  } finally {
    stop();
    o.signal.removeEventListener("abort", stop);
    await consoleServer?.close();
    // Stop admission everywhere before waiting on managers, slow openings or any
    // store close. An applying agent must not keep siblings listening at shutdown.
    await Promise.allSettled(slots.map((slot) => slot.closeStreams()));
    // Closing managers cancels only idle waits, never a running marketplace write.
    await Promise.allSettled(slots.flatMap((slot) => slot.capabilities ? [slot.capabilities.close()] : []));
    // Pending attempts own late results until cleanup finishes. Ready stores close
    // only after their event listeners; a rejected cleanup never permits a retry.
    await Promise.allSettled(slots.map((slot) => slot.pending));
    const failures = await Promise.allSettled(slots.map((slot) => slot.close()));
    const failed = failures.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }
}

export const hostArgs = (values: { unattended?: boolean }) => (values.unattended ? { unattended: true } : {});

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { help: { type: "boolean", short: "h" }, env: { type: "string", default: "production" }, "wallet-password-file": { type: "string" }, console: { type: "boolean", default: false }, "console-port": { type: "string", default: "7070" }, unattended: { type: "boolean", default: false } } });
  if (values.help) {
    process.stdout.write(`Usage: bun run agents [options]

Run only agents associated with the selected TaskFast environment.
  --env production|staging|development  Select production (default), staging or development
  --console                            Open the local browser console
  --console-port <port>                 Console port (default 7070)
  --unattended                          No person answers ask_operator: it answers itself at once (default off)
  --wallet-password-file <path>         Fallback for folders without their own unlock file
  --help, -h                           Show this help without opening agents

Production is real money. Mismatched agents are skipped, not retargeted.
`);
    return;
  }
  const file = values["wallet-password-file"];
  if (file !== undefined && !file) throw new Error("--wallet-password-file needs a path");
  const portText = values["console-port"];
  if (!/^\d+$/.test(portText)) throw new Error("--console-port must be a port number");
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--console-port must be a port number");
  const stop = new AbortController();
  process.once("SIGINT", () => stop.abort());
  process.once("SIGTERM", () => stop.abort());
  await runAgents({ agentsDir: "agents", env: taskfastEnv(values.env), ...(file === undefined ? {} : { walletPasswordFile: resolve(file) }), ...(values.console ? { console: { port } } : {}), ...hostArgs(values), signal: stop.signal, log: (line) => process.stdout.write(`${line}\n`) }).catch((error) => {
    // A wrong --env is a usage mistake, not a crash: print the fix, no stack.
    if (!(error instanceof NoMatchingAgents)) throw error;
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

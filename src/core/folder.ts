import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fchmodSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseEnv } from "node:util";
import type { Runtime } from "./types.js";

export const WALLET_PATH = ".taskfast/wallet.json";
export const PASSWORD_PATH = ".taskfast/wallet-password";
export const CREDENTIAL_FILES = ["GOOGLE_APPLICATION_CREDENTIALS", "ANTHROPIC_IDENTITY_TOKEN_FILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE"];

// TASKFAST_CONFIG locates the config, but the CLI resolves wallet paths from cwd.
export function agentDirectory(runtime: Pick<Runtime, "configPath">): string {
  const configDir = dirname(runtime.configPath);
  return basename(configDir) === ".taskfast" ? dirname(configDir) : configDir;
}

export function folderFile(o: { agentDir: string; path: string; resource: string }): string {
  if (o.agentDir.includes("\0") || o.path.includes("\0") || o.path === "~" || o.path.startsWith("~/")) throw new Error(`${o.resource} must refer to a file inside the agent folder`);
  // Normalization must not erase a linked component before we check it.
  if ([o.agentDir, o.path].some((path) => path.split(/[\\/]/).includes(".."))) throw new Error(`${o.resource} must refer to a file inside the agent folder without parent traversal`);
  const linked = (path: string): boolean => {
    try { return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false; }
    catch { throw new Error(`${o.resource} cannot be checked inside the agent folder`); }
  };
  const root = resolve(o.agentDir);
  if (linked(root)) throw new Error(`${o.resource} must not use a symlink agent folder`);
  const path = resolve(root, o.path);
  const local = relative(root, path);
  if (isAbsolute(local) || local === ".." || local.startsWith("../")) throw new Error(`${o.resource} must refer to a file inside the agent folder`);
  let component = root;
  for (const part of local.split("/")) {
    component = resolve(component, part);
    if (linked(component)) throw new Error(`${o.resource} must not use a symlink inside the agent folder`);
  }
  return path;
}

export function portableReference(o: { path: unknown; resource: string; wallet?: boolean }): string {
  const path = o.wallet && typeof o.path === "string" && o.path.startsWith("file:") ? o.path.slice(5) : o.path;
  if (typeof path !== "string" || !path.trim() || path.includes("\0") || isAbsolute(path) || path === "~" || path.startsWith("~/")) throw new Error(`${o.resource} must use a nonempty folder-relative path`);
  if (path.split(/[\\/]/).includes("..")) throw new Error(`${o.resource} must refer to a file inside the agent folder without parent traversal`);
  return path;
}

export function portableFile(o: { agentDir: string; path: unknown; resource: string; wallet?: boolean }): string {
  return folderFile({ agentDir: o.agentDir, resource: o.resource, path: portableReference(o) });
}

export function credentialSetting(o: { agentDir: string; name: string; value: string }): string {
  if (!CREDENTIAL_FILES.includes(o.name)) return o.value;
  return relative(resolve(o.agentDir), folderFile({ agentDir: o.agentDir, path: o.value, resource: o.name }));
}

export function providerSettings(agentDir: string): Record<string, string> {
  const path = folderFile({ agentDir, path: ".env", resource: "provider settings" });
  const settings: Record<string, string> = {};
  if (existsSync(path)) for (const [name, value] of Object.entries(parseEnv(readFileSync(path, "utf8")))) {
    if (typeof value === "string") {
      if (CREDENTIAL_FILES.includes(name)) portableFile({ agentDir, path: value, resource: name });
      settings[name] = value;
    }
  }
  return settings;
}

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function assertFlushable(path: string, label: string): void {
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  try { syncDirectory(path); }
  catch { throw new Error(`${label} cannot be opened to flush its changes; give its owner read permission, or run setup without --taskfast-skill`); }
}

export function writeFileAtomic(path: string, text: string, mode?: number): void {
  const found = lstatSync(path, { throwIfNoEntry: false });
  const final = mode ?? (found?.isFile() ? found.mode & 0o777 : 0o644);
  const directory = dirname(path);
  const temporary = join(directory, `.tmp-${randomUUID()}`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { writeFileSync(fd, text, "utf8"); fchmodSync(fd, final); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temporary, path);
    syncDirectory(directory);
  } finally { rmSync(temporary, { force: true }); }
}

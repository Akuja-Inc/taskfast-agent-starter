import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const CHUNK = 64 * 1024;
export const MAX_FILE_BYTES = (80 * 1024 * 1024 / 4) * 3;
const scratch = Buffer.allocUnsafe(CHUNK);

const refuse = (resource: string, name: string, error: unknown): Error => {
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "ELOOP" || code === "EMLINK") return new Error(`${resource} must not use a symlink inside the agent folder`);
  if (code === "EISDIR" || code === "ENXIO") return new Error(`${resource} destination is not a regular file: ${name}`);
  return error instanceof Error ? error : new Error(String(error));
};

function openRegular(path: string, flags: number, resource: string, name: string): number | null {
  let fd: number;
  try { fd = openSync(path, flags | FLAGS, 0o600); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !(flags & constants.O_CREAT)) return null;
    throw refuse(resource, name, error);
  }
  try {
    const found = fstatSync(fd);
    if (!found.isFile()) throw new Error(`${resource} destination is not a regular file: ${name}`);
    if (found.nlink !== 1) throw new Error(`${resource} destination has other hard links: ${name}`);
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  return fd;
}

export function ensureDirectory(agentDir: string, directory: string, resource: string): void {
  const root = resolve(agentDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  let current = root;
  for (const segment of relative(root, resolve(directory)).split(sep).filter(Boolean)) {
    current = resolve(current, segment);
    try { mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const found = lstatSync(current);
    if (found.isSymbolicLink()) throw new Error(`${resource} must not use a symlink inside the agent folder`);
    if (!found.isDirectory()) throw new Error(`${resource} must not use a file where a folder belongs`);
  }
}

export function readRegularFile(path: string, resource: string, name: string, max = MAX_FILE_BYTES): Buffer | null {
  const fd = openRegular(path, constants.O_RDONLY, resource, name);
  if (fd === null) return null;
  try {
    const size = fstatSync(fd).size;
    if (size > max) throw new Error(`${resource} file is larger than ${max} bytes: ${name}`);
    const bytes = Buffer.alloc(size);
    let done = 0;
    while (done < bytes.length) {
      const read = readSync(fd, bytes, done, bytes.length - done, done);
      if (read === 0) break;
      done += read;
    }
    return done === bytes.length ? bytes : bytes.subarray(0, done);
  } finally { closeSync(fd); }
}

function holds(fd: number, bytes: Buffer): boolean {
  for (let at = 0; at < bytes.length; at += CHUNK) {
    const want = Math.min(CHUNK, bytes.length - at);
    if (readSync(fd, scratch, 0, want, at) !== want || !scratch.subarray(0, want).equals(bytes.subarray(at, at + want))) return false;
  }
  return readSync(fd, scratch, 0, 1, bytes.length) === 0;
}

function reusable(path: string, bytes: Buffer, resource: string, name: string): boolean {
  const fd = openRegular(path, constants.O_RDONLY, resource, name);
  if (fd === null) return false;
  try {
    const found = fstatSync(fd);
    return (found.mode & 0o077) === 0 && found.size === bytes.length && holds(fd, bytes);
  } finally { closeSync(fd); }
}

export function syncRegularFile(path: string, bytes: Buffer, resource: string, name: string): "unchanged" | "written" {
  if (reusable(path, bytes, resource, name)) return "unchanged";
  const fd = openRegular(path, constants.O_RDWR | constants.O_CREAT, resource, name)!;
  try {
    const found = fstatSync(fd);
    const unchanged = found.size === bytes.length && holds(fd, bytes);
    if ((found.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    if (!unchanged) {
      ftruncateSync(fd, 0);
      for (let done = 0; done < bytes.length;) done += writeSync(fd, bytes, done, bytes.length - done, done);
    }
    return unchanged ? "unchanged" : "written";
  } finally { closeSync(fd); }
}

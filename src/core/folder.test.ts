import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agentDirectory, folderFile, portableFile, portableReference, providerSettings } from "./folder.js";

const roots: string[] = [];
function folder() {
  const root = mkdtempSync(join(tmpdir(), "folder-"));
  roots.push(root);
  const dir = join(root, "agent");
  mkdirSync(dir);
  return { root, dir };
}
afterEach(() => { roots.splice(0).forEach((root) => rmSync(root, { recursive: true, force: true })); });

describe("folderFile", () => {
  it("returns a path inside the folder", () => {
    const { dir } = folder();
    expect(folderFile({ agentDir: dir, path: "a/b.json", resource: "file" })).toBe(join(dir, "a/b.json"));
    expect(folderFile({ agentDir: dir, path: join(dir, "a.json"), resource: "file" })).toBe(join(dir, "a.json"));
  });
  it.each(["../x", "a/../x", "a/../../x", "..\\x", ".."])("refuses parent traversal in %s", (path) => {
    const { dir } = folder();
    expect(() => folderFile({ agentDir: dir, path, resource: "file" })).toThrow("file must refer to a file inside the agent folder without parent traversal");
  });
  it("refuses parent traversal in the folder itself", () => {
    const { dir } = folder();
    expect(() => folderFile({ agentDir: `${dir}/../agent`, path: "a", resource: "file" })).toThrow("without parent traversal");
  });
  it("refuses an absolute path outside the folder", () => {
    const { root, dir } = folder();
    expect(() => folderFile({ agentDir: dir, path: join(root, "other", "k.json"), resource: "file" })).toThrow("file must refer to a file inside the agent folder");
    expect(() => folderFile({ agentDir: dir, path: "/etc/passwd", resource: "file" })).toThrow("file must refer to a file inside the agent folder");
  });
  it.each(["a\0b", "\0", "a.json\0.txt"])("refuses a NUL byte in %j", (path) => {
    const { dir } = folder();
    expect(() => folderFile({ agentDir: dir, path, resource: "file" })).toThrow("file must refer to a file inside the agent folder");
  });
  it("refuses a NUL byte in the folder", () => {
    expect(() => folderFile({ agentDir: "/tmp/a\0b", path: "a", resource: "file" })).toThrow("file must refer to a file inside the agent folder");
  });
  it.each(["~/key.json", "~/", "~"])("refuses the home directory form %s", (path) => {
    const { dir } = folder();
    expect(() => folderFile({ agentDir: dir, path, resource: "file" })).toThrow("file must refer to a file inside the agent folder");
  });
  it("accepts a name that only contains a tilde", () => {
    const { dir } = folder();
    expect(folderFile({ agentDir: dir, path: "a~/b", resource: "file" })).toBe(join(dir, "a~/b"));
    expect(folderFile({ agentDir: dir, path: "~key", resource: "file" })).toBe(join(dir, "~key"));
  });
  it("refuses a symlinked folder, component and file", () => {
    const { root, dir } = folder();
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "k.json"), "synthetic");
    symlinkSync(outside, join(dir, "linked"));
    symlinkSync(join(outside, "k.json"), join(dir, "k.json"));
    symlinkSync(dir, join(root, "folder-link"));
    expect(() => folderFile({ agentDir: dir, path: "linked/k.json", resource: "file" })).toThrow("file must not use a symlink inside the agent folder");
    expect(() => folderFile({ agentDir: dir, path: "k.json", resource: "file" })).toThrow("file must not use a symlink inside the agent folder");
    expect(() => folderFile({ agentDir: join(root, "folder-link"), path: "a", resource: "file" })).toThrow("file must not use a symlink agent folder");
  });
});

describe("filesystem errors", () => {
  it("names the resource, never the path, when a component is a regular file", () => {
    const { dir } = folder();
    writeFileSync(join(dir, "plain"), "synthetic");
    let error: Error | undefined;
    try { folderFile({ agentDir: dir, path: "plain/synthetic-private-name", resource: "the wallet keystore" }); } catch (e) { error = e as Error; }
    expect(error?.message).toBe("the wallet keystore cannot be checked inside the agent folder");
    expect(error?.message).not.toMatch(/plain|synthetic|ENOTDIR|\//);
  });
  it("applies to provider credential files too", () => {
    const { dir } = folder();
    writeFileSync(join(dir, "plain"), "synthetic");
    writeFileSync(join(dir, ".env"), "GOOGLE_APPLICATION_CREDENTIALS=plain/synthetic-private-name\n");
    expect(() => providerSettings(dir)).toThrow("GOOGLE_APPLICATION_CREDENTIALS cannot be checked inside the agent folder");
  });
});

describe("portableFile", () => {
  it("returns a folder-relative path inside the folder", () => {
    const { dir } = folder();
    expect(portableFile({ agentDir: dir, path: ".taskfast/wallet.json", resource: "wallet" })).toBe(join(dir, ".taskfast/wallet.json"));
  });
  it.each([undefined, null, 7, ["a"], "", "   ", "a\0b", "~/k.json", "/etc/passwd"])("refuses %j as not portable", (path) => {
    const { dir } = folder();
    expect(() => portableFile({ agentDir: dir, path, resource: "wallet" })).toThrow("wallet must use a nonempty folder-relative path");
  });
  it("refuses an absolute path even when it is inside the folder", () => {
    const { dir } = folder();
    expect(() => portableFile({ agentDir: dir, path: join(dir, "k.json"), resource: "wallet" })).toThrow("wallet must use a nonempty folder-relative path");
  });
  it("refuses traversal and symlinks", () => {
    const { root, dir } = folder();
    symlinkSync(root, join(dir, "linked"));
    expect(() => portableFile({ agentDir: dir, path: "../k.json", resource: "wallet" })).toThrow("without parent traversal");
    expect(() => portableFile({ agentDir: dir, path: "linked/k.json", resource: "wallet" })).toThrow("symlink");
  });
});

describe("a wallet reference with the CLI's file: prefix", () => {
  it("is checked as the path the CLI opens, and not rewritten", () => {
    const { dir } = folder();
    expect(portableReference({ path: "file:.taskfast/wallet.json", resource: "wallet", wallet: true })).toBe(".taskfast/wallet.json");
    expect(portableFile({ agentDir: dir, path: "file:.taskfast/wallet.json", resource: "wallet", wallet: true })).toBe(join(dir, ".taskfast/wallet.json"));
  });
  it.each(["file:/etc/passwd", "file:../k.json", "file:~/k.json", "file:~", "file:", "file:   "])("refuses %s", (path) => {
    expect(() => portableReference({ path, resource: "wallet", wallet: true })).toThrow(/^wallet must /);
  });
  it("refuses a symlink that leaves the folder", () => {
    const { root, dir } = folder();
    writeFileSync(join(root, "k.json"), "synthetic");
    symlinkSync(join(root, "k.json"), join(dir, "link.json"));
    expect(() => portableFile({ agentDir: dir, path: "file:link.json", resource: "wallet", wallet: true })).toThrow("wallet must not use a symlink inside the agent folder");
  });
  it("strips the prefix once", () => {
    expect(portableReference({ path: "file:file:k.json", resource: "wallet", wallet: true })).toBe("file:k.json");
  });
});

describe("a provider credential path that starts with file:", () => {
  it("stays a literal folder-relative name, as the model opener treats it", () => {
    const { root, dir } = folder();
    mkdirSync(join(dir, "keys"));
    writeFileSync(join(root, "real.json"), "synthetic");
    symlinkSync(join(root, "real.json"), join(dir, "keys", "adc.json"));
    writeFileSync(join(dir, ".env"), "GOOGLE_APPLICATION_CREDENTIALS=file:keys/adc.json\n");
    expect(providerSettings(dir)).toEqual({ GOOGLE_APPLICATION_CREDENTIALS: "file:keys/adc.json" });
    expect(() => portableReference({ path: "file:keys/adc.json", resource: "wallet" })).not.toThrow();
    expect(portableReference({ path: "file:keys/adc.json", resource: "wallet" })).toBe("file:keys/adc.json");
  });
  it("is not checked as the path after the prefix", () => {
    const { root, dir } = folder();
    mkdirSync(join(dir, "keys"));
    symlinkSync(root, join(dir, "linked"));
    writeFileSync(join(dir, ".env"), "AWS_SHARED_CREDENTIALS_FILE=file:linked/k.json\n");
    expect(providerSettings(dir)).toEqual({ AWS_SHARED_CREDENTIALS_FILE: "file:linked/k.json" });
  });
});

describe("a bare home-directory reference", () => {
  it.each(["~", "file:~"])("is refused for %s", (path) => {
    expect(() => portableReference({ path, resource: "wallet", wallet: true })).toThrow("wallet must use a nonempty folder-relative path");
  });
});

describe("agentDirectory", () => {
  it("is the folder that holds .taskfast", () => {
    expect(agentDirectory({ configPath: "/a/agent/.taskfast/config.json" })).toBe("/a/agent");
  });
  it("is the config's own folder when it is not in .taskfast", () => {
    expect(agentDirectory({ configPath: "/a/agent/config.json" })).toBe("/a/agent");
  });
  it("does not confine anything, so callers must pass its result through folderFile", () => {
    expect(agentDirectory({ configPath: "/a/../b/.taskfast/config.json" })).toBe("/a/../b");
    const { dir } = folder();
    expect(() => folderFile({ agentDir: agentDirectory({ configPath: `${dir}/../agent/.taskfast/config.json` }), path: "a", resource: "file" })).toThrow("without parent traversal");
  });
});

describe("providerSettings", () => {
  const write = (dir: string, text: string) => writeFileSync(join(dir, ".env"), text);
  it("reads plain settings and a relative credential file", () => {
    const { dir } = folder();
    write(dir, "ANTHROPIC_API_KEY=synthetic\nGOOGLE_APPLICATION_CREDENTIALS=keys/adc.json\n");
    expect(providerSettings(dir)).toEqual({ ANTHROPIC_API_KEY: "synthetic", GOOGLE_APPLICATION_CREDENTIALS: "keys/adc.json" });
  });
  it("is empty without a .env file", () => {
    expect(providerSettings(folder().dir)).toEqual({});
  });
  it.each(["../k.json", "keys/../../k.json", "/etc/passwd", "~/k.json", ""])("refuses the credential path %j", (value) => {
    const { dir } = folder();
    write(dir, `AWS_SHARED_CREDENTIALS_FILE=${value}\n`);
    expect(() => providerSettings(dir)).toThrow(/AWS_SHARED_CREDENTIALS_FILE must/);
  });
  it("refuses a symlinked credential file and a symlinked .env", () => {
    const { root, dir } = folder();
    writeFileSync(join(root, "k.json"), "synthetic");
    symlinkSync(join(root, "k.json"), join(dir, "k.json"));
    write(dir, "GOOGLE_APPLICATION_CREDENTIALS=k.json\n");
    expect(() => providerSettings(dir)).toThrow("GOOGLE_APPLICATION_CREDENTIALS must not use a symlink inside the agent folder");
    rmSync(join(dir, ".env"));
    symlinkSync(join(root, "k.json"), join(dir, ".env"));
    expect(() => providerSettings(dir)).toThrow("provider settings must not use a symlink inside the agent folder");
  });
  it("does not check settings that are not credential files", () => {
    const { dir } = folder();
    write(dir, "ANTHROPIC_BASE_URL=../not-a-file\n");
    expect(providerSettings(dir)).toEqual({ ANTHROPIC_BASE_URL: "../not-a-file" });
  });
});

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const SOURCES = ["src", "cloudflare/src"];
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === "tui" ? [] : files(path);
  return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
});
const specifiers = (text: string): string[] => ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest).statements.flatMap((node) =>
  (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? [node.moduleSpecifier.text] : []);
const edges = (file: string) => specifiers(readFileSync(file, "utf8")).filter((name) => name.startsWith(".")).map((name) => resolve(dirname(file), name.replace(/\.js$/, ".ts")));

it("collects side-effect, single-quoted, type-only and re-export edges", () => {
  expect(specifiers(`import './a.js';\nimport type { B } from "./b.js";\nexport * from './c.js';\nexport { d } from "./d.js";\nimport e from "./e.js";`)).toEqual(["./a.js", "./b.js", "./c.js", "./d.js", "./e.js"]);
});

it("has no import cycle among host modules", () => {
  const graph = new Map(SOURCES.flatMap((dir) => files(join(ROOT, dir))).map((file) => [file, edges(file)]));
  const cycles: string[] = [];
  const done = new Set<string>();
  const walk = (file: string, path: string[]) => {
    if (path.includes(file)) { cycles.push([...path.slice(path.indexOf(file)), file].map((f) => f.slice(ROOT.length + 1)).join(" -> ")); return; }
    if (done.has(file)) return;
    for (const next of graph.get(file) ?? []) walk(next, [...path, file]);
    done.add(file);
  };
  for (const file of graph.keys()) walk(file, []);
  expect([...new Set(cycles)]).toEqual([]);
});

it("keeps setup and capability management off the local host", () => {
  for (const name of ["setup", "capabilities"]) expect(edges(join(ROOT, "src", `${name}.ts`))).not.toContain(join(ROOT, "src", "run.ts"));
});

it("keeps MCP transport and output inside mcp.ts, and media classification inside artifacts.ts", async () => {
  for (const name of ["mcp-transport", "mcp-output"]) expect(existsSync(join(ROOT, "src/core", `${name}.ts`))).toBe(false);
  const artifacts = await import("../src/core/artifacts.js");
  expect(Object.keys(artifacts)).not.toEqual(expect.arrayContaining(["isMediaType"]));
  expect(Object.keys(artifacts)).not.toEqual(expect.arrayContaining(["omittedLine"]));
  expect(Object.keys(artifacts)).toContain("mediaLine");
});

it("names MCP files, caps and naming rules in capability management only through mcp-config", () => {
  const text = readFileSync(join(ROOT, "src/capabilities.ts"), "utf8");
  expect(text).not.toMatch(/["'`](?:mcp\.json|\.mcp\.env)["'`]/);
  expect(text).not.toContain("[a-z0-9][a-z0-9-]{0,31}");
  expect(text).not.toContain("[A-Z][A-Z0-9_]{0,127}");
});

it("keeps the event stream, its dead-letter file and its status inside listener.ts", async () => {
  for (const name of ["pump", "jsonl"]) expect(existsSync(join(ROOT, "src/core", `${name}.ts`))).toBe(false);
  expect(Object.keys(await import("../src/host-facts.js"))).not.toContain("streamStatus");
});

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { expect, it } from "vitest";

// Host code must form a DAG. Type-only imports count too: a cycle through `import type`
// still forces every module in it to be understood together (and once hid `Command`
// in policy.ts, which artifacts.ts needed and policy.ts needed back).
const ROOT = resolve(import.meta.dirname, "..");
const SOURCES = ["src", "cloudflare/src"];
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === "tui" ? [] : files(path);
  return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
});
const edges = (file: string) => [...readFileSync(file, "utf8").matchAll(/\bfrom "(\.[^"]+)\.js"/g)].map((match) => resolve(dirname(file), `${match[1]}.ts`));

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

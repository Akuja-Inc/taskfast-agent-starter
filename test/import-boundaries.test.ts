import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const TUI = join(ROOT, "src", "tui");
const TUI_MAY_RUN = ["console-live", "console-markdown", "console-projection", "console-session", "console-drafts", "console-protocol"].map((name) => join(ROOT, "src", `${name}.ts`));

const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(path);
  return /\.tsx?$/.test(entry.name) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.tsx") ? [path] : [];
});
type Edge = { from: string; specifier: string; to?: string; typeOnly: boolean };
function edges(file: string, text = readFileSync(file, "utf8")): Edge[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  return source.statements.flatMap((node): Edge[] => {
    const specifier = (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : undefined;
    if (!specifier) return [];
    const typeOnly = ts.isImportDeclaration(node)
      ? !!node.importClause && (node.importClause.isTypeOnly || (!node.importClause.name && !!node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings) && node.importClause.namedBindings.elements.every((item) => item.isTypeOnly)))
      : ts.isExportDeclaration(node) && node.isTypeOnly;
    return [{ from: file, specifier, to: specifier.startsWith(".") ? resolve(dirname(file), specifier.replace(/\.js$/, ".ts")) : undefined, typeOnly }];
  });
}
const rel = (path: string) => path.slice(ROOT.length + 1);

it("never lets host code import the terminal UI", () => {
  const offenders = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "cloudflare", "src"))].filter((file) => !file.startsWith(TUI + "/"))
    .flatMap((file) => edges(file)).filter((edge) => edge.to?.startsWith(TUI + "/")).map((edge) => rel(edge.from));
  expect(offenders).toEqual([]);
});

it("lets the terminal UI run only the named zero-import host modules", () => {
  const outside = walk(TUI).flatMap((file) => edges(file)).filter((edge) => edge.to !== undefined && !edge.to.startsWith(TUI + "/") && !edge.typeOnly);
  expect(outside.filter((edge) => !TUI_MAY_RUN.includes(edge.to!)).map((edge) => `${rel(edge.from)} -> ${rel(edge.to!)}`)).toEqual([]);
});

it("keeps every module the terminal UI may run free of runtime imports", () => {
  for (const module of TUI_MAY_RUN) {
    expect(() => readFileSync(module), rel(module)).not.toThrow();
    expect(edges(module).filter((edge) => !edge.typeOnly).map((edge) => edge.specifier), rel(module)).toEqual([]);
  }
});

it("counts built-in and package imports as runtime imports of a zero-import module", () => {
  const probe = edges(join(ROOT, "src", "console-live.ts"), 'import "node:fs";\nimport { x } from "some-package";\nimport type { T } from "pkg";');
  expect(probe.filter((edge) => !edge.typeOnly).map((edge) => edge.specifier)).toEqual(["node:fs", "some-package"]);
});

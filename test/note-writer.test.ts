import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const LIST = join(ROOT, "src/core/conversation-list.ts");
const WRITER = "src/core/needs-you.ts";
const MUTATORS = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill"]);
// Compiled with the host and never written to disk: one line for each way of writing a note that must be found.
const FIXTURE = "src/core/note-writer-fixture.ts";
const FIXTURE_TEXT = `import type { ConversationRow, Needs } from "./conversation-list.js";
export function writes(entry: ConversationRow, note: Needs) {
  Object.assign(entry, { needs: note });
  const alias = entry.needs!; alias.text = "";
  const row: ConversationRow = { kind: "job", title: "", createdAt: "", activityAt: "", needs: note };
  return row;
}
`;

// The type checker names the property behind each write, so a write through another name is found too.
it("needs (AGENTS.md, needs-you.ts is the only writer of a note): no other host module writes a note or its fields", () => {
  const config = ts.getParsedCommandLineOfConfigFile(join(ROOT, "tsconfig.build.json"), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })!;
  const host = ts.createCompilerHost(config.options, true);
  const fixture = join(ROOT, FIXTURE);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (name) => name === fixture || fileExists.call(host, name);
  host.readFile = (name) => (name === fixture ? FIXTURE_TEXT : readFile.call(host, name));
  host.getSourceFile = (name, version, ...rest) => (name === fixture ? ts.createSourceFile(name, FIXTURE_TEXT, version, true) : getSourceFile.call(host, name, version, ...rest));
  const program = ts.createProgram([...config.fileNames, fixture], config.options, host);
  const checker = program.getTypeChecker();
  // The declarations that are a note: a row's `needs`, and every field of Needs and HeldFact.
  const fields = new Set<ts.Node>();
  const rows = new Set<ts.Node>();
  const collect = (node: ts.Node, into: Set<ts.Node>, only?: string) => {
    if (ts.isPropertySignature(node) && (!only || node.name.getText() === only)) into.add(node);
    ts.forEachChild(node, (child) => collect(child, into, only));
  };
  for (const statement of program.getSourceFile(LIST)!.statements) {
    if (!ts.isTypeAliasDeclaration(statement)) continue;
    if (statement.name.text === "Needs" || statement.name.text === "HeldFact") collect(statement, fields);
    if (statement.name.text === "ConversationRow") collect(statement, rows, "needs");
  }
  expect([fields.size > 5, rows.size]).toEqual([true, 1]);

  const declared = (symbol: ts.Symbol | undefined, set: Set<ts.Node>) => !!symbol?.declarations?.some((node) => set.has(node));
  const property = (node: ts.Expression) => (ts.isPropertyAccessExpression(node) ? checker.getSymbolAtLocation(node.name)
    : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? checker.getTypeAtLocation(node.expression).getNonNullableType().getProperty(node.argumentExpression.text) : undefined);
  // A write to `target` is a write to a note when a step on the way to it, or the value itself, is part of one.
  const touches = (target: ts.Expression): boolean => {
    for (let node = target; ; ) {
      const symbol = property(node);
      if (declared(symbol, fields) || declared(symbol, rows)) return true;
      if (checker.getTypeAtLocation(node).getNonNullableType().getProperties().some((field) => declared(field, fields))) return true;
      if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) || ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node)) node = node.expression;
      else return false;
    }
  };
  const writes: string[] = [];
  const visit = (node: ts.Node) => {
    let target: ts.Expression | undefined;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && !ts.isIdentifier(node.left)) target = node.left;
    else if (ts.isDeleteExpression(node)) target = node.expression;
    else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.expression.getText() === "Object.assign") {
        const [into, ...from] = node.arguments;
        // Assigning a row a `needs` writes its note, though the row itself is not part of one.
        if (declared(checker.getTypeAtLocation(into!).getNonNullableType().getProperty("needs"), rows) && from.some((source) => checker.getTypeAtLocation(source).getProperty("needs"))) writes.push(at(node));
        else if (touches(into!)) target = into;
      } else if (MUTATORS.has(node.expression.name.text)) target = node.expression.expression;
    } else if (ts.isObjectLiteralExpression(node) && node.properties.some((entry) => entry.name?.getText() === "needs") && declared(checker.getContextualType(node)?.getNonNullableType().getProperty("needs"), rows)) {
      // A whole row built with a note.
      writes.push(at(node));
    }
    if (target && touches(target)) writes.push(at(node));
    ts.forEachChild(node, visit);
  };
  const at = (node: ts.Node) => {
    const source = node.getSourceFile();
    return `${relative(ROOT, source.fileName)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().split("\n")[0]}`;
  };
  for (const source of program.getSourceFiles()) if (source.fileName.startsWith(join(ROOT, "src/")) && !source.isDeclarationFile) visit(source);
  expect(writes.filter((write) => !write.startsWith(WRITER) && !write.startsWith(FIXTURE))).toEqual([]);
  expect(writes.filter((write) => write.startsWith(FIXTURE)).map((write) => write.split(" ")[0])).toEqual([3, 4, 5].map((line) => `${FIXTURE}:${line}`));
  // The search does find writes: the module's own.
  expect(writes.length).toBeGreaterThan(5);
}, 60_000);

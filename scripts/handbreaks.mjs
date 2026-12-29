// Temporary: breaks one guard at a time, runs the tests that should notice, and restores the file.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const fee = "test/fee-retry.test.ts";
const stall = `setTimeout(() => process.stdout.write('{"ok":true,"data":{}}'), 60000);`;
const sort = (order) => `if (tool === "task_bids" && result.outcome === "ok") (result.data as { bids: { price: string }[] }).bids.sort((a, b) => ${order});\n        `;
const breaks = [
  { name: "none", tests: [fee, "src/core/tools.test.ts"], pass: true },
  { name: "child exits at once, no timeout", file: fee, from: stall, to: "process.exit(0);" },
  { name: "child starts 2250 ms late", file: fee, from: 'record("sent");', to: 'setTimeout(() => record("sent"), 2250);', pass: true },
  { name: "settlement dropped", file: "src/core/policy.ts", from: "await settleWith(outcome, { ...kept", to: 'if (Number("0")) await settleWith(outcome, { ...kept' },
  { name: "model never invokes the tool again", file: fee, from: '[fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" }), ', to: '[...(requests.length > 2 ? [] : [fauxAssistantMessage([fauxToolCall(name, input)], { stopReason: "toolUse" })]), ', also: ["async function open({ command, dir }", "async function open({ command, dir, requests }"] },
  { name: "killed child read as failed", file: "src/core/cli.ts", from: "resolve(uploadNotSent(commandArgs, result) ?", to: 'resolve(child.killed ? { ...result, outcome: "failed" } : uploadNotSent(commandArgs, result) ?' },
  { name: "extra task bids read before dispatch", file: "src/core/policy.ts", from: "let result: CliResult;\n      try { result = await command(o.runtime, dispatchArgs", to: 'if (tool === "task_retry_fee") await command(o.runtime, ["task", "bids", "--limit=100", "--", input.task_id as string]);\n      let result: CliResult;\n      try { result = await command(o.runtime, dispatchArgs' },
  { name: "Container config changed", file: "cloudflare/src/container.ts", from: "config: secrets.config,", to: 'config: secrets.config + " ",' },
  { name: "Container gains a file", file: "cloudflare/src/container.ts", from: "...(files ? { files } : {})", to: 'files: files ?? [{ path: ".pi-state/artifacts/a/0/x.txt", base64: "" }]' },
  { name: "task_bids read sorted cheapest first", file: "src/core/policy.ts", from: "return result.outcome === \"ok\" ? result.data ?? null", to: sort("Number(a.price) - Number(b.price)") + 'return result.outcome === "ok" ? result.data ?? null', tests: ["src/core/tools.test.ts"] },
  { name: "task_bids read sorted dearest first", file: "src/core/policy.ts", from: "return result.outcome === \"ok\" ? result.data ?? null", to: sort("Number(b.price) - Number(a.price)") + 'return result.outcome === "ok" ? result.data ?? null', tests: ["src/core/tools.test.ts"] },
];

let wrong = 0;
for (const b of breaks.filter((b) => b.name === "settlement dropped")) {
  const before = b.file && readFileSync(b.file, "utf8");
  if (b.file) {
    let after = before;
    for (const [from, to] of [[b.from, b.to], ...(b.also ? [b.also] : [])]) {
      if (!after.includes(from)) throw new Error(`${b.name}: not found: ${from}`);
      after = after.replace(from, () => to);
    }
    writeFileSync(b.file, after);
  }
  const run = spawnSync("node_modules/.bin/vitest", ["run", ...(b.tests ?? [fee])], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" } });
  if (b.file) writeFileSync(b.file, before);
  const passed = run.status === 0;
  const ok = passed === Boolean(b.pass);
  if (!ok) wrong++;
  console.log(`\n=== ${ok ? "AS EXPECTED" : "WRONG"}: ${b.name}: tests ${passed ? "passed" : "failed"}`);
  const lines = `${run.stdout}\n${run.stderr}`.split("\n").filter((line) => /^\s*(FAIL|×)|AssertionError|Error:|^\s*❯ (test|src)\/\S+:\d+|^\s*Tests\s+\d/.test(line));
  console.log(lines.slice(0, 40).join("\n"));
}
console.log(`\n1 run, ${wrong} unexpected`);
process.exit(wrong ? 1 : 0);

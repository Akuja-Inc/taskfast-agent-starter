// External CLI boundary for the archive test. Every credential is synthetic.
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const args = process.argv.slice(2);
const is = (...expected) => JSON.stringify(args) === JSON.stringify(expected);
function refuse(reason) {
  appendFileSync(`${process.argv[1]}.unexpected`, JSON.stringify({ reason, args }) + "\n");
  throw new Error(reason);
}
function read(path, parse = (text) => text) {
  try { return parse(readFileSync(path, "utf8")); }
  catch { refuse("unreadable or malformed input"); }
}
const names = Object.keys(process.env).sort();
if (names.join(",") !== "HOME,PATH,TASKFAST_CONFIG" || process.cwd() !== dirname(dirname(process.env.TASKFAST_CONFIG))) refuse("invalid CLI isolation");
const config = read(process.env.TASKFAST_CONFIG, JSON.parse);
if (config?.api_key !== "synthetic-marketplace-key") refuse("wrong agent credentials");
const record = (command) => appendFileSync(".taskfast/commands.jsonl", JSON.stringify({ command, cwd: process.cwd(), names }) + "\n");
if (is("--version")) {
  record("version");
  process.stdout.write("taskfast 2.1.0\n");
  process.exit(0);
}
if (is("artifact", "download", "--help")) process.exit(1);
if (is("events", "stream", "--ack-stdin", "--env", "local")) {
  record("events");
  process.stdin.on("data", (chunk) => refuse(`unexpected ACK ${chunk}`));
  await new Promise((resolve) => process.once("SIGTERM", resolve));
  process.exit(0);
}
const command = args[2];
const password = resolve(".taskfast/wallet-password");
let data;
if (is("--env", "local", "me")) data = { profile: { id: config.agent_id } };
else if (is("--env", "local", "platform", "config")) data = { config: { submission_fee: "3.00" } };
else if (is("--env", "local", "task", "list", "--kind=posted", "--limit=100")) data = { kind: "posted", tasks: [], meta: { has_more: false, total_count: 0 } };
else if (is("--env", "local", "wallet", "balance") || is("--env", "local", "post", "--title=Edit the portable guide", "--description=Copy edit two lines", "--budget=5.00", "--pickup-deadline-hours=24", "--yes", `--wallet-password-file=${password}`)) {
  if (config.keystore_path !== ".taskfast/wallet.json") refuse("wallet reference is not portable");
  const wallet = read(config.keystore_path, JSON.parse);
  if (wallet?.encrypted !== "synthetic ciphertext") refuse("wrong wallet");
  if (command === "post") {
    if (read(password) !== "synthetic unlock\n") refuse("wrong unlock file");
    data = { accepted: true };
  } else data = { balance: "12.00" };
} else refuse("unexpected command");
record(command);
process.stdout.write(JSON.stringify({ ok: true, data }));

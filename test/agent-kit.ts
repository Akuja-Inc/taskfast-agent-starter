import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { onTestFinished, TestRunner, type RunnerTask } from "vitest";
import { openMarketplaceAgent, type AgentOptions, type MarketplaceAgent } from "../src/core/agent.js";
import type { CliResult, Command } from "../src/core/cli.js";
import { parseAgentSpec } from "../src/core/spec.js";
import type { AgentSpec, Runtime } from "../src/core/types.js";
import { example } from "./example.js";

// One request the fake CLI answers, matched on its whole argv.
export type Reply = [args: string[], answer: () => CliResult | Promise<CliResult>];
const me: Reply = [["me"], () => ({ outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } })];

// Answers the listed requests, and `me` unless it is listed, for this runtime with no files. It refuses and records
// any other request.
export function strictCli(runtime: Runtime, replies: Reply[] = []) {
  const unexpected: unknown[] = [];
  const command: Command = async (rt, args, files) => {
    const reply = [...replies, me].find(([argv]) => isDeepStrictEqual([rt, args, files], [runtime, argv, undefined]));
    if (reply) return reply[1]();
    unexpected.push({ runtime: rt, args, files: files?.map((file) => file.path) });
    return { outcome: "failed", error: "unexpected CLI request" };
  };
  return { command, unexpected };
}

// Opens an agent on a real store with a scripted model and the strict CLI. When the test ends, the kit closes the agent
// and fails the test for any unexpected request, because a catch in the code under test can hide a thrown error.
// Pass `dir` of an earlier kit to reopen its store. The kit that made the folder removes it.
export async function openAgentKit(options: {
  dir?: string; faux?: ReturnType<typeof fauxProvider>; spec?: Partial<AgentSpec>; replies?: Reply[];
} & Pick<AgentOptions, "log" | "recoverEveryMs"> = {}) {
  // Vitest has one current-test pointer, and `onTestFinished` follows it. Under concurrency it names a sibling or
  // nothing. Two tests only run together below a `concurrent` task, so the whole parent chain is checked.
  const current = TestRunner.getCurrentTest();
  let refused = !current;
  for (let task: RunnerTask | undefined = current; task; task = task.suite) refused ||= !!task.concurrent;
  if (refused) throw new Error("openAgentKit refuses a concurrent test, and a call outside a test: Vitest can give its teardown to another test.");
  const { faux = fauxProvider({ models: [{ id: "test" }] }), spec, replies, dir = mkdtempSync(join(tmpdir(), "agent-kit-")), ...rest } = options;
  const runtime: Runtime = { env: "staging", configPath: join(dir, "config.json") };
  const cli = strictCli(runtime, replies);
  // The teardown holds the promise, not the handle: a body can fail while the agent is still opening.
  let opening: Promise<MarketplaceAgent> | undefined;
  onTestFinished(async () => {
    // A failed open closes itself and reaches the caller, so only an agent is left to close here.
    try { await opening?.then((agent) => agent.close(), () => {}); }
    finally {
      if (!options.dir) rmSync(dir, { recursive: true, force: true });
      if (cli.unexpected.length) throw new Error(`unexpected CLI requests: ${JSON.stringify(cli.unexpected)}`);
    }
  });
  const models = createModels();
  models.setProvider(faux.provider);
  opening = openMarketplaceAgent({
    ...rest, storePath: join(dir, "state.sqlite"), runtime, models, command: cli.command,
    spec: { ...parseAgentSpec(example("brisk-poster")), model: `faux:${faux.getModel().id}`, ...spec },
  });
  return { agent: await opening, dir, faux };
}

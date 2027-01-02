import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { TestContext } from "vitest";
import { openMarketplaceAgent, type AgentOptions, type MarketplaceAgent } from "../src/core/agent.js";
import type { ResolvedFile } from "../src/core/artifacts.js";
import type { CliResult, Command } from "../src/core/cli.js";
import { parseAgentSpec } from "../src/core/spec.js";
import type { AgentSpec, Runtime } from "../src/core/types.js";
import { example } from "./example.js";

// One request the fake CLI answers, matched on its whole argv and on the path and bytes of each file sent with it. A
// reply that lists no files matches only a request without files.
export type Reply = [args: string[], answer: () => CliResult | Promise<CliResult>, files?: ResolvedFile[]];
const me: Reply = [["me"], () => ({ outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } })];

// Answers the listed requests for this runtime. It refuses and records any other request. With `answersMe` it also
// answers the `me` that an agent sends when it opens, unless `me` is listed. A fake that serves only a host turns it off.
export function strictCli(runtime: Runtime, replies: Reply[] = [], { answersMe = true } = {}) {
  const unexpected: unknown[] = [];
  const command: Command = async (rt, args, files) => {
    const answers = !answersMe || replies.some(([argv]) => isDeepStrictEqual(argv, ["me"])) ? replies : [...replies, me];
    const reply = answers.find(([argv, , sent]) => isDeepStrictEqual([rt, args, files], [runtime, argv, sent]));
    if (reply) return reply[1]();
    const listed = replies.flatMap(([argv, , sent]) => isDeepStrictEqual([rt, args], [runtime, argv]) ? sent ?? [] : []);
    unexpected.push({ runtime: rt, args, files: files?.map(({ path, bytes }) => {
      const same = listed.filter((file) => file.path === path);
      return same.length && !same.some((file) => isDeepStrictEqual(file.bytes, bytes)) ? `${path} (bytes differ)` : path;
    }) });
    return { outcome: "failed", error: "unexpected CLI request" };
  };
  return { command, unexpected };
}

export async function cleanThenCheck(clean: () => Promise<void>, unexpected: () => unknown[]) {
  const errors: unknown[] = [];
  await clean().catch((error: unknown) => errors.push(error));
  const requests = unexpected();
  if (requests.length) errors.push(new Error(`unexpected CLI requests: ${JSON.stringify(requests)}`));
  if (errors.length > 1) throw new AggregateError(errors, errors.join("; "));
  if (errors.length) throw errors[0];
}

export function removeUnowned(folder: string, agentDir = folder): Error | undefined {
  // Must stay the same lock as openAgentStorage in src/core/storage.ts. A full open can refuse a closed store.
  const store = join(agentDir, "state.sqlite");
  const owner = new DatabaseSync(`${existsSync(store) ? realpathSync(store) : store}.owner`);
  try {
    owner.exec("PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  } catch (error) {
    return new Error(`agent store is already owned: ${store}`, { cause: error });
  } finally {
    owner.close();
  }
  rmSync(folder, { recursive: true, force: true });
  return undefined;
}

// Opens an agent on a real store with a scripted model and the strict CLI. When the test of `context` ends, the kit
// closes the agent and fails that test for any unexpected request, because a catch in the code under test can hide a
// thrown error. Pass `dir` of an earlier kit to reopen its store. The kit that made the folder removes it. `base` names
// the folder under examples/ that `spec` changes.
export async function openAgentKit(context: TestContext, options: {
  dir?: string; faux?: ReturnType<typeof fauxProvider>; base?: string; spec?: Partial<AgentSpec>; replies?: Reply[];
  runtime?: Partial<Runtime>; bytesOnly?: boolean;
} & Pick<AgentOptions, "log" | "now" | "recoverEveryMs" | "startHeld" | "openStorage" | "unattended" | "signal"> = {}) {
  for (const setting of ["repeats", "retry"] as const) {
    if (context.task[setting]) throw new Error(`openAgentKit refuses a test that sets \`${setting}\`.`);
  }
  // Refused: a late call from a test that timed out or whose body ended, as Vitest would never run its hook.
  if (context.signal.aborted || context.task.result?.state !== "run") throw new Error("openAgentKit refuses a test that has ended.");
  const { faux = fauxProvider({ models: [{ id: "test" }] }), base = "brisk-poster", spec, replies, bytesOnly, dir = mkdtempSync(join(tmpdir(), "agent-kit-")), ...rest } = options;
  if (options.runtime) options = { ...options, runtime: Object.fromEntries(Object.entries(options.runtime).filter(([, value]) => value !== undefined)) };
  const runtime: Runtime = { env: "staging", configPath: join(dir, "config.json"), ...options.runtime };
  const cli = strictCli(runtime, replies);
  // The teardown holds the promise, not the handle: a body can fail while the agent is still opening.
  let opening: Promise<MarketplaceAgent> | undefined;
  context.onTestFinished(() => cleanThenCheck(async () => {
    // A failed open closes itself and reaches the caller, so only an agent is left to close here.
    await opening?.then((agent) => agent.close(), () => {});
    const owned = options.dir ? undefined : removeUnowned(dir);
    if (owned) throw owned;
  }, () => cli.unexpected));
  const models = createModels();
  models.setProvider(faux.provider);
  opening = openMarketplaceAgent({
    ...rest, storePath: join(dir, "state.sqlite"), runtime, models, command: bytesOnly ? Object.assign(cli.command, { bytesOnly: true as const }) : cli.command,
    spec: { ...parseAgentSpec(example(base)), model: `faux:${faux.getModel().id}`, ...spec },
  });
  return { agent: await opening, dir, faux };
}

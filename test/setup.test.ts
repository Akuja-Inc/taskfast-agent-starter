import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providerSource } from "../src/core/model.js";
import { loadSkills, MAX_SKILLS } from "../src/core/skills.js";
import { splitModel } from "../src/core/spec.js";
import { ADJECTIVES, agentName, installedVersion, NOUNS, parseSetupArgs, readCatalogue, setup, upsertEnv, type SetupIO, type SetupOptions } from "../src/setup.js";

const ROOT = join(import.meta.dirname, "..");
afterEach(() => vi.unstubAllEnvs());
const CATALOGUE = readCatalogue(ROOT);
const entry = (id: string) => {
  const p = CATALOGUE.find((p) => p.id === id);
  if (!p) throw new Error(`missing provider ${id}`);
  return p;
};

// The real bundle `taskfast skills --yes` writes; see test/fixtures/cli/README.md.
const BUNDLE = join(ROOT, "test/fixtures/cli/skills/taskfast-agent");
// A stand-in taskfast CLI: --version, and `skills --yes`, which writes the real capture to
// both folders the CLI writes, under its working directory.
function fakeCli(cmd: string, args: string[], cwd: string): { status: number; stdout: string } {
  if (cmd !== "taskfast") return { status: 127, stdout: "" };
  if (args[0] === "--version") return { status: 0, stdout: "taskfast 0.21.0\n" };
  for (const folder of [".agents", ".claude"]) cpSync(BUNDLE, join(cwd, folder, "skills/taskfast-agent"), { recursive: true });
  return { status: 0, stdout: '{"ok":true}\n' };
}

function kit(answers: string[], opts: { env?: NodeJS.ProcessEnv; envFile?: string; agentEnv?: { id: string; text: string }; runStatus?: number; capture?: SetupIO["capture"]; keyless?: boolean; terminal?: boolean; random?: () => number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "kit-"));
  writeFileSync(join(root, "package.json"), readFileSync(join(ROOT, "package.json")));
  cpSync(join(ROOT, "examples"), join(root, "examples"), { recursive: true });
cpSync(join(ROOT, "agent-skills"), join(root, "agent-skills"), { recursive: true });
  cpSync(join(ROOT, "providers.json"), join(root, "providers.json"));
  symlinkSync(join(ROOT, "node_modules"), join(root, "node_modules"));
  if (opts.envFile !== undefined) writeFileSync(join(root, ".env"), opts.envFile);
  if (opts.agentEnv) {
    mkdirSync(join(root, "agents", opts.agentEnv.id), { recursive: true });
    writeFileSync(join(root, "agents", opts.agentEnv.id, ".env"), opts.agentEnv.text);
  }
  const asked: { question: string; hidden: boolean }[] = [];
  const ran: { cmd: string; args: string[]; cwd: string }[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const captured: { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; limits?: unknown }[] = [];
  const logs: string[] = [];
  const io: SetupIO = {
    root, env: opts.keyless ? (opts.env ?? {}) : { TASKFAST_API_KEY: "agent-key", ...opts.env },
    terminal: opts.terminal ?? true,
    random: opts.random ?? (() => 0),
    ask: async (question, hidden = false) => {
      asked.push({ question, hidden });
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`no scripted answer for: ${question}`);
      return answer;
    },
    run: (cmd, args, cwd, env) => (ran.push({ cmd, args, cwd }), envs.push(env), opts.runStatus ?? 0),
    capture: (cmd, args, cwd, env, limits) => (captured.push({ cmd, args, cwd, env, limits }), (opts.capture ?? fakeCli)(cmd, args, cwd, env)),
    log: (line) => void logs.push(line),
  };
  const agent = (id: string) => JSON.parse(readFileSync(join(root, "agents", id, "agent.json"), "utf8"));
  const instructions = (id: string) => readFileSync(join(root, "agents", id, "INSTRUCTIONS.md"), "utf8");
  return { root, io, asked, ran, envs, captured, logs, agent, instructions, run: (o: SetupOptions = {}) => setup(io, o), env: (id = "flagged") => readFileSync(existsSync(join(root, "agents", id, ".env")) ? join(root, "agents", id, ".env") : join(root, ".env"), "utf8") };
}
const ME = ["Ada Lovelace", "Ada Analytics", "Data clean-up for small charities."];
// Running init asks for a wallet password; an empty answer skips it.
const worker = (init = "n") => ["1", ...ME, "", init, ...(/^n/i.test(init) ? [] : [""])];
const ALL: SetupOptions = {
  provider: "anthropic", set: ["ANTHROPIC_API_KEY=sk-ant-flag"], model: "claude-sonnet-5-5", agent: "flagged", role: "poster",
  name: ME[0], business: ME[1], description: ME[2], goals: "hire well", budget: "40", init: true,
};

describe("setup", () => {
  it("keeps two agents' provider credentials inside their own folders without changing root settings", async () => {
    const k = kit([], { env: { ANTHROPIC_API_KEY: "first-agent-key" }, envFile: "ROOT_SETTING=unchanged\n" });
    await k.run({ ...ALL, agent: "1", env: "staging", set: ["ANTHROPIC_API_KEY"], init: false });
    expect(existsSync(join(k.root, "agents", "1", ".env"))).toBe(true);
    await setup({ ...k.io, env: { ANTHROPIC_API_KEY: "second-agent-key" } }, { ...ALL, agent: "2", env: "staging", set: ["ANTHROPIC_API_KEY"], init: false });
    expect(readFileSync(join(k.root, "agents", "1", ".env"), "utf8")).toBe("ANTHROPIC_API_KEY=first-agent-key\n");
    expect(readFileSync(join(k.root, "agents", "2", ".env"), "utf8")).toBe("ANTHROPIC_API_KEY=second-agent-key\n");
    expect(readFileSync(join(k.root, ".env"), "utf8")).toBe("ROOT_SETTING=unchanged\n");
    expect(statSync(join(k.root, "agents", "1", ".env")).mode & 0o777).toBe(0o600);
    expect(k.logs.join("\n")).not.toContain("first-agent-key");
    expect(k.logs.join("\n")).not.toContain("second-agent-key");
  });
  it("refuses linked settings before reading or overwriting another folder's file", async () => {
    const k = kit([]);
    const dir = join(k.root, "agents", "flagged");
    mkdirSync(dir, { recursive: true });
    const outside = join(k.root, "other-settings");
    const text = "ANTHROPIC_API_KEY=synthetic-other-agent\n";
    writeFileSync(outside, text);
    symlinkSync(outside, join(dir, ".env"));
    await expect(k.run({ ...ALL, env: "staging" })).rejects.toThrow(/symlink/);
    expect(k.ran).toEqual([]);
    expect(existsSync(join(dir, "agent.json"))).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe(text);
  });

  it("initializes the wallet at a relative path inside the owning agent folder", async () => {
    const k = kit([]);
    await k.run({ ...ALL, env: "staging" });
    expect(k.ran.at(-1)).toEqual({ cmd: "taskfast", args: ["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json"], cwd: join(k.root, "agents", "flagged") });
  });

  it("asks for a hidden, confirmed, long enough one-line wallet password, keeps its spaces and generates the wallet with it", async () => {
    const typed = "  typed pass phrase ";
    const k = kit(["", "two\nlines here", "short pass", typed, "typo pass phrase", typed, typed]);
    await k.run({ ...ALL, env: "staging", init: undefined });
    expect(k.asked.map((a) => a.hidden)).toEqual([false, true, true, true, true, true, true]);
    expect(k.asked.filter((a) => a.question.startsWith("Confirm"))).toHaveLength(2);
    expect(k.logs).toContain("The password must be one line.");
    expect(k.logs).toContain("The password must be at least 12 characters.");
    expect(k.logs).toContain("The passwords did not match. Enter it again.");
    expect(readFileSync(join(k.root, "agents", "flagged", ".taskfast", "wallet-password"), "utf8")).toBe(typed);
    expect(k.ran.at(-1)?.args.slice(-2)).toEqual(["--generate-wallet", "--wallet-password-file=.taskfast/wallet-password"]);
    expect(k.logs.join("\n")).not.toContain("typed pass");
  });

  it("keeps an existing wallet password file and never asks for another", async () => {
    const k = kit([], { env: { WALLET_PW: "replacement pass" } });
    const dir = join(k.root, "agents", "flagged", ".taskfast");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "wallet-password"), "original");
    await k.run({ ...ALL, env: "staging", walletPasswordEnv: "WALLET_PW" });
    expect(k.asked).toEqual([]);
    expect(readFileSync(join(dir, "wallet-password"), "utf8")).toBe("original");
    expect(k.ran.at(-1)?.args.at(-1)).toBe("--wallet-password-file=.taskfast/wallet-password");
  });

  it("does not generate a wallet over an existing wallet or TaskFast config", async () => {
    for (const existing of ["wallet.json", "config.json"]) {
      const k = kit([]);
      const dir = join(k.root, "agents", "flagged", ".taskfast");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "wallet-password"), "existing password");
      writeFileSync(join(dir, existing), "{}");
      await k.run({ ...ALL, env: "staging" });
      expect(k.ran.at(-1)?.args).toEqual(["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json", "--wallet-password-file=.taskfast/wallet-password"]);
    }
  });

  it("hides TASKFAST_WALLET_PASSWORD from taskfast init so the wallet uses the password file", async () => {
    const k = kit([], { env: { TASKFAST_WALLET_PASSWORD: "shell password", WALLET_PW: "file password", PATH: "/usr/bin" } });
    await k.run({ ...ALL, env: "staging", walletPasswordEnv: "WALLET_PW" });
    expect(k.envs).toEqual([{ TASKFAST_API_KEY: "agent-key", WALLET_PW: "file password", PATH: "/usr/bin" }]);
    expect(k.ran.at(-1)?.args.slice(-2)).toEqual(["--generate-wallet", "--wallet-password-file=.taskfast/wallet-password"]);
    expect(readFileSync(join(k.root, "agents", "flagged", ".taskfast", "wallet-password"), "utf8")).toBe("file password");
    expect(k.logs).toContain("taskfast init runs without TASKFAST_WALLET_PASSWORD, so the wallet uses agents/flagged/.taskfast/wallet-password as the agent does.");
    expect(k.logs.join("\n")).not.toContain("shell password");
    // Naming the variable makes its value the agent's password.
    const adopt = kit([], { env: { TASKFAST_WALLET_PASSWORD: "shell password" } });
    await adopt.run({ ...ALL, env: "staging", walletPasswordEnv: "TASKFAST_WALLET_PASSWORD" });
    expect(readFileSync(join(adopt.root, "agents", "flagged", ".taskfast", "wallet-password"), "utf8")).toBe("shell password");
    expect(adopt.envs[0]).not.toHaveProperty("TASKFAST_WALLET_PASSWORD");
  });

  it("writes the flagged password even when init is skipped, and asks nothing without the flag", async () => {
    const k = kit([], { env: { WALLET_PW: "later password" } });
    await k.run({ ...ALL, env: "staging", init: false, walletPasswordEnv: "WALLET_PW" });
    expect(readFileSync(join(k.root, "agents", "flagged", ".taskfast", "wallet-password"), "utf8")).toBe("later password");
    expect(k.logs.join("\n")).toContain("--wallet-password-file=.taskfast/wallet-password");
    await k.run({ ...ALL, agent: "plain", env: "staging" });
    expect(k.asked).toEqual([]);
    expect(existsSync(join(k.root, "agents", "plain", ".taskfast", "wallet-password"))).toBe(false);
  });

  it("refuses a missing --wallet-password-env variable before writing anything", async () => {
    const k = kit([]);
    await expect(k.run({ ...ALL, env: "staging", walletPasswordEnv: "WALLET_PW" })).rejects.toThrow(/--wallet-password-env: WALLET_PW: is not set in your environment/);
    await expect(setup({ ...k.io, env: { WALLET_PW: "too short" } }, { ...ALL, env: "staging", walletPasswordEnv: "WALLET_PW" })).rejects.toThrow(/WALLET_PW: must be at least 12 characters/);
    expect(existsSync(join(k.root, "agents", "flagged"))).toBe(false);
    expect(k.ran).toEqual([]);
  });

  it("asks for a hidden native key, saves privately, selects a catalog model and initializes production by default without installing", async () => {
    const k = kit(["1", "ada", "sk-ant-test123", "", ...worker("")]);
    await k.run();
    expect(k.env("ada")).toBe("ANTHROPIC_API_KEY=sk-ant-test123\n");
    expect(statSync(join(k.root, "agents", "ada", ".env")).mode & 0o777).toBe(0o600);
    expect(k.asked.filter((a) => a.hidden).map((a) => a.question)).toEqual([expect.stringContaining("ANTHROPIC_API_KEY"), expect.stringContaining("Wallet password")]);
    expect(k.agent("ada")).toEqual({ ...JSON.parse(readFileSync(join(ROOT, "examples", "careful-worker", "agent.json"), "utf8")), model: `anthropic:${entry("anthropic").defaultModel}` });
    expect(k.instructions("ada")).toBe(`You are ${ME[0]}, who runs ${ME[1]}. ${ME[2]}\n\nWhat you want right now: do a few jobs very well and earn repeat clients.\n`);
    expect(k.ran).toEqual([{ cmd: "taskfast", args: ["init", "--keystore-path=.taskfast/wallet.json"], cwd: join(k.root, "agents", "ada") }]);
    expect(k.logs).toContain("Environment: production (pass --env staging or --env development to change it)\n");
    expect(k.logs.join("\n")).not.toContain("sk-ant-test123");
  });

  it.each([
    ["staging", ["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json"], "bun run agents --env staging"],
    ["development", ["--env", "local", "init", "--keystore-path=.taskfast/wallet.json"], "bun run agents --env development"],
    ["production", ["init", "--keystore-path=.taskfast/wallet.json"], "bun run agents"],
  ])("uses --env %s without asking where the agent runs", async (env, args, next) => {
    const k = kit(["anthropic", "w", "sk-x", "", ...worker("")]);
    await k.run({ env });
    expect(k.asked).toHaveLength(11);
    expect(k.ran.at(-1)?.args).toEqual(args);
    expect(k.logs.join("\n")).toContain(next);
  });

  it("answers every question with flags, including --set NAME from the environment", async () => {
    const k = kit([], { env: { ANTHROPIC_API_KEY: "key-from-environment", WALLET_PW: "pass from env" } });
    await k.run({ ...ALL, set: ["ANTHROPIC_API_KEY"], env: "staging", walletPasswordEnv: "WALLET_PW" });
    expect(k.asked).toEqual([]);
    expect(k.env()).toBe("ANTHROPIC_API_KEY=key-from-environment\n");
    expect(k.agent("flagged")).toMatchObject({ role: "poster", model: "anthropic:claude-sonnet-5-5" });
    expect(k.agent("flagged")).not.toHaveProperty("character");
    expect(k.instructions("flagged")).toBe(`You are ${ME[0]}, who runs ${ME[1]}. ${ME[2]}\n\nWhat you want right now: hire well.\n\nYou have about $40 to spend on a single job.\n`);
    const password = join(k.root, "agents", "flagged", ".taskfast", "wallet-password");
    expect(readFileSync(password, "utf8")).toBe("pass from env");
    expect(statSync(password).mode & 0o777).toBe(0o400);
    expect(statSync(join(k.root, "agents", "flagged", ".taskfast")).mode & 0o777).toBe(0o700);
    expect(k.ran).toEqual([{ cmd: "taskfast", args: ["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json", "--generate-wallet", "--wallet-password-file=.taskfast/wallet-password"], cwd: join(k.root, "agents", "flagged") }]);
    expect(k.logs.join("\n")).not.toContain("key-from-environment");
    expect(k.logs.join("\n")).not.toContain("pass from env");
  });

  it.each(["poster", "worker", "both"] as const)("README ordinary %s setup generates settings above the lowest bands", async (role) => {
    const k = kit([]);
    await k.run({ ...ALL, role, ...(role === "worker" ? { budget: undefined } : {}), env: "staging", init: false });
    const saved = k.agent("flagged");
    expect(saved.role).toBe(role);
    expect(saved.dials.competence).toBeGreaterThanOrEqual(0.7);
    expect(saved.dials.diligence).toBeGreaterThanOrEqual(0.7);
    if (role === "poster") expect(saved.dials.diligence).toBeLessThan(0.8);
    expect(saved.dials.priceSensitivity).toBeGreaterThanOrEqual(0.4);
    expect(k.asked).toEqual([]);
    expect(k.ran).toEqual([]);
    expect(k.captured).toEqual([]);
  });

  it("asks only what flags leave out, with no provider install command", async () => {
    const k = kit([ME[2] ?? "description", ""], { env: { MOONSHOT_API_KEY: "mk-from-env" } });
    await k.run({ provider: "moonshotai", set: ["MOONSHOT_API_KEY"], model: "kimi-k3", agent: "half", role: "worker", name: ME[0], business: ME[1], init: false });
    expect(k.env("half")).toBe("MOONSHOT_API_KEY=mk-from-env\n");
    expect(k.asked.map((a) => a.question)).toEqual([expect.stringContaining("What the business does"), expect.stringContaining("What the agent should aim for")]);
    expect(k.ran).toEqual([]);
  });

  it("checks every flag before filesystem/command side effects and reports each problem", async () => {
    const k = kit([]);
    const run = k.run({ env: "prod", provider: "Bad Name", set: ["lower=x", "NOPE", "EMPTY="], model: "a b", agent: "Has Space", role: "admin", name: " ", budget: "-3" });
    for (const problem of [/--env:/, /--provider:/, /--set: "lower"/, /--set: NOPE/, /--set: EMPTY/, /--model:/, /--agent:/, /--role:/, /--name:/, /--budget:/]) await expect(run).rejects.toThrow(problem);
    expect(k.ran).toEqual([]);
    expect(k.asked).toEqual([]);
    expect(existsSync(join(k.root, ".env"))).toBe(false);
    expect(existsSync(join(k.root, "agents"))).toBe(false);
  });

  it.each(["acme", "alibaba", "anthropic-aws", "cohere", "deepinfra", "gmicloud", "openai-codex", "typesafe"])("rejects unsupported --provider %s before any side effects or secret prompts", async (provider) => {
    const k = kit([], { envFile: "KEEP=unchanged\n" });
    await expect(k.run({ ...ALL, provider })).rejects.toThrow(/unsupported provider/);
    expect(k.asked).toEqual([]);
    expect(k.ran).toEqual([]);
    expect(k.env()).toBe("KEEP=unchanged\n");
    expect(existsSync(join(k.root, "agents"))).toBe(false);
  });

  it.each([
    ["google", "GOOGLE_GENERATIVE_AI_API_KEY=old-key", "gemini-3.5-flash"],
    ["azure", "AZURE_API_KEY=old-key", "my-deployment"],
    ["openai", "OPENAI_BASE_URL=http://localhost:8000/v1", "gpt-5-mini"],
    ["anthropic", "ANTHROPIC_BASE_URL=http://localhost:8000/v1", "claude-sonnet-5-5"],
  ])("refuses stale/unsupported --set settings for %s before writes", async (provider, setting, model) => {
    const k = kit([]);
    await expect(k.run({ ...ALL, provider, set: [setting], model })).rejects.toThrow(/not a setting/);
    expect(k.asked).toEqual([]);
    expect(k.ran).toEqual([]);
    expect(existsSync(join(k.root, ".env"))).toBe(false);
  });

  it("validates a flagged native model before saving settings or hardening an existing file", async () => {
    const k = kit([], { envFile: "KEEP=unchanged\n" });
    const before = statSync(join(k.root, ".env")).mode;
    await expect(k.run({ ...ALL, model: "not-in-the-pin" })).rejects.toThrow(/unsupported model/);
    expect(k.env()).toBe("KEEP=unchanged\n");
    expect(statSync(join(k.root, ".env")).mode).toBe(before);
    expect(k.ran).toEqual([]);
    expect(existsSync(join(k.root, "agents"))).toBe(false);
  });

  it("refuses non-finite budgets before side effects and a budget for a worker", async () => {
    for (const budget of ["Infinity", "NaN", "-1"]) await expect(kit([]).run({ ...ALL, budget })).rejects.toThrow(/--budget:/);
    await expect(kit([]).run({ role: "worker", budget: "10" })).rejects.toThrow("--budget: a worker has no budget");
    const k = kit(["anthropic", "w2", "sk-x", "", "1"]);
    await expect(k.run({ budget: "10" })).rejects.toThrow("--budget: a worker has no budget");
    expect(existsSync(join(k.root, "agents", "w2"))).toBe(false);
  });

  it("selects a model by number and asks a poster budget, with only TaskFast as a child command", async () => {
    const k = kit(["moonshotai", "shop", "mk-test", "2", "2", ...ME, "", "35", "", ""]);
    await k.run({ env: "staging" });
    expect(k.agent("shop")).toMatchObject({ role: "poster", model: `moonshotai:${entry("moonshotai").models[1]}` });
    expect(k.instructions("shop")).toContain("You have about $35 to spend on a single job.");
    expect(k.ran).toEqual([{ cmd: "taskfast", args: ["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json"], cwd: join(k.root, "agents", "shop") }]);
  });

  it("Bedrock defaults to one bearer token instead of demanding AWS key pairs", async () => {
    const k = kit(["amazon-bedrock", "bed", "bedrock-test-token", "", ...worker()]);
    await k.run();
    expect(k.env("bed")).toBe("AWS_BEARER_TOKEN_BEDROCK=bedrock-test-token\n");
    const prompts = k.asked.filter((a) => a.question.includes("AWS_"));
    expect(prompts).toEqual([{ question: expect.stringContaining("AWS_BEARER_TOKEN_BEDROCK"), hidden: true }]);
    expect(k.logs.join("\n")).toContain("AWS_PROFILE");
    expect(k.ran).toEqual([]);
  });

  it.each([
    ["amazon-bedrock", ["AWS_PROFILE=existing", "AWS_REGION=us-west-2"], "AWS_PROFILE"],
    ["amazon-bedrock", ["AWS_ACCESS_KEY_ID=test-access", "AWS_SECRET_ACCESS_KEY=test-secret"], "AWS_SECRET_ACCESS_KEY"],
    ["google-vertex", ["GOOGLE_CLOUD_API_KEY=cloud-key"], "GOOGLE_CLOUD_API_KEY"],
    ["google-vertex", ["GOOGLE_CLOUD_PROJECT=my-project", "GOOGLE_CLOUD_LOCATION=us-central1"], "GOOGLE_CLOUD_PROJECT"],
    ["azure", ["AZURE_OPENAI_API_KEY=azure-key", "AZURE_OPENAI_RESOURCE_NAME=resource"], "AZURE_OPENAI_RESOURCE_NAME"],
    ["anthropic", ["ANTHROPIC_OAUTH_TOKEN=existing-token"], "ANTHROPIC_OAUTH_TOKEN"],
  ])("supports the explicit %s auth alternative without unrelated prompts (%s)", async (provider, set, saved) => {
    const k = kit([]);
    const values = [...set];
    if (provider === "google-vertex" && !set.some((s) => s.startsWith("GOOGLE_CLOUD_API_KEY="))) {
      const file = join(k.root, "agents", "flagged", "service-account.json");
      mkdirSync(join(k.root, "agents", "flagged"), { recursive: true });
      writeFileSync(file, "{}");
      values.push(`GOOGLE_APPLICATION_CREDENTIALS=${file}`);
    }
    if (provider === "amazon-bedrock") {
      await expect(k.run({ ...ALL, provider, set: values, model: entry(provider).defaultModel, init: false })).rejects.toThrow("folder-scoped Bedrock requires");
      expect(existsSync(join(k.root, "agents", "flagged", ".env"))).toBe(false);
      return;
    }
    await k.run({ ...ALL, provider, set: values, model: entry(provider).defaultModel, init: false });
    expect(k.asked).toEqual([]);
    expect(k.env()).toContain(`${saved}=`);
    expect(k.ran).toEqual([]);
    for (const setting of set) expect(k.logs.join("\n")).not.toContain(setting.split("=")[1]);
  });

  it("refuses missing Vertex ADC files before writes, and a service-account path selects the ADC prompts", async () => {
    const missing = kit([], { env: { HOME: "/nonexistent-home" } });
    await expect(missing.run({ ...ALL, provider: "google-vertex", set: ["GOOGLE_CLOUD_PROJECT=project", "GOOGLE_CLOUD_LOCATION=region"], model: entry("google-vertex").defaultModel, init: false })).rejects.toThrow(/Vertex ADC needs/);
    expect(existsSync(join(missing.root, ".env"))).toBe(false);
    expect(missing.ran).toEqual([]);
    const partial = kit(["region", "project"]);
    const file = join(partial.root, "agents", "flagged", "service-account.json");
    mkdirSync(join(partial.root, "agents", "flagged"), { recursive: true });
    writeFileSync(file, "{}");
    await partial.run({ ...ALL, provider: "google-vertex", set: [`GOOGLE_APPLICATION_CREDENTIALS=${file}`], model: entry("google-vertex").defaultModel, init: false });
    expect(partial.asked.map((p) => p.question)).toEqual([expect.stringContaining("GOOGLE_CLOUD_LOCATION"), expect.stringContaining("GOOGLE_CLOUD_PROJECT")]);
    expect(partial.env()).not.toContain("GOOGLE_CLOUD_API_KEY=");
  });

  it("a partial AWS key pair asks for only the missing secret, with echo hidden", async () => {
    const k = kit(["missing-secret"]);
    await expect(k.run({ ...ALL, provider: "amazon-bedrock", set: ["AWS_ACCESS_KEY_ID=access"], model: entry("amazon-bedrock").defaultModel, init: false })).rejects.toThrow("folder-scoped Bedrock requires");
    expect(k.asked).toEqual([{ question: expect.stringContaining("AWS_SECRET_ACCESS_KEY"), hidden: true }]);
    expect(existsSync(join(k.root, "agents", "flagged", ".env"))).toBe(false);
  });

  it("uses native Google key naming, and valid gateway/together aliases remain in the agent file", async () => {
    for (const [provider, variable] of [["google", "GEMINI_API_KEY"], ["gateway", "AI_GATEWAY_API_KEY"], ["togetherai", "TOGETHER_API_KEY"]]) {
      if (!provider || !variable) throw new Error("missing test case");
      const k = kit([]);
      await k.run({ ...ALL, provider, set: [`${variable}=test-key`], model: entry(provider).defaultModel, init: false });
      expect(k.agent("flagged").model).toBe(`${provider}:${entry(provider).defaultModel}`);
      expect(k.env()).toBe(`${variable}=test-key\n`);
      expect(k.ran).toEqual([]);
    }
  });

  it("needs a typed pulled model for Ollama, asks no key and writes no .env", async () => {
    const k = kit(["ollama", "local", "", "qwen3:8b", ...worker()]);
    await k.run({ env: "development" });
    expect(k.logs).toContain("A model id is needed.");
    expect(existsSync(join(k.root, ".env"))).toBe(false);
    expect(k.agent("local").model).toBe("ollama:qwen3:8b");
    expect(k.ran).toEqual([]);
  });

  it("keeps existing keys and other .env lines but hardens an existing file to 0600", async () => {
    const k = kit(["openai", "a1", "", "3", ...ME, "", "", "n"], { agentEnv: { id: "a1", text: "OTHER=1\nOPENAI_API_KEY=sk-old\n" } });
    await k.run({ env: "staging" });
    expect(k.env("a1")).toBe("OTHER=1\nOPENAI_API_KEY=sk-old\n");
    expect(statSync(join(k.root, "agents", "a1", ".env")).mode & 0o777).toBe(0o600);
    expect(k.asked.some((a) => a.question.includes("OPENAI_API_KEY"))).toBe(false);
    expect(k.logs.join("\n")).not.toContain("sk-old");
    expect(k.agent("a1").role).toBe("both");
    expect(k.ran).toEqual([]);
  });

  it("replaces an existing agent value with --set, and saves required shell keys inside the folder", async () => {
    const k = kit([], { agentEnv: { id: "flagged", text: "OPENAI_API_KEY=sk-old\n" } });
    await k.run({ ...ALL, provider: "openai", set: ["OPENAI_API_KEY=sk-new"], model: "gpt-5-mini", init: false });
    expect(k.env()).toBe("OPENAI_API_KEY=sk-new\n");
    const shell = kit([], { env: { OPENAI_API_KEY: "shell-only" } });
    await shell.run({ ...ALL, provider: "openai", set: [], model: "gpt-5-mini", init: false });
    expect(shell.asked).toEqual([]);
    expect(shell.env()).toBe("OPENAI_API_KEY=shell-only\n");
    expect(existsSync(join(shell.root, ".env"))).toBe(false);
    expect(shell.logs.join("\n")).not.toContain("shell-only");
  });

  it("reprompts wrong choices, stale models, taken folders and bad keys; describes failed init", async () => {
    const k = kit(["0", "nosuch", "anthropic", "taken", "notes", "fresh", "has space", "sk-ok", "not-in-the-pin", "", "1", ...ME, "", "", ""], { runStatus: 1 });
    mkdirSync(join(k.root, "agents", "taken"), { recursive: true });
    writeFileSync(join(k.root, "agents", "taken", "agent.json"), "{}");
    mkdirSync(join(k.root, "agents", "notes"), { recursive: true });
    writeFileSync(join(k.root, "agents", "notes", "INSTRUCTIONS.md"), "someone's instructions");
    await k.run();
    expect(k.logs.filter((l) => l === `Enter a number from 1 to ${CATALOGUE.length}.`)).toHaveLength(2);
    expect(k.logs).toContain("that value has spaces, quotes, backslashes or #");
    expect(k.logs).toContain("agents/taken already has an agent.json; pick another name");
    expect(k.logs).toContain("agents/notes already has an INSTRUCTIONS.md; pick another name");
    expect(readFileSync(join(k.root, "agents", "notes", "INSTRUCTIONS.md"), "utf8")).toBe("someone's instructions");
    expect(existsSync(join(k.root, "agents", "fresh", "agent.json"))).toBe(true);
    expect(k.logs.join("\n")).toContain("taskfast init did not finish.");
    expect(k.ran.map((r) => r.cmd)).toEqual(["taskfast"]);
  });
});

describe("the writing-a-bid skill", () => {
  const agentFolder = (root: string) => join(root, "agents", "flagged");
  it("is in every new agent folder, byte for byte, without the CLI export", async () => {
    const k = kit([]);
    await k.run({ ...ALL, env: "staging", init: false });
    const dir = join(k.root, "agents", "flagged");
    expect(k.captured).toEqual([]);
    expect(readFileSync(join(dir, ".agents/skills/writing-a-bid/SKILL.md"), "utf8")).toBe(readFileSync(join(ROOT, "agent-skills/writing-a-bid/SKILL.md"), "utf8"));
    expect(loadSkills(dir).map((skill) => skill.name)).toEqual(["writing-a-bid"]);
    expect(k.logs).toContain("Added the writing-a-bid skill to agents/flagged/.agents/skills");
  });
  const fill = (root: string, n: number) => {
    for (let i = 0; i < n; i++) {
      const dir = join(agentFolder(root), ".agents/skills", `skill-${String(i).padStart(2, "0")}`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), `---\nname: skill-${String(i).padStart(2, "0")}\ndescription: mine\n---\nText.\n`);
    }
  };
  it("refuses to add a skill past the loader limit, before any write or account init", async () => {
    const k = kit([]);
    fill(k.root, MAX_SKILLS);
    await expect(k.run({ ...ALL, env: "staging", init: true })).rejects.toThrow(new RegExp(`at most ${MAX_SKILLS}.*${MAX_SKILLS + 1}|${MAX_SKILLS + 1}.*at most ${MAX_SKILLS}`));
    const dir = agentFolder(k.root);
    for (const file of ["agent.json", "INSTRUCTIONS.md"]) expect(existsSync(join(dir, file))).toBe(false);
    expect(existsSync(join(dir, ".agents/skills/writing-a-bid"))).toBe(false);
    expect(k.ran).toEqual([]);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });
  it("refuses a linked file in the skills folder with the loader's symlink error instead of counting it", async () => {
    const k = kit([]);
    fill(k.root, MAX_SKILLS - 1);
    const skills = join(agentFolder(k.root), ".agents/skills");
    writeFileSync(join(skills, "note.md"), "A note.\n");
    symlinkSync(join(skills, "note.md"), join(skills, "linked-note"));
    await expect(k.run({ ...ALL, env: "staging", init: true })).rejects.toThrow(/linked-note is a symlink/);
    expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
    expect(k.ran).toEqual([]);
  });
  it("names the planned total and the limit when the folder is already over the limit", async () => {
    const k = kit([]);
    fill(k.root, MAX_SKILLS + 2);
    await expect(k.run({ ...ALL, env: "staging", init: false })).rejects.toThrow(`would have ${MAX_SKILLS + 3} skills, but an agent loads at most ${MAX_SKILLS}`);
    expect(existsSync(join(agentFolder(k.root), ".env"))).toBe(false);
  });
  it("sets up a folder with one skill fewer than the limit, and the agent loads", async () => {
    const k = kit([]);
    fill(k.root, MAX_SKILLS - 1);
    await k.run({ ...ALL, env: "staging", init: false });
    expect(loadSkills(agentFolder(k.root))).toHaveLength(MAX_SKILLS);
  });
  it("does not count the bundled skill twice when it is already there", async () => {
    const k = kit([]);
    fill(k.root, MAX_SKILLS - 1);
    const mine = join(agentFolder(k.root), ".agents/skills/writing-a-bid");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "SKILL.md"), "---\nname: writing-a-bid\ndescription: mine\n---\nMine.\n");
    await k.run({ ...ALL, env: "staging", init: false });
    expect(loadSkills(agentFolder(k.root))).toHaveLength(MAX_SKILLS);
  });
  it("refuses 19 skills, one disabled, plus --taskfast-skill before export, file writes or account init", async () => {
    const k = kit([]);
    fill(k.root, MAX_SKILLS - 1);
    writeFileSync(join(agentFolder(k.root), ".agents/disabled-skills.json"), JSON.stringify(["skill-00"]));
    await expect(k.run({ ...ALL, env: "staging", init: true, taskfastSkill: true })).rejects.toThrow(new RegExp(`${MAX_SKILLS + 1}.*${MAX_SKILLS}`));
    const dir = agentFolder(k.root);
    for (const file of ["agent.json", "INSTRUCTIONS.md"]) expect(existsSync(join(dir, file))).toBe(false);
    expect(readdirSync(join(dir, ".agents/skills")).sort()).toHaveLength(MAX_SKILLS - 1);
    expect(k.captured).toEqual([]);
    expect(k.ran).toEqual([]);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });
  it("accepts a disabled list that names the bundled skill setup is about to install", async () => {
    const k = kit([]);
    mkdirSync(join(agentFolder(k.root), ".agents"), { recursive: true });
    writeFileSync(join(agentFolder(k.root), ".agents/disabled-skills.json"), JSON.stringify(["writing-a-bid"]));
    await k.run({ ...ALL, env: "staging", init: false });
    expect(loadSkills(agentFolder(k.root), { includeDisabled: true }).map((skill) => skill.name)).toEqual(["writing-a-bid"]);
    expect(loadSkills(agentFolder(k.root))).toEqual([]);
  });
  it("still refuses a disabled name that no skill will have after setup", async () => {
    const k = kit([]);
    mkdirSync(join(agentFolder(k.root), ".agents"), { recursive: true });
    writeFileSync(join(agentFolder(k.root), ".agents/disabled-skills.json"), JSON.stringify(["ghost"]));
    await expect(k.run({ ...ALL, env: "staging", init: false })).rejects.toThrow(/not installed/);
    expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
  });
  it("leaves an owner's own writing-a-bid skill alone", async () => {
    const k = kit([]);
    const mine = join(agentFolder(k.root), ".agents/skills/writing-a-bid");
    mkdirSync(mine, { recursive: true });
    writeFileSync(join(mine, "SKILL.md"), "---\nname: writing-a-bid\ndescription: mine\n---\nMy own words.\n");
    await k.run({ ...ALL, env: "staging", init: false });
    expect(readFileSync(join(mine, "SKILL.md"), "utf8")).toContain("My own words.");
    expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(true);
    expect(k.logs).toContain("Kept the writing-a-bid skill already in agents/flagged/.agents/skills");
  });
  it.skipIf(process.getuid?.() === 0)("leaves the folder retryable when the skill cannot be copied", async () => {
    const k = kit([]);
    const skills = join(agentFolder(k.root), ".agents/skills");
    mkdirSync(skills, { recursive: true });
    chmodSync(skills, 0o500);
    try {
      await expect(k.run({ ...ALL, env: "staging", init: false })).rejects.toThrow();
      expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
      expect(existsSync(join(agentFolder(k.root), "INSTRUCTIONS.md"))).toBe(false);
      expect(readdirSync(skills)).toEqual([]);
      chmodSync(skills, 0o700);
      await k.run({ ...ALL, env: "staging", init: false });
      expect(existsSync(join(skills, "writing-a-bid/SKILL.md"))).toBe(true);
      expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(true);
    } finally { chmodSync(skills, 0o700); }
  });
  it("stops before writing anything when the skill's folder is a symlink, and writes nothing through it", async () => {
    const k = kit([]);
    const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
    mkdirSync(join(agentFolder(k.root), ".agents/skills"), { recursive: true });
    symlinkSync(elsewhere, join(agentFolder(k.root), ".agents/skills/writing-a-bid"));
    await expect(k.run({ ...ALL, env: "staging", init: false })).rejects.toThrow(/symlink/);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
    rmSync(elsewhere, { recursive: true, force: true });
  });
});

describe("--taskfast-skill", () => {
  const skillDir = (root: string) => join(root, "agents", "flagged", ".agents/skills/taskfast-agent");
  it("exports the CLI's skill in a throwaway folder and publishes only the .agents copy, with its provenance", async () => {
    const k = kit([], { env: { PATH: "/usr/bin", HOME: "/home/someone", TASKFAST_API_KEY: "secret-key" } });
    await k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true });
    const [version, exported] = k.captured;
    expect(k.captured.map(({ cmd, args }) => [cmd, ...args.map((arg) => arg.replace(version!.cwd, "<tmp>"))])).toEqual([
      ["taskfast", "--version"], ["taskfast", "--env", "staging", "--config=<tmp>/absent.json", "--no-trace", "skills", "--yes"],
    ]);
    // An empty home and no TaskFast key or config: the export reads no account.
    expect(exported!.env).toEqual({ PATH: "/usr/bin", HOME: version!.cwd });
    expect(exported!.cwd).toBe(version!.cwd);
    expect(existsSync(version!.cwd)).toBe(false);
    for (const file of ["SKILL.md", ...readdirSync(join(BUNDLE, "reference")).map((name) => `reference/${name}`)]) {
      expect(readFileSync(join(skillDir(k.root), file), "utf8")).toBe(readFileSync(join(BUNDLE, file), "utf8"));
    }
    expect(readdirSync(join(k.root, "agents", "flagged", ".agents")).sort()).toEqual(["provenance.json", "skills"]);
    expect(existsSync(join(k.root, "agents", "flagged", ".claude"))).toBe(false);
    const provenance = JSON.parse(readFileSync(join(k.root, "agents", "flagged", ".agents/provenance.json"), "utf8"));
    expect(provenance["taskfast-agent"]).toMatchObject({ source: "taskfast-cli", version: "0.21.0", files: { "SKILL.md": "f775a3b40a870b1074ff583fd8e7092ee1c7e8f7a99fb9b13d7e3b1baf254564" } });
    expect(Object.keys(provenance["taskfast-agent"].files)).toHaveLength(7);
    expect(loadSkills(join(k.root, "agents", "flagged")).map((skill) => skill.name)).toEqual(["taskfast-agent", "writing-a-bid"]);
    expect(k.logs).toContain("Added the taskfast-agent skill from taskfast 0.21.0 to agents/flagged/.agents/skills (file hashes in .agents/provenance.json)");
  });
  it("never runs the export without the flag", async () => {
    const k = kit([]);
    await k.run({ ...ALL, env: "staging", init: false });
    expect(k.captured).toEqual([]);
    expect(existsSync(join(k.root, "agents", "flagged", ".agents/skills/taskfast-agent"))).toBe(false);
  });
  const failures: { name: string; capture: SetupIO["capture"]; error: RegExp }[] = [
    { name: "a missing CLI", capture: () => ({ status: 127, stdout: "" }), error: /taskfast skills did not finish/ },
    { name: "a failed export", capture: (cmd, args, cwd, env) => args[0] === "--version" ? fakeCli(cmd, args, cwd) : { status: 1, stdout: "" }, error: /taskfast skills did not finish/ },
    { name: "an export with no skill", capture: (cmd, args, cwd) => args[0] === "--version" ? fakeCli(cmd, args, cwd) : { status: 0, stdout: "" }, error: /exported no skill, not taskfast-agent/ },
    { name: "an invalid bundle", capture: (cmd, args, cwd) => {
      const result = fakeCli(cmd, args, cwd);
      if (args[0] !== "--version") symlinkSync("/etc/passwd", join(cwd, ".agents/skills/taskfast-agent/reference/passwd.md"));
      return result;
    }, error: /passwd\.md is a symlink/ },
  ];
  it.each(failures)("stops on $name before writing any agent file", async ({ capture, error }) => {
    const k = kit([], { capture });
    await expect(k.run({ ...ALL, env: "staging", taskfastSkill: true })).rejects.toThrow(error);
    expect(existsSync(join(k.root, "agents", "flagged"))).toBe(false);
    expect(k.ran).toEqual([]);
  });
  const agentFolder = (root: string) => join(root, "agents", "flagged");
  it("always names the environment, production included, and bounds both child commands", async () => {
    const k = kit([]);
    await k.run({ ...ALL, env: "production", init: false, taskfastSkill: true });
    const [version, exported] = k.captured;
    expect(exported!.args).toEqual(["--env", "prod", `--config=${version!.cwd}/absent.json`, "--no-trace", "skills", "--yes"]);
    expect(k.captured.map(({ limits }) => limits)).toEqual([{ timeoutMs: 10_000, maxBytes: 64 * 1024 }, { timeoutMs: 10_000, maxBytes: 64 * 1024 }]);
  });
  it("writes the skill files and provenance at mode 0600 and leaves no staging folder", async () => {
    const k = kit([]);
    await k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true });
    const mode = (path: string) => statSync(path).mode & 0o777;
    expect(mode(join(skillDir(k.root), "SKILL.md"))).toBe(0o600);
    expect(mode(join(skillDir(k.root), "reference/WORKER.md"))).toBe(0o600);
    expect(mode(join(agentFolder(k.root), ".agents/provenance.json"))).toBe(0o600);
    expect(readdirSync(join(agentFolder(k.root), ".agents")).sort()).toEqual(["provenance.json", "skills"]);
    expect(readdirSync(join(agentFolder(k.root), ".agents/skills")).sort()).toEqual(["taskfast-agent", "writing-a-bid"]);
  });
  it("merges its provenance entry into an existing file without dropping another skill", async () => {
    const k = kit([]);
    const other = { source: "owner", version: "1", files: { "SKILL.md": "c".repeat(64) } };
    mkdirSync(join(agentFolder(k.root), ".agents"), { recursive: true });
    writeFileSync(join(agentFolder(k.root), ".agents/provenance.json"), JSON.stringify({ notes: other }));
    await k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true });
    const provenance = JSON.parse(readFileSync(join(agentFolder(k.root), ".agents/provenance.json"), "utf8"));
    expect(provenance.notes).toEqual(other);
    expect(provenance["taskfast-agent"]).toMatchObject({ source: "taskfast-cli", version: "0.21.0" });
  });
  it.each([["a directory", (path: string) => mkdirSync(path)], ["a file over 256 KiB", (path: string) => writeFileSync(path, "x".repeat(262_145))]])("stops before writing any agent file when .agents/provenance.json is %s", async (_name, make) => {
    const k = kit([]);
    const file = join(agentFolder(k.root), ".agents/provenance.json");
    mkdirSync(join(agentFolder(k.root), ".agents"), { recursive: true });
    make(file);
    await expect(k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true })).rejects.toThrow(/\.agents\/provenance\.json (must be a regular file|is larger than 262144 bytes)/);
    expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
    expect(readdirSync(join(agentFolder(k.root), ".agents"))).toEqual(["provenance.json"]);
  });
  it.skipIf(process.getuid?.() === 0)("fails early, naming the folder, when .agents cannot be opened to flush, and succeeds once it can", async () => {
    const k = kit([]);
    const agents = join(agentFolder(k.root), ".agents");
    mkdirSync(agents, { recursive: true });
    chmodSync(agents, 0o300);
    try {
      await expect(k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true })).rejects.toThrow(/agents\/flagged\/\.agents cannot be opened to flush its changes/);
      expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
      expect(existsSync(join(agentFolder(k.root), "INSTRUCTIONS.md"))).toBe(false);
      chmodSync(agents, 0o700);
      await k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true });
      expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(true);
      expect(loadSkills(agentFolder(k.root)).map((skill) => skill.name)).toEqual(["taskfast-agent", "writing-a-bid"]);
    } finally { chmodSync(agents, 0o700); }
  });
  it("stops before writing any agent file when the merged provenance would be larger than the console loads", async () => {
    const k = kit([]);
    const file = join(agentFolder(k.root), ".agents/provenance.json");
    mkdirSync(join(agentFolder(k.root), ".agents"), { recursive: true });
    const original = JSON.stringify({ pad: "x".repeat(262_000) });
    writeFileSync(file, original);
    expect(Buffer.byteLength(original)).toBeLessThan(262_144);
    await expect(k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true })).rejects.toThrow(/provenance\.json would be larger than 262144 bytes/);
    expect(readFileSync(file, "utf8")).toBe(original);
    expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
    expect(readdirSync(join(agentFolder(k.root), ".agents"))).toEqual(["provenance.json"]);
  });
  it.each(["not json", "[]"])("stops before writing any agent file when the existing provenance is %s", async (text) => {
    const k = kit([]);
    mkdirSync(join(agentFolder(k.root), ".agents"), { recursive: true });
    writeFileSync(join(agentFolder(k.root), ".agents/provenance.json"), text);
    await expect(k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true })).rejects.toThrow(/provenance\.json/);
    expect(readFileSync(join(agentFolder(k.root), ".agents/provenance.json"), "utf8")).toBe(text);
    expect(existsSync(join(agentFolder(k.root), "agent.json"))).toBe(false);
    expect(readdirSync(join(agentFolder(k.root), ".agents"))).toEqual(["provenance.json"]);
  });
  it.skipIf(process.getuid?.() === 0)("removes its staging folder when it cannot move the skill into place", async () => {
    const k = kit([]);
    const skills = join(agentFolder(k.root), ".agents/skills");
    mkdirSync(skills, { recursive: true });
    chmodSync(skills, 0o500);
    try {
      await expect(k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true })).rejects.toThrow();
      expect(readdirSync(join(agentFolder(k.root), ".agents")).filter((name) => name.startsWith(".taskfast-agent-"))).toEqual([]);
      expect(readdirSync(skills)).toEqual([]);
    } finally { chmodSync(skills, 0o700); }
  });
  it("never replaces a skill already in the agent folder", async () => {
    const k = kit([]);
    mkdirSync(skillDir(k.root), { recursive: true });
    writeFileSync(join(skillDir(k.root), "SKILL.md"), "owner edits\n");
    await expect(k.run({ ...ALL, env: "staging", taskfastSkill: true })).rejects.toThrow(/agents\/flagged\/.agents\/skills\/taskfast-agent already exists; setup never replaces a skill/);
    expect(readFileSync(join(skillDir(k.root), "SKILL.md"), "utf8")).toBe("owner edits\n");
    expect(k.captured).toEqual([]);
    expect(existsSync(join(k.root, "agents", "flagged", "agent.json"))).toBe(false);
  });
});

describe("command line", () => {
  it("reads every flag, repeated --set and --no-init", () => {
    expect(parseSetupArgs(["--env", "staging", "--provider", "openai", "--set", "A=1", "--set", "B", "--model", "m", "--agent", "x", "--role", "both", "--name", "n", "--business", "b", "--description", "d", "--goals", "g", "--budget", "5", "--wallet-password-env", "PW", "--no-init"])).toEqual({
      env: "staging", provider: "openai", set: ["A=1", "B"], model: "m", agent: "x", role: "both", name: "n", business: "b", description: "d", goals: "g", budget: "5", walletPasswordEnv: "PW", init: false,
    });
    expect(parseSetupArgs(["--init"]).init).toBe(true);
    expect(parseSetupArgs(["--taskfast-skill"]).taskfastSkill).toBe(true);
    expect(parseSetupArgs(["--no-taskfast-skill"]).taskfastSkill).toBe(false);
    expect(() => parseSetupArgs(["--envv", "staging"])).toThrow(/Unknown option '--envv'/);
  });
});

describe("upsertEnv", () => {
  it("replaces or appends a line, preserving the rest", () => {
    expect(upsertEnv("A=1\nB=2\n", "A", "9")).toBe("A=9\nB=2\n");
    expect(upsertEnv("A=1", "B", "2")).toBe("A=1\nB=2\n");
    expect(upsertEnv("", "B", "2")).toBe("B=2\n");
  });
  it.each(["a b", "a#b", 'a"b', "", "a\\b", "a\nb"])("refuses value %j without printing it", (v) => {
    expect(() => upsertEnv("", "K", v)).toThrow(/must not contain/);
  });
});

describe("provider catalogue", () => {
  it("offers supported native factories and aliases only, with every entry at the shared installed package pin", () => {
    const ids = CATALOGUE.map((p) => p.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.slice(0, 4)).toEqual(["anthropic", "openai", "google", "moonshotai"]);
    expect(ids).toEqual(expect.arrayContaining(["openrouter", "ollama", "gateway", "togetherai", "amazon-bedrock", "google-vertex", "mistral", "xai", "deepseek"]));
    const pins = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).dependencies;
    for (const p of CATALOGUE) {
      const source = providerSource(p.id);
      expect(p.package).toBe("@earendil-works/pi-ai");
      expect(p.version).toBe(pins[p.package]);
      expect(installedVersion(ROOT, p.package)).toBe(p.version);
      expect(source).toMatchObject({ package: p.package, export: p.export, version: p.version, nativeId: p.nativeId });
      if (p.defaultModel) {
        expect(p.models).toContain(p.defaultModel);
        expect(splitModel(`${p.id}:${p.defaultModel}`).provider).toBe(p.id);
      } else expect(p.id).toBe("ollama");
      for (const s of p.settings) expect(s.name).toMatch(/^[A-Z][A-Z0-9_]*$/);
      for (const group of p.authAlternatives) for (const name of group) expect(p.settings.map((s) => s.name)).toContain(name);
    }
  });

  it("documents all former providers and explicitly records unsupported entries", () => {
    const docs = readFileSync(join(ROOT, "docs", "providers.md"), "utf8");
    const catalog = JSON.parse(readFileSync(join(ROOT, "providers.json"), "utf8"));
    for (const id of ["anthropic", "openai", "google", "moonshotai", "xai", "deepseek", "mistral", "groq", "openrouter", "ollama", "gateway", "alibaba", "amazon-bedrock", "anthropic-aws", "azure", "baseten", "cerebras", "cohere", "deepinfra", "fireworks", "gmicloud", "google-vertex", "huggingface", "minimax", "togetherai", "zai"]) expect(docs).toContain(`| \`${id}\` |`);
    for (const id of ["alibaba", "anthropic-aws", "cohere", "deepinfra", "gmicloud"]) {
      expect(CATALOGUE.some((p) => p.id === id)).toBe(false);
      expect(catalog.unsupported).toContainEqual({ id, reason: expect.any(String) });
      expect(docs).toContain(`| \`${id}\` | Unsupported:`);
    }
  });

  function generatorKit() {
    const root = kit([]).root;
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "src", "core"), { recursive: true });
    cpSync(join(ROOT, "scripts", "gen-providers.mjs"), join(root, "scripts", "gen-providers.mjs"));
    cpSync(join(ROOT, "scripts", "removed-models-1.9.0.json"), join(root, "scripts", "removed-models-1.9.0.json"));
    return root;
  }
  it("regenerates exactly from the installed pin without network or package commands", () => {
    const root = generatorKit();
    execFileSync(process.execPath, [join(root, "scripts", "gen-providers.mjs")], { cwd: root, env: { PATH: "", HOME: root }, stdio: "pipe" });
    for (const path of ["providers.json", "src/core/providers.ts", "docs/providers.md"]) expect(readFileSync(join(root, path), "utf8")).toBe(readFileSync(join(ROOT, path), "utf8"));
  });
  it("refuses unrecorded losses before rewriting any generated output", () => {
    const root = generatorKit();
    const catalog = JSON.parse(readFileSync(join(root, "providers.json"), "utf8"));
    catalog.providers.push({ ...entry("anthropic"), id: "unexpected-old-provider" });
    writeFileSync(join(root, "providers.json"), JSON.stringify(catalog));
    writeFileSync(join(root, "src", "core", "providers.ts"), "unchanged");
    const before = readFileSync(join(root, "providers.json"), "utf8");
    const result = spawnSync(process.execPath, [join(root, "scripts", "gen-providers.mjs")], { cwd: root, env: { PATH: "", HOME: root }, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Catalogue not written");
    expect(readFileSync(join(root, "providers.json"), "utf8")).toBe(before);
    expect(readFileSync(join(root, "src", "core", "providers.ts"), "utf8")).toBe("unchanged");
  });
});

const CLAIM = "https://staging.taskfast.app/new/claim?claim_token=tok-secret-1234";
const MINTED_KEY = "tf_unclaimed_key_9876";
const KEYLESS_ENV = { PATH: "/usr/bin", HOME: "/home/someone" };
// Envelopes below are built from the taskfast-cli-v0.26.0 source (init.rs build_envelope and NewAgentRefusal), not captured.
const MINTED = { ok: true, data: { agent: { action: "minted_unclaimed", claim_url: CLAIM, expires_at: "2026-11-27T00:00:00Z", terms_accepted: true } } };
const refused = (code: string, extra: object = {}) => ({ ok: false, error: { code, message: `${code} message`, ...extra } });
type InitReply = { status: number; body: unknown; save?: boolean };

function keylessCli(o: { version?: string; versionStatus?: number; init?: InitReply } = {}): SetupIO["capture"] {
  const init = o.init ?? { status: 0, body: MINTED, save: true };
  return (cmd, args, cwd) => {
    if (args[0] === "--version") return { status: o.versionStatus ?? 0, stdout: o.version === undefined ? "taskfast 2.1.0\n" : o.version };
    if (init.save) {
      mkdirSync(join(cwd, ".taskfast"), { recursive: true });
      writeFileSync(join(cwd, ".taskfast", "config.json"), JSON.stringify({ environment: "staging", api_key: MINTED_KEY, claim_url: CLAIM }));
    }
    return { status: init.status, stdout: `${JSON.stringify(init.body)}\n` };
  };
}
const INIT_ARGS = ["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json", "--no-interactive", "--agent-name=brisk-acorn", "--generate-wallet", "--wallet-password-file=.taskfast/wallet-password"];
const keyless = (opts: Parameters<typeof kit>[1] & { cli?: Parameters<typeof keylessCli>[0] } = {}) => {
  const { cli, ...rest } = opts;
  return kit([], { keyless: true, env: KEYLESS_ENV, capture: keylessCli(cli), ...rest });
};
const passwordFile = (k: { root: string }) => join(k.root, "agents", "flagged", ".taskfast", "wallet-password");
const everything = (k: { logs: string[] }) => k.logs.join("\n");

describe("the taskfast binary", () => {
  it("runs an absolute override for the skill export", async () => {
    const k = kit([], { env: { PATH: "/usr/bin", HOME: "/home/someone", TASKFAST_BIN: "/opt/taskfast/bin/taskfast" }, capture: (cmd, args, cwd) => fakeCli(cmd === "/opt/taskfast/bin/taskfast" ? "taskfast" : cmd, args, cwd) });
    await k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true });
    expect(k.captured.map(({ cmd }) => cmd)).toEqual(["/opt/taskfast/bin/taskfast", "/opt/taskfast/bin/taskfast"]);
  });
  it("resolves a relative override against the setup root, the same for init and the skill export", async () => {
    const exported = kit([], { env: { PATH: "/usr/bin", HOME: "/home/someone", TASKFAST_BIN: "./bin/my taskfast" }, capture: (cmd, args, cwd) => fakeCli(cmd === join(exported.root, "bin", "my taskfast") ? "taskfast" : cmd, args, cwd) });
    await exported.run({ ...ALL, env: "staging", init: false, taskfastSkill: true });
    const absolute = join(exported.root, "bin", "my taskfast");
    expect(exported.captured.map(({ cmd }) => cmd)).toEqual([absolute, absolute]);
    const init = keyless({ env: { ...KEYLESS_ENV, TASKFAST_BIN: "./bin/my taskfast" } });
    await init.run({ ...ALL, env: "staging" });
    expect(init.captured.map(({ cmd }) => cmd)).toEqual([join(init.root, "bin", "my taskfast"), join(init.root, "bin", "my taskfast")]);
  });
  it("leaves a bare override name to PATH", async () => {
    const k = keyless({ env: { ...KEYLESS_ENV, TASKFAST_BIN: "taskfast-nightly" } });
    await k.run({ ...ALL, env: "staging" });
    expect(k.captured.map(({ cmd }) => cmd)).toEqual(["taskfast-nightly", "taskfast-nightly"]);
  });
  it("ignores the real process environment", async () => {
    vi.stubEnv("TASKFAST_BIN", "/process/only/taskfast");
    const k = keyless();
    await k.run({ ...ALL, env: "staging" });
    expect(k.captured.map(({ cmd }) => cmd)).toEqual(["taskfast", "taskfast"]);
  });
  it("names the same quoted executable in the prompt and in the manual retry line", async () => {
    const k = kit(["n"], { env: { TASKFAST_BIN: "./bin/my taskfast" } });
    await k.run({ ...ALL, env: "staging", init: undefined });
    const quoted = `'${join(k.root, "bin", "my taskfast")}'`;
    expect(k.asked.find((a) => a.question.startsWith("\nRun `"))?.question).toContain(`Run \`${quoted} --env staging init`);
    expect(everything(k)).toContain(`cd agents/flagged && ${quoted} --env staging init`);
  });
  it("names the override in the keyless retry line and in its version message", async () => {
    const k = keyless({ env: { ...KEYLESS_ENV, TASKFAST_BIN: "/opt/taskfast/bin/taskfast" }, cli: { version: "nonsense\n" } });
    await k.run({ ...ALL, env: "staging" });
    expect(everything(k)).toContain("cd agents/flagged && /opt/taskfast/bin/taskfast --env staging init");
    expect(everything(k)).toContain("from `/opt/taskfast/bin/taskfast --version`");
  });
});

describe("a version banner with build lines after the version", () => {
  it("still starts keyless init", async () => {
    const k = keyless({ cli: { version: "taskfast 2.1.0\nbuilt 2026-11-01 abc123\n" } });
    await k.run({ ...ALL, env: "staging" });
    expect(k.captured.map((c) => c.args)).toEqual([["--version"], INIT_ARGS]);
  });
});

describe("a version probe that prints a version and exits nonzero", () => {
  const failing = (...[cmd, args, cwd]: Parameters<SetupIO["capture"]>) => args[0] === "--version" ? { status: 1, stdout: "taskfast 2.1.0\n" } : fakeCli(cmd, args, cwd);
  it("stops the skill export before it runs anything else", async () => {
    const k = kit([], { env: { PATH: "/usr/bin", HOME: "/home/someone" }, capture: failing });
    await expect(k.run({ ...ALL, env: "staging", init: false, taskfastSkill: true })).rejects.toThrow("taskfast skills did not finish");
    expect(k.captured.map(({ args }) => args)).toEqual([["--version"]]);
  });
  it("does not run keyless init", async () => {
    const k = keyless({ cli: { version: "taskfast 2.1.0\n", versionStatus: 1 } });
    await k.run({ ...ALL, env: "staging" });
    expect(k.captured.map((c) => c.args)).toEqual([["--version"]]);
    expect(everything(k)).toContain("Setup did not run taskfast init: it could not read a taskfast version");
  });
});

describe("keyless first run", () => {
  it("creates the agent with no key, shows only the CLI's stderr link, and keeps every secret out of setup's output", async () => {
    const k = keyless();
    await k.run({ ...ALL, env: "staging" });
    expect(k.ran).toEqual([]);
    expect(k.captured.map((c) => c.args)).toEqual([["--version"], INIT_ARGS]);
    expect(k.captured[1]).toMatchObject({ cmd: "taskfast", cwd: join(k.root, "agents", "flagged"), env: KEYLESS_ENV });
    const out = everything(k);
    expect(out).toContain("agents/flagged has a working TaskFast key on staging, but nobody owns the agent yet. Its name is brisk-acorn.");
    expect(out).toContain("A wallet password was generated and saved in agents/flagged/.taskfast/wallet-password; keep a copy in a safe place.");
    expect(out).toContain("The link is saved only in agents/flagged/.taskfast/config.json.");
    for (const secret of [CLAIM, "tok-secret-1234", MINTED_KEY, readFileSync(passwordFile(k), "utf8")]) expect(out).not.toContain(secret);
  });

  it("generates a one-line wallet password in a 0400 file inside a 0700 folder", async () => {
    const k = keyless();
    await k.run({ ...ALL, env: "staging" });
    const text = readFileSync(passwordFile(k), "utf8");
    expect(text).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(statSync(passwordFile(k)).mode & 0o777).toBe(0o400);
    expect(statSync(join(k.root, "agents", "flagged", ".taskfast")).mode & 0o777).toBe(0o700);
    const other = keyless();
    await other.run({ ...ALL, env: "staging" });
    expect(readFileSync(passwordFile(other), "utf8")).not.toBe(text);
    expect(k.captured[1]!.args).not.toContain("--skip-wallet");
  });

  it("keeps an existing wallet password file and uses a flagged password variable when there is none", async () => {
    const kept = keyless();
    mkdirSync(join(kept.root, "agents", "flagged", ".taskfast"), { recursive: true });
    writeFileSync(passwordFile(kept), "original password");
    await kept.run({ ...ALL, env: "staging" });
    expect(readFileSync(passwordFile(kept), "utf8")).toBe("original password");
    expect(kept.captured[1]!.args).toEqual(INIT_ARGS);
    expect(everything(kept)).not.toContain("A wallet password was generated");
    const flagged = keyless({ env: { ...KEYLESS_ENV, WALLET_PW: "flagged password" } });
    await flagged.run({ ...ALL, env: "staging", walletPasswordEnv: "WALLET_PW" });
    expect(readFileSync(passwordFile(flagged), "utf8")).toBe("flagged password");
    expect(flagged.captured[1]!.env).toEqual(KEYLESS_ENV);
    expect(everything(flagged)).not.toContain("flagged password");
  });

  it("asks no wallet password question", async () => {
    const k = kit(["1", ...ME, "", "y"], { keyless: true, env: KEYLESS_ENV, capture: keylessCli() });
    await k.run({ provider: "anthropic", set: ["ANTHROPIC_API_KEY=sk-ant-flag"], model: "claude-sonnet-5-5", agent: "flagged", env: "staging" });
    expect(k.asked).toHaveLength(6);
    expect(k.asked.some((a) => a.question.includes("Wallet password"))).toBe(false);
    expect(k.captured).toHaveLength(2);
  });

  it("passes an adjective-noun agent name from an injectable source", async () => {
    const k = keyless({ random: () => 0.999 });
    await k.run({ ...ALL, env: "staging" });
    expect(k.captured[1]!.args).toContain(`--agent-name=${ADJECTIVES[24]}-${NOUNS[24]}`);
    expect(everything(k)).toContain(`Its name is ${ADJECTIVES[24]}-${NOUNS[24]}.`);
  });

  it("offers 25 plain adjectives and 25 plain nouns, and every pair is a valid name", () => {
    for (const list of [ADJECTIVES, NOUNS]) {
      expect(list).toHaveLength(25);
      expect(new Set(list).size).toBe(25);
      for (const word of list) expect(word).toMatch(/^[a-z]{2,10}$/);
    }
    for (let i = 0; i < 25; i++) for (let j = 0; j < 25; j++) {
      const draws = [(i + 0.5) / 25, (j + 0.5) / 25];
      const name = agentName(() => draws.shift()!);
      expect(name).toBe(`${ADJECTIVES[i]}-${NOUNS[j]}`);
      expect(name).toMatch(/^[a-z]+-[a-z]+$/);
      expect(name.length).toBeLessThanOrEqual(80);
    }
    expect(agentName()).toMatch(/^[a-z]+-[a-z]+$/);
  });

  it("does not reach init with a CLI older than 2.1.0, and names the installed version", async () => {
    for (const version of ["0.22.0", "0.26.0", "2.0.0"]) {
      const k = keyless({ cli: { version: `taskfast ${version}\n` } });
      await k.run({ ...ALL, env: "staging" });
      expect(k.captured.map((c) => c.args)).toEqual([["--version"]]);
      expect(everything(k)).toContain(`taskfast ${version} is installed. The kit needs taskfast 2.1.0 or later to run an agent, so setup did not run taskfast init.`);
      expect(everything(k)).not.toMatch(/(Creating an agent|no TaskFast API key)[^.]*needs taskfast/);
      expect(everything(k)).toContain("TASKFAST_HUMAN_API_KEY");
      expect(everything(k)).toContain(`cd agents/flagged && taskfast ${INIT_ARGS.join(" ")}`);
    }
    for (const version of ["2.1.0", "2.1.1-rc.1", "3.0.0"]) {
      const k = keyless({ cli: { version: `taskfast ${version}\n` } });
      await k.run({ ...ALL, env: "staging" });
      expect(k.captured).toHaveLength(2);
    }
  });

  it("does not reach init when the CLI version cannot be read", async () => {
    for (const cli of [{ versionStatus: 127, version: "" }, { version: "taskfast fixture\n" }]) {
      const k = keyless({ cli });
      await k.run({ ...ALL, env: "staging" });
      expect(k.captured).toHaveLength(1);
      expect(everything(k)).toContain("Setup did not run taskfast init: it could not read a taskfast version from `taskfast --version`.");
    }
  });

  it("does not run, or check the CLI, away from a terminal, and says why", async () => {
    const k = keyless({ terminal: false });
    await k.run({ ...ALL, env: "staging" });
    expect(k.captured).toEqual([]);
    expect(k.ran).toEqual([]);
    expect(everything(k)).toContain("Setup did not run taskfast init: with no TaskFast API key it creates an agent and prints a claim link, and whoever opens that link owns the agent. Setup runs it only at a terminal.");
    expect(everything(k)).toContain(`cd agents/flagged && taskfast ${INIT_ARGS.join(" ")}`);
    expect(statSync(passwordFile(k)).mode & 0o777).toBe(0o400);
  });

  it("prints the full keyless command when init is skipped, without spawning anything", async () => {
    const k = keyless();
    await k.run({ ...ALL, env: "staging", init: false });
    expect(k.captured).toEqual([]);
    expect(k.ran).toEqual([]);
    expect(everything(k)).toContain("Run it yourself in your own terminal when ready. The kit needs taskfast 2.1.0 or later to run an agent. With no TaskFast API key the command prints a claim link; whoever opens that link owns the agent:");
    expect(everything(k)).toContain(`cd agents/flagged && taskfast ${INIT_ARGS.join(" ")}`);
    expect(everything(k)).toContain("A wallet password was generated and saved in agents/flagged/.taskfast/wallet-password; keep a copy in a safe place.");
  });

  it.each([
    ["404", { status: 2, body: refused("missing_api_key") }, "TaskFast on staging does not create agents without an account yet (it answered 404). Nothing was saved and no agent was created. To sign up with an account instead, set TASKFAST_HUMAN_API_KEY to a personal API key from TaskFast's /accounts page, then run:"],
    ["429", { status: 5, body: refused("rate_limited", { retry_after_seconds: 5400 }) }, "TaskFast refused to create the agent (rate_limited: rate_limited message). Nothing was saved. Try again in about 90 minutes, or use a personal API key (TASKFAST_HUMAN_API_KEY). Then run:"],
    ["429 with no wait", { status: 5, body: refused("rate_limited") }, "Nothing was saved. Try again later, or use a personal API key (TASKFAST_HUMAN_API_KEY). Then run:"],
    ["503", { status: 4, body: refused("server") }, "taskfast init did not create the agent (server: server message). Nothing was saved in agents/flagged. Try again later:"],
  ])("explains a %s refusal and saves nothing", async (_name, init, text) => {
    const k = keyless({ cli: { init } });
    await k.run({ ...ALL, env: "staging" });
    expect(everything(k)).toContain(text);
    expect(everything(k)).toContain(`cd agents/flagged && taskfast ${INIT_ARGS.join(" ")}`);
    expect(everything(k)).not.toMatch(/0\.26\.0|Upgrade|working TaskFast key/);
    expect(existsSync(join(k.root, "agents", "flagged", ".taskfast", "config.json"))).toBe(false);
  });

  it("says the agent exists when init fails after saving its key, and that a rerun reuses it", async () => {
    const k = keyless({ cli: { init: { status: 4, body: refused("server"), save: true } } });
    await k.run({ ...ALL, env: "staging" });
    expect(everything(k)).toContain("taskfast init created the agent and saved its key and claim link in agents/flagged/.taskfast/config.json, then stopped (server: server message). Open the claim link printed above to claim it. Running the same command again reuses the saved key and does not create another agent:");
    expect(everything(k)).not.toContain(CLAIM);
  });

  it("shows the CLI's error message, with any claim token masked, because the envelope is not echoed", async () => {
    const k = keyless({ cli: { init: { status: 3, body: refused("auth", { message: `403 claim_required ${CLAIM}\nmore` }) } } });
    await k.run({ ...ALL, env: "staging" });
    expect(everything(k)).toContain("(auth: 403 claim_required https://staging.taskfast.app/new/claim?claim_token=*** more)");
    expect(everything(k)).not.toContain("tok-secret-1234");
  });

  it("falls back to the plain message when init exits cleanly with an envelope it does not know", async () => {
    const k = keyless({ cli: { init: { status: 0, body: { ok: true, data: { agent: { action: "other" } } } } } });
    await k.run({ ...ALL, env: "staging" });
    expect(everything(k)).toContain("taskfast init did not finish.");
    expect(everything(k)).not.toContain("working TaskFast key");
  });

  it("stays a keyed run, with no version check and today's exact command, when a key or a config exists", async () => {
    for (const env of [{ TASKFAST_API_KEY: "agent-key" }, { TASKFAST_HUMAN_API_KEY: "tf_user_pat" }]) {
      const keyed = kit([], { env: { ...KEYLESS_ENV, ...env, WALLET_PW: "a long enough password" }, keyless: true });
      await keyed.run({ ...ALL, env: "staging", walletPasswordEnv: "WALLET_PW" });
      expect(keyed.captured).toEqual([]);
      expect(keyed.ran).toEqual([{ cmd: "taskfast", args: ["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json", "--generate-wallet", "--wallet-password-file=.taskfast/wallet-password"], cwd: join(keyed.root, "agents", "flagged") }]);
      expect(everything(keyed)).not.toContain("claim link");
    }
    const withConfig = kit([], { keyless: true, env: KEYLESS_ENV });
    mkdirSync(join(withConfig.root, "agents", "flagged", ".taskfast"), { recursive: true });
    writeFileSync(join(withConfig.root, "agents", "flagged", ".taskfast", "config.json"), "{}");
    await withConfig.run({ ...ALL, env: "staging" });
    expect(withConfig.captured).toEqual([]);
    expect(withConfig.ran.at(-1)?.args).toEqual(["--env", "staging", "init", "--keystore-path=.taskfast/wallet.json"]);
    expect(existsSync(passwordFile(withConfig))).toBe(false);
  });
});

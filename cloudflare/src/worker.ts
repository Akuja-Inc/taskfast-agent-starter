// The Cloudflare entry for one owner's agent (#144). The Worker checks Access and
// the console token before any Durable Object is touched; the Agent DO owns the
// store; the Cli Container runs one `taskfast` command per call.
import { mkdirSync } from "node:fs";
import { DurableObject } from "cloudflare:workers";
import { Container } from "@cloudflare/containers";
import { openDurableObjectSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/cloudflare";
import { createAgentModels } from "../../src/core/model.js";
import { parseAgentFile, parseAgentSpec } from "../../src/core/spec.js";
import { ENVS } from "../../src/core/types.js";
// Text modules from the owner's git-ignored cloudflare/agent/ folder (wrangler.jsonc rules).
import agentFile from "../agent/agent.json";
import instructions from "../agent/INSTRUCTIONS.md";
import { accessVerifier } from "./access.js";
import { workerIngress } from "./ingress.js";
import { agentFolder } from "./agent-folder.js";
import { agentHost, RETRY_MS, type AgentHost } from "./host.js";
import { containerCommand } from "./container.js";
import { parseSecrets, type Secrets } from "./secrets.js";

interface Env {
  AGENT: DurableObjectNamespace<Agent>;
  CLI: DurableObjectNamespace<Cli>;
  AGENT_ID: string;
  CLI_ENV: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  CONSOLE_TOKEN: string;
  TASKFAST_CONFIG: string;
  // Provider settings as one JSON object of NAME: value, like the folder's .env.
  MODEL_SETTINGS?: string;
  // The encrypted keystore's JSON and its one-line password; only signing commands get them.
  WALLET_KEYSTORE?: string;
  WALLET_PASSWORD?: string;
  // The signing secret `taskfast webhook register` returned once.
  WEBHOOK_SECRET?: string;
}


export class Cli extends Container {
  defaultPort = 8080;
  sleepAfter = "2m";
}

export class Agent extends DurableObject<Env> {
  host: AgentHost;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const folder = agentFolder();
    let secrets: Secrets | undefined;
    const cli = () => env.CLI.getByName(env.AGENT_ID);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.host = agentHost({
      id: env.AGENT_ID, token: env.CONSOLE_TOKEN, env: ENVS.find((name) => name === env.CLI_ENV),
      load: async (cliEnv) => {
        secrets = parseSecrets(env, cliEnv);
        const spec = parseAgentSpec({ ...parseAgentFile(agentFile), instructions });
        return { spec, models: await createAgentModels(spec.model, { agentDir: folder, settings: secrets.settings }) };
      },
      storage: () => openDurableObjectSqliteStorage(ctx.storage),
      command: containerCommand({
        secrets: () => secrets,
        // One Container instance per agent, addressed only through this binding.
        ready: async () => (await cli().fetch("http://cli/health")).ok,
        call: (body) => cli().fetch("http://cli/run", { method: "POST", body: JSON.stringify(body) }),
      }),
      folder,
      log: (line) => console.log(line),
    });
    // Each new instance opens the store, which turns an interrupted reservation into
    // uncertain, and makes sure a work check is scheduled.
    ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now());
    });
  }
  fetch(request: Request): Promise<Response> { return this.host.fetch(request); }
  // Called by the Worker over RPC after it checked the signature; never public.
  async deliver(body: string): Promise<number> {
    const { status, work } = await this.host.deliver(body);
    // Keep the DO alive until the admitted event's turn finishes.
    if (work) this.ctx.waitUntil(work);
    return status;
  }
  async alarm(): Promise<void> {
    // Schedule the retry before the turn: an alarm cut off by a deploy or its
    // 15-minute limit must still leave a next check, or a quiet agent never wakes.
    await this.ctx.storage.setAlarm(Date.now() + RETRY_MS);
    const delay = await this.host.alarm();
    await this.ctx.storage.setAlarm(Date.now() + delay);
  }
}

// The one module-level state in the Worker: Access keys, kept for the isolate so each
// request does not fetch them again. Everything else is built per request from `env`.
const verifier = accessVerifier();

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    const agent = () => env.AGENT.getByName(env.AGENT_ID);
    return workerIngress({
      access: { teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_AUD }, token: env.CONSOLE_TOKEN, webhookSecret: env.WEBHOOK_SECRET ?? "", verifier,
      deliver: (body) => agent().deliver(body),
      forward: (forwarded) => agent().fetch(forwarded),
    })(request);
  },
} satisfies ExportedHandler<Env>;

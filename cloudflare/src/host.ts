// One marketplace agent inside one Durable Object. The DO is single-instance, so it
// replaces the local owner lock; its SQLite storage holds the whole ledger. Pure of
// `cloudflare:workers`, so Node tests drive it with any Pi storage.
import type { Models } from "@earendil-works/pi-ai";
import type { Storage } from "@earendil-works/pi-durable";
import { join } from "node:path";
import { openMarketplaceAgent, type MarketplaceAgent } from "../../src/core/agent.js";
import { eventProblem } from "../../src/core/event.js";
import type { Command } from "../../src/core/cli.js";
import { POLL_MINUTES } from "../../src/core/spec.js";
import { ENVS, type AgentSpec, type Env, type MarketEvent } from "../../src/core/types.js";
import { consoleRoute, handleConsole, rawPathOf, refuse, searchOf, tokenProblem } from "../../src/console.js";
import { toResponse } from "./ingress.js";

export interface HostOptions {
  id: string;
  token: string;
  env: Env | undefined;
  // Reads and checks agent.json, INSTRUCTIONS.md and the secrets; throws why it cannot.
  load(env: Env): Promise<{ spec: AgentSpec; models: Models }>;
  storage(): Promise<Storage>;
  command: Command;
  folder: string;
  log?: (line: string) => void;
}
export interface AgentHost {
  fetch(request: Request): Promise<Response>;
  // Runs one work check to completion and returns the delay before the next one.
  alarm(): Promise<number>;
  // Admits one verified webhook body durably and returns the status to answer with,
  // and the work it started, which the DO keeps alive until it is idle.
  deliver(body: string): Promise<{ status: number; work?: Promise<void> }>;
  // A DO never closes its agent; tests do.
  close(): Promise<void>;
}

export const RETRY_MS = 60_000;
const INVALID_ENV = `CLI_ENV must be one of ${ENVS.join(", ")}`;

export function agentHost(o: HostOptions): AgentHost {
  const log = (line: string) => o.log?.(`${o.id}: ${line}`);
  let opening: Promise<{ agent: MarketplaceAgent; spec: AgentSpec }> | undefined;
  let failure: string | undefined;
  let role: AgentSpec["role"] | undefined;
  // Concurrent requests share one open; a failure is kept for the console and retried on the next request.
  // Never read: the TaskFast config travels with each Container call.
  const configPath = join(o.folder, ".taskfast", "config.json");
  function open() {
    return opening ??= (async () => {
      const env = o.env;
      if (!env) throw new Error(INVALID_ENV);
      const { spec, models } = await o.load(env);
      role = spec.role;
      const agent = await openMarketplaceAgent({ spec, models, runtime: { env, configPath }, storePath: join(o.folder, "state"), openStorage: () => o.storage(), command: o.command, log });
      failure = undefined;
      void agent.closed.then((end) => {
        if (end.kind !== "failed") return;
        failure = `session failed: ${end.error instanceof Error ? end.error.message : String(end.error)}`;
        log(failure);
        opening = undefined;
      });
      return { agent, spec };
    })().catch((error: unknown) => {
      failure = error instanceof Error ? error.message : String(error);
      log(`stopped: ${failure}`);
      opening = undefined;
      throw error;
    });
  }
  const entry = () => failure === undefined
    ? { id: o.id, generation: 1, state: "ready" as const, ...(role ? { role } : {}) }
    : { id: o.id, generation: 1, state: "stopped" as const, reason: failure, ...(role ? { role } : {}) };

  return {
    async fetch(request) {
      if (request.method !== "GET") return toResponse(refuse(405, "read_only", "this console is read-only for now"));
      const authorization = request.headers.get("authorization");
      const denied = tokenProblem(o.token, authorization);
      if (denied) return toResponse(denied);
      const route = consoleRoute(rawPathOf(request.url));
      if (!route || route.action !== undefined || (route.id !== undefined && route.id !== o.id)) return toResponse(refuse(404, "not_found", "not found"));
      await open().catch(() => {});
      if (!o.env) return toResponse(refuse(503, "host_unavailable", failure ?? INVALID_ENV));
      const opened = failure === undefined && opening ? await opening : undefined;
      const result = await handleConsole(
        { token: o.token, env: o.env, agents: () => opened ? [{ id: o.id, spec: opened.spec, agent: opened.agent }] : [], roster: () => [entry()] },
        { method: "GET", rawPath: rawPathOf(request.url), search: searchOf(request.url), authorization, body: async () => undefined, signal: request.signal },
      );
      return toResponse("stream" in result ? refuse(404, "not_found", "not found") : result);
    },
    async alarm() {
      let opened: Awaited<ReturnType<typeof open>>;
      try { opened = await open(); } catch { return RETRY_MS; }
      const { agent, spec } = opened;
      // The DO may be evicted once no request or alarm is running, so the turn is
      // awaited here rather than left in the background.
      try { await agent.ping(); await agent.waitForIdle(); }
      catch (error) { log(`ping failed: ${error instanceof Error ? error.message : String(error)}`); }
      return (spec.pollIntervalMinutes ?? POLL_MINUTES.default) * 60_000;
    },
    async deliver(body) {
      let event: unknown;
      try { event = JSON.parse(body); } catch { return { status: 400 }; }
      if (typeof event === "object" && event !== null && (event as { event?: unknown }).event === "test") return { status: 200 };
      const problem = eventProblem(event);
      // saved_search_match alerts carry no event_id, so they cannot be deduplicated.
      if (problem) { log(`webhook ignored: ${problem}`); return { status: 200 }; }
      let agent: MarketplaceAgent;
      try { agent = (await open()).agent; } catch { return { status: 503 }; }
      // A 2xx only after durable admission; otherwise the platform retries (3 attempts).
      try { await agent.deliver(event as MarketEvent); }
      catch (error) { log(`webhook not admitted: ${error instanceof Error ? error.message : String(error)}`); return { status: 503 }; }
      // deliver() starts recovery in the background; run it here so the turn is
      // submitted before the DO waits for idle.
      return { status: 200, work: agent.recover().then(() => agent.waitForIdle()).catch(() => {}) };
    },
    async close() {
      const open = opening;
      opening = undefined;
      await (await open?.catch(() => undefined))?.agent.close();
    },
  };
}

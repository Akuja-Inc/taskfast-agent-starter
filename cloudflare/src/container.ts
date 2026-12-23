// The Durable Object's marketplace path (#144 option A): one `taskfast` process per
// command in a stateless Container that only this DO can reach. The Container
// returns the CLI's stdout unchanged, so `cliOutcome` and REFUSED keep their meaning.
import { cliOutcome, exactCommand, signs, type CliResult, type Command } from "../../src/core/cli.js";
import type { ResolvedFile } from "../../src/core/artifacts.js";
import { KIT_COMMANDS, OPTIONAL_SIGNING } from "../../src/core/tools.js";
import type { Runtime } from "../../src/core/types.js";

export const COMMANDS = KIT_COMMANDS;

// What the DO posts to the Container: the argv after `taskfast`, the agent's TaskFast
// config text, and the wallet only for a command that signs. The Container writes
// them to a per-call folder and deletes it.
export interface ContainerCall { args: string[]; config: string; keystore?: string; password?: string; files?: { path: string; base64: string }[] }
export interface ContainerReply { stdout: string; stderr: string; failure?: string; exitCode?: number }
export interface Wallet { keystore: string; password: string }

export function containerCommand(o: { ready(): Promise<boolean>; call(body: ContainerCall): Promise<Response>; secrets(): { config: string; wallet?: Wallet } | undefined }): Command {
  return Object.assign(async (runtime: Runtime, argv: string[], suppliedFiles?: ResolvedFile[]): Promise<CliResult> => {
    const args = [...argv];
    const env = runtime.env;
    const name = exactCommand(args);
    if (!name) return { outcome: "failed", error: "unsupported: invalid command header" };
    const secrets = o.secrets();
    if (!secrets) return { outcome: "failed", error: "config: the agent's secrets are not loaded" };
    const signing = signs(args);
    if (signing && !secrets.wallet && !OPTIONAL_SIGNING.has(name)) return { outcome: "failed", error: "keystore: the WALLET_KEYSTORE and WALLET_PASSWORD secrets are not set" };
    const files = suppliedFiles?.map(({ path, bytes }) => ({ path, base64: bytes.toString("base64") }));
    // A cold or failing Container is found before the command leaves the DO, so it
    // stays a known refusal. The library retries only this readiness, never a request.
    let ready = false;
    try { ready = await o.ready(); } catch { ready = false; }
    if (!ready) return { outcome: "failed", error: "unavailable: the CLI Container did not start" };
    let response: Response;
    // Anything after the request leaves the DO may have reached the server.
    try { response = await o.call({ args: ["--env", env, ...args], config: secrets.config, ...(signing && secrets.wallet ? secrets.wallet : {}), ...(files ? { files } : {}) }); }
    catch (error) { return { outcome: "uncertain", error: `container unreachable: ${error instanceof Error ? error.message : String(error)}` }; }
    if (!response.ok) return { outcome: "uncertain", error: `container answered ${response.status}` };
    let reply: ContainerReply;
    try { reply = await response.json() as ContainerReply; }
    catch { return { outcome: "uncertain", error: "container gave no readable reply" }; }
    return cliOutcome(String(reply.stdout ?? ""), reply.failure, String(reply.stderr ?? ""), { env, args, exitCode: reply.exitCode });
  }, { bytesOnly: true as const });
}

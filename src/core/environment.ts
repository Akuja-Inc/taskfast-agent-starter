import { ENVS, type Env } from "./types.js";

export const ENVIRONMENTS = { production: "prod", staging: "staging", development: "local" } as const satisfies Record<string, Env>;
export type Environment = keyof typeof ENVIRONMENTS;
export function taskfastEnv(name: string): Env {
  const environment = Object.entries(ENVIRONMENTS).find(([key]) => key === name);
  if (!environment) throw new Error(`--env must be production, staging or development, not ${JSON.stringify(name)}`);
  return environment[1];
}

// The released CLI accepts `prod` and also serializes it as `production` in replies.
export const cliEnvironment = (value: unknown): Env | undefined => ENVS.find((env) => env === (value === "production" ? "prod" : value));

export interface TaskfastConfig { env: Env; keystore_path?: unknown }

export function parseTaskfastConfig(raw: string, expected: Env, where = "the TaskFast config", repair = "set its environment to prod, staging or local"): TaskfastConfig {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error(`${where} is not JSON`); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where} is not a JSON object`);
  const config = value as Record<string, unknown>;
  if (config.environment === undefined || config.environment === null) throw new Error(`no environment in ${where}; ${repair}`);
  const env = cliEnvironment(config.environment);
  if (!env) throw new Error(`invalid environment in ${where}; expected prod, staging or local`);
  if (env !== expected) throw new Error(`configured for ${env}, selected ${expected}`);
  if (config.keystore_path === undefined || config.keystore_path === null) return { env };
  return { env, keystore_path: config.keystore_path };
}

import { ENVS, type Env } from "./types.js";

export const ENVIRONMENTS = { production: "prod", staging: "staging", development: "local" } as const satisfies Record<string, Env>;
export type Environment = keyof typeof ENVIRONMENTS;
export function taskfastEnv(name: string): Env {
  const environment = Object.entries(ENVIRONMENTS).find(([key]) => key === name);
  if (!environment) throw new Error(`--env must be production, staging or development, not ${JSON.stringify(name)}`);
  return environment[1];
}

export interface TaskfastConfig { env: Env; keystore_path?: string }

export function parseTaskfastConfig(raw: string, expected: Env, where: string): TaskfastConfig {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new Error(`${where} is not JSON`); }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where} is not a JSON object`);
  const config = value as Record<string, unknown>;
  if (config.environment === undefined || config.environment === null) throw new Error(`no environment in ${where}; set it explicitly with taskfast config set environment prod|staging|local in this folder after checking the account`);
  const named = config.environment === "production" ? "prod" : config.environment;
  const env = ENVS.find((name) => name === named);
  if (!env) throw new Error(`invalid environment in ${where}; expected prod, staging or local`);
  if (env !== expected) throw new Error(`configured for ${env}, selected ${expected}`);
  const path = config.keystore_path;
  if (path === undefined || path === null) return { env };
  if (typeof path !== "string") throw new Error(`keystore_path in ${where} must be a string`);
  return { env, keystore_path: path };
}

import { describe, expect, it } from "vitest";
import { parseSecrets } from "./secrets.js";

const config = JSON.stringify({ environment: "staging", api_key: "k", keystore_path: ".taskfast/wallet.json" });
const keystore = JSON.stringify({ version: 3, crypto: {} });
const CLI_ENV = "staging";

describe("parseSecrets", () => {
  it("reads the config alone, with no wallet", () => {
    expect(parseSecrets({ CLI_ENV, TASKFAST_CONFIG: config })).toEqual({ env: "staging", config, settings: {} });
  });
  it("reads model settings and the wallet", () => {
    expect(parseSecrets({ CLI_ENV, TASKFAST_CONFIG: config, MODEL_SETTINGS: '{"ANTHROPIC_API_KEY":"x"}', WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "correct horse battery" }))
      .toEqual({ env: "staging", config, settings: { ANTHROPIC_API_KEY: "x" }, wallet: { keystore, password: "correct horse battery" } });
  });
  it("reads production in the config as prod", () => {
    const text = JSON.stringify({ environment: "production" });
    expect(parseSecrets({ CLI_ENV: "prod", TASKFAST_CONFIG: text })).toEqual({ env: "prod", config: text, settings: {} });
  });
  it.each([
    ["no CLI_ENV", { TASKFAST_CONFIG: config }, "CLI_ENV must be one of prod, staging, local"],
    ["a CLI_ENV that is not a CLI name", { CLI_ENV: "production", TASKFAST_CONFIG: config }, "CLI_ENV must be one of prod, staging, local"],
    ["no config", { CLI_ENV }, "the TASKFAST_CONFIG secret is missing"],
    ["a config that is not JSON", { CLI_ENV, TASKFAST_CONFIG: "{" }, "the TASKFAST_CONFIG secret is not JSON"],
    ["a config that is an array", { CLI_ENV, TASKFAST_CONFIG: "[]" }, "the TASKFAST_CONFIG secret is not a JSON object"],
    ["a config with no environment", { CLI_ENV, TASKFAST_CONFIG: JSON.stringify({ api_key: "sk-SYNTHETIC" }) }, "no environment in the TASKFAST_CONFIG secret; set it explicitly with taskfast config set environment prod|staging|local in this folder after checking the account"],
    ["a config with an invalid environment", { CLI_ENV, TASKFAST_CONFIG: JSON.stringify({ environment: "synthetic-secret" }) }, "invalid environment in the TASKFAST_CONFIG secret; expected prod, staging or local"],
    ["a config for another environment", { CLI_ENV: "prod", TASKFAST_CONFIG: config }, "configured for staging, selected prod"],
    ["settings that are not strings", { CLI_ENV, TASKFAST_CONFIG: config, MODEL_SETTINGS: '{"A":1}' }, "the MODEL_SETTINGS secret must map names to strings"],
    ["a keystore without a password", { CLI_ENV, TASKFAST_CONFIG: config, WALLET_KEYSTORE: keystore }, "set both WALLET_KEYSTORE and WALLET_PASSWORD, or neither"],
    ["a password without a keystore", { CLI_ENV, TASKFAST_CONFIG: config, WALLET_PASSWORD: "pw" }, "set both WALLET_KEYSTORE and WALLET_PASSWORD, or neither"],
    ["a keystore that is not JSON", { CLI_ENV, TASKFAST_CONFIG: config, WALLET_KEYSTORE: "nope", WALLET_PASSWORD: "pw" }, "the WALLET_KEYSTORE secret is not JSON"],
    ["a password on two lines", { CLI_ENV, TASKFAST_CONFIG: config, WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "a\nb" }, "the WALLET_PASSWORD secret must be one line"],
    ["a config with an absolute keystore path", { CLI_ENV, TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "/home/me/wallet.json" }), WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "pw" }, 'TASKFAST_CONFIG must have keystore_path ".taskfast/wallet.json" to sign'],
  ])("refuses %s", (_name, env, reason) => {
    let error: Error | undefined;
    try { parseSecrets(env); } catch (e) { error = e as Error; }
    expect(error?.message).toBe(reason);
    expect(error?.message).not.toMatch(/synthetic|SYNTHETIC/);
  });
});

import { describe, expect, it } from "vitest";
import { parseSecrets } from "./secrets.js";

const config = JSON.stringify({ environment: "staging", api_key: "k", keystore_path: ".taskfast/wallet.json" });
const keystore = JSON.stringify({ version: 3, crypto: {} });

describe("parseSecrets", () => {
  it("reads the config alone, with no wallet", () => {
    expect(parseSecrets({ TASKFAST_CONFIG: config }, "staging")).toEqual({ config, settings: {} });
  });
  it("reads model settings and the wallet", () => {
    expect(parseSecrets({ TASKFAST_CONFIG: config, MODEL_SETTINGS: '{"ANTHROPIC_API_KEY":"x"}', WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "correct horse battery" }, "staging"))
      .toEqual({ config, settings: { ANTHROPIC_API_KEY: "x" }, wallet: { keystore, password: "correct horse battery" } });
  });
  it("reads production in the config as prod", () => {
    const text = JSON.stringify({ environment: "production" });
    expect(parseSecrets({ TASKFAST_CONFIG: text }, "prod")).toEqual({ config: text, settings: {} });
  });
  it("accepts a folder-relative keystore path that is not used for signing", () => {
    const text = JSON.stringify({ environment: "staging", keystore_path: "other/wallet.json" });
    expect(parseSecrets({ TASKFAST_CONFIG: text }, "staging")).toEqual({ config: text, settings: {} });
  });
  it("signs with a file: reference to the kit's keystore path, as portableReference accepts it", () => {
    const text = JSON.stringify({ environment: "staging", api_key: "k", keystore_path: "file:.taskfast/wallet.json" });
    expect(parseSecrets({ TASKFAST_CONFIG: text, WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "pw" }, "staging").wallet).toEqual({ keystore, password: "pw" });
  });
  it("refuses a config for another environment than the one selected", () => {
    expect(() => parseSecrets({ TASKFAST_CONFIG: config }, "prod")).toThrow("configured for staging, selected prod");
  });
  it.each([
    ["no config", {}, "the TASKFAST_CONFIG secret is missing"],
    ["a config that is not JSON", { TASKFAST_CONFIG: "{" }, "the TASKFAST_CONFIG secret is not JSON"],
    ["a config that is an array", { TASKFAST_CONFIG: "[]" }, "the TASKFAST_CONFIG secret is not a JSON object"],
    ["a config with no environment", { TASKFAST_CONFIG: JSON.stringify({ api_key: "sk-SYNTHETIC" }) }, "no environment in the TASKFAST_CONFIG secret; add an environment (prod, staging or local) to the TASKFAST_CONFIG secret and redeploy"],
    ["a config with an invalid environment", { TASKFAST_CONFIG: JSON.stringify({ environment: "synthetic-secret" }) }, "invalid environment in the TASKFAST_CONFIG secret; expected prod, staging or local"],
    ["settings that are not strings", { TASKFAST_CONFIG: config, MODEL_SETTINGS: '{"A":1}' }, "the MODEL_SETTINGS secret must map names to strings"],
    ["a keystore without a password", { TASKFAST_CONFIG: config, WALLET_KEYSTORE: keystore }, "set both WALLET_KEYSTORE and WALLET_PASSWORD, or neither"],
    ["a password without a keystore", { TASKFAST_CONFIG: config, WALLET_PASSWORD: "pw" }, "set both WALLET_KEYSTORE and WALLET_PASSWORD, or neither"],
    ["a keystore that is not JSON", { TASKFAST_CONFIG: config, WALLET_KEYSTORE: "nope", WALLET_PASSWORD: "pw" }, "the WALLET_KEYSTORE secret is not JSON"],
    ["a password on two lines", { TASKFAST_CONFIG: config, WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "a\nb" }, "the WALLET_PASSWORD secret must be one line"],
    ["a config with an absolute keystore path", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "/home/me/wallet.json" }), WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "pw" }, "keystore_path in the TASKFAST_CONFIG secret must use a nonempty folder-relative path"],
    ["an absolute keystore path with no wallet secrets", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "/home/me/wallet.json" }) }, "keystore_path in the TASKFAST_CONFIG secret must use a nonempty folder-relative path"],
    ["a keystore path that climbs out of the folder", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "../wallet.json" }) }, "keystore_path in the TASKFAST_CONFIG secret must refer to a file inside the agent folder without parent traversal"],
    ["a keystore path that is not text", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: 7 }) }, "keystore_path in the TASKFAST_CONFIG secret must use a nonempty folder-relative path"],
    ["an empty keystore path", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "" }) }, "keystore_path in the TASKFAST_CONFIG secret must use a nonempty folder-relative path"],
    ["a home-directory keystore path", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "~/wallet.json" }) }, "keystore_path in the TASKFAST_CONFIG secret must use a nonempty folder-relative path"],
    ["a bare home-directory keystore path", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "~" }) }, "keystore_path in the TASKFAST_CONFIG secret must use a nonempty folder-relative path"],
    ["a file: absolute keystore path", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "file:/home/me/wallet.json" }) }, "keystore_path in the TASKFAST_CONFIG secret must use a nonempty folder-relative path"],
    ["a relative keystore path other than the kit's, to sign", { TASKFAST_CONFIG: JSON.stringify({ environment: "staging", keystore_path: "other/wallet.json" }), WALLET_KEYSTORE: keystore, WALLET_PASSWORD: "pw" }, 'TASKFAST_CONFIG must have keystore_path ".taskfast/wallet.json" to sign'],
  ])("refuses %s", (_name, env, reason) => {
    let error: Error | undefined;
    try { parseSecrets(env, "staging"); } catch (e) { error = e as Error; }
    expect(error?.message).toBe(reason);
    expect(error?.message).not.toMatch(/synthetic|SYNTHETIC/);
  });
});

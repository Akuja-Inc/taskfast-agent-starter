import { expect, it } from "vitest";
import { ENVIRONMENTS, parseTaskfastConfig, taskfastEnv } from "./environment.js";

it("maps only the kit environment names to TaskFast", () => {
  expect(["production", "staging", "development"].map(taskfastEnv)).toEqual(["prod", "staging", "local"]);
  for (const other of ["dev", "prod", "local"]) expect(() => taskfastEnv(other)).toThrow(/--env must be/);
});

it("lists the kit names", () => {
  expect(Object.keys(ENVIRONMENTS)).toEqual(["production", "staging", "development"]);
});

const where = "the config";
const repair = "repair it here";
const missing = "no environment in the config; repair it here";
const invalid = "invalid environment in the config; expected prod, staging or local";

it("reads a pinned environment and the keystore path", () => {
  expect(parseTaskfastConfig(JSON.stringify({ environment: "staging", api_key: "k" }), "staging", where, repair)).toEqual({ env: "staging" });
  expect(parseTaskfastConfig(JSON.stringify({ environment: "local", keystore_path: ".taskfast/wallet.json" }), "local", where, repair)).toEqual({ env: "local", keystore_path: ".taskfast/wallet.json" });
  expect(parseTaskfastConfig(JSON.stringify({ environment: "prod", keystore_path: null }), "prod", where, repair)).toEqual({ env: "prod" });
});

it("reads the CLI's production alias as prod", () => {
  expect(parseTaskfastConfig(JSON.stringify({ environment: "production" }), "prod", where, repair).env).toBe("prod");
  expect(() => parseTaskfastConfig(JSON.stringify({ environment: "production" }), "staging", where, repair)).toThrow("configured for prod, selected staging");
});

it.each([
  ["no environment", {}, missing],
  ["a null environment", { environment: null }, missing],
  ["an empty environment", { environment: "" }, invalid],
  ["development", { environment: "development" }, invalid],
  ["a number", { environment: 7 }, invalid],
  ["a list", { environment: ["staging", "prod"] }, invalid],
  ["an unknown name", { environment: "synthetic-secret" }, invalid],
  ["another environment", { environment: "local" }, "configured for local, selected prod"],
])("refuses %s without quoting the file", (_name, config, reason) => {
  let error: Error | undefined;
  try { parseTaskfastConfig(JSON.stringify({ ...config, api_key: "sk-SYNTHETIC" }), "prod", where, repair); } catch (e) { error = e as Error; }
  expect(error?.message).toBe(reason);
  expect(error?.message).not.toMatch(/synthetic|SYNTHETIC/);
});

it.each([
  ["text that is not JSON", '{"api_key":"sk-SYNTHETIC",', "the config is not JSON"],
  ["an array", "[]", "the config is not a JSON object"],
  ["null", "null", "the config is not a JSON object"],
  ["a string", '"sk-SYNTHETIC"', "the config is not a JSON object"],
])("refuses %s without quoting the file", (_name, raw, reason) => {
  let error: Error | undefined;
  try { parseTaskfastConfig(raw, "prod", where, repair); } catch (e) { error = e as Error; }
  expect(error?.message).toBe(reason);
});

it("leaves the wallet reference to the host that opens the agent", () => {
  expect(parseTaskfastConfig(JSON.stringify({ environment: "prod", keystore_path: 7 }), "prod", where, repair)).toEqual({ env: "prod", keystore_path: 7 });
  expect(parseTaskfastConfig(JSON.stringify({ environment: "prod", keystore_path: "" }), "prod", where, repair)).toEqual({ env: "prod", keystore_path: "" });
});

it("states only the fact in the shared message, and adds the host's repair line", () => {
  expect(() => parseTaskfastConfig("{}", "prod", where, "update the secret")).toThrow("no environment in the config; update the secret");
});

it("works with the two arguments the issue names, with neutral diagnostics", () => {
  expect(parseTaskfastConfig(JSON.stringify({ environment: "prod" }), "prod")).toEqual({ env: "prod" });
  const message = (raw: string) => { try { parseTaskfastConfig(raw, "prod"); } catch (e) { return (e as Error).message; } return ""; };
  expect(message("{")).toBe("the TaskFast config is not JSON");
  expect(message("[]")).toBe("the TaskFast config is not a JSON object");
  expect(message("{}")).toBe("no environment in the TaskFast config; set its environment to prod, staging or local");
  expect(message('{"environment":"x"}')).toBe("invalid environment in the TaskFast config; expected prod, staging or local");
  expect(message("{}")).not.toContain("undefined");
});

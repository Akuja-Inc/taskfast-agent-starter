import { expect, it } from "vitest";
import { ENVIRONMENTS, taskfastEnv } from "./environment.js";

it("maps only the kit environment names to TaskFast", () => {
  expect(["production", "staging", "development"].map(taskfastEnv)).toEqual(["prod", "staging", "local"]);
  for (const other of ["dev", "prod", "local"]) expect(() => taskfastEnv(other)).toThrow(/--env must be/);
});

it("lists the kit names", () => {
  expect(Object.keys(ENVIRONMENTS)).toEqual(["production", "staging", "development"]);
});

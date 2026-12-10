import { compile, type Schema } from "@earendil-works/pi-schema";
import { expect, it } from "vitest";
import { parameters } from "../src/core/agent.js";
import { skillCapability } from "../src/core/skills.js";
import { TOOLS } from "../src/core/tools.js";

const unknownField = (schema: unknown, valid: Record<string, unknown>) =>
  compile(schema as Schema).errors({ ...valid, notAField: 1 }).some((e) => e.keyword === "additionalProperties");

it("tool input schemas refuse unknown fields, as additionalProperties: false did (AGENTS.md: model values never become flags)", () => {
  for (const [name, spec] of Object.entries(TOOLS)) {
    const valid = Object.fromEntries(spec.schema.required.map((field) => [field, spec.schema.properties[field].enum?.[0] ?? (spec.schema.properties[field].type === "number" ? 1 : "x")]));
    expect(unknownField(parameters(spec.schema), valid), name).toBe(true);
  }
});

it("skill_read input schema refuses unknown fields", () => {
  const [tool] = skillCapability([{ name: "s" } as never]).tools;
  expect(unknownField(tool.parameters, { skill: "s" })).toBe(true);
});

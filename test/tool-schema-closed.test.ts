import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { expect, it } from "vitest";
import { parameters } from "../src/core/agent.js";
import { skillCapability } from "../src/core/skills.js";
import { TOOLS } from "../src/core/tools.js";

const refuses = (name: string, schema: unknown, valid: Record<string, unknown>) =>
  expect(() => validateToolArguments({ name, parameters: schema } as never, { name, arguments: { ...valid, notAField: 1 } } as never)).toThrow(/notAField/);

it("tool input schemas refuse unknown fields through validateToolArguments, as additionalProperties: false did (AGENTS.md: model values never become flags)", () => {
  for (const [name, spec] of Object.entries(TOOLS)) {
    const valid = Object.fromEntries(spec.schema.required.map((field) => [field, spec.schema.properties[field].enum?.[0] ?? (spec.schema.properties[field].type === "number" ? 1 : "x")]));
    refuses(name, parameters(spec.schema), valid);
  }
});

it("skill_read input schema refuses unknown fields through validateToolArguments", () => {
  const [tool] = skillCapability([{ name: "s" } as never]).tools;
  refuses("skill_read", tool.parameters, { skill: "s" });
});

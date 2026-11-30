import { expect, it } from "vitest";
import { capabilityRules } from "../src/console-capabilities-page.js";
import { consoleProjection } from "../src/console-projection.js";
import { TOOLS } from "../src/core/tools.js";

const rebuilt = <T>(factory: () => T): T => new Function(`return (${factory.toString()})()`)() as T;
const SHARED = { consoleProjection, capabilityRules } as const;

it.each(Object.entries(SHARED))("%s runs from its own source with no imports or script terminator", (_name, factory) => {
  const source = factory.toString();
  expect(source).not.toContain("</script");
  expect(source).not.toMatch(/\bimport\b/);
});

it("builds the same projection from its source as from the import", () => {
  const copy = rebuilt(consoleProjection), original = consoleProjection();
  expect(copy.MONEY_TOOLS).toEqual(original.MONEY_TOOLS);
  expect(copy.frozen).toEqual(original.frozen);
  expect(copy.TASK_GROUPS).toEqual(original.TASK_GROUPS);
  expect(copy.replyKey({ id: "t" }, { calls: [] }, 2)).toBe(original.replyKey({ id: "t" }, { calls: [] }, 2));
  expect(copy.specBody({ role: "poster" } as never, undefined)).toEqual(original.specBody({ role: "poster" } as never, undefined));
  expect(Object.keys(TOOLS)).toEqual(expect.arrayContaining([...copy.MONEY_TOOLS]));
});

it("builds the same capability rules from its source as from the import", () => {
  const copy = rebuilt(capabilityRules), original = capabilityRules();
  expect(copy.unavailable).toEqual(original.unavailable);
  const body = { files: [{ path: "a/SKILL.md", text: "x".repeat(300_000) }] };
  expect(copy.importProblem(body)).toBe(original.importProblem(body));
  expect(copy.importProblem(body)).not.toBeNull();
});

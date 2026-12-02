import { expect, it } from "vitest";
import { capabilityRules } from "../src/console-capabilities-page.js";
import { consoleDrafts } from "../src/console-drafts.js";
import { consoleProjection } from "../src/console-projection.js";
import { consoleSession } from "../src/console-session.js";
import { TOOLS } from "../src/core/tools.js";

const rebuilt = <T>(factory: () => T): T => new Function(`return (${factory.toString()})()`)() as T;
const SHARED = { consoleProjection, capabilityRules, consoleSession, consoleDrafts } as const;

it.each(Object.entries(SHARED))("%s runs from its own source with no imports or script terminator", (_name, factory) => {
  const source = (factory as () => unknown).toString();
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

it("builds a session from its source that keeps identity and tracks rows like the import", async () => {
  const run = async (build: typeof consoleSession) => {
    const calls: unknown[] = [];
    let n = 0;
    const session = build({ request: async (method, path, body) => { calls.push([method, path, body]); if (calls.length === 1) throw new Error("lost"); return null; }, id: () => `id-${++n}` });
    await session.send("shop", "hello", "followUp");
    await session.send("shop", " hello ", "steer");
    await session.withdraw("shop", "a");
    const gone = session.observe("shop", []);
    return { calls, gone, state: session.state() };
  };
  const copy = await run(new Function("return " + consoleSession.toString())() as typeof consoleSession);
  expect(copy).toEqual(await run(consoleSession));
  expect(copy.gone).toEqual(["a"]);
});

it("builds drafts from its source that issue ids, requests and acks like the import", () => {
  const run = (build: typeof consoleDrafts) => {
    let n = 0;
    const drafts = build({ id: () => `d${++n}` });
    const draft = drafts.open("edit", { list: "orders", kind: "edit", target: { index: 1, expect: "Old", revision: 7 }, text: "Old" }, () => true)!;
    drafts.type(draft.id, "New");
    const request = drafts.submit(draft.id);
    drafts.type(draft.id, "Newer");
    return { request, ack: drafts.ack(draft.id, { ok: true }), next: drafts.submit(draft.id), dirty: drafts.dirty() };
  };
  const copy = run(new Function("return " + consoleDrafts.toString())() as typeof consoleDrafts);
  expect(copy).toEqual(run(consoleDrafts));
  expect(copy.next!.body).toEqual({ expect: "New", text: "Newer", revision: 8 });
});

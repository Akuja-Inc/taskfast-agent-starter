import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { CapabilityManager } from "../src/capabilities.js";

const dirs: string[] = [];
const managers: CapabilityManager[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.close()));
  dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
});
const files = [{ path: "sample/SKILL.md", text: "---\nname: sample\ndescription: A sample skill\n---\nGuidance only." }];
function setup(activate: ConstructorParameters<typeof CapabilityManager>[0]["activate"] = async () => {}) {
  const dir = mkdtempSync(join(tmpdir(), "capability-order-"));
  dirs.push(dir);
  const m = new CapabilityManager({ agentDir: dir, env: "staging", activate });
  managers.push(m);
  return { dir, m, revision: async () => (await m.view()).revision };
}
const status = async (work: Promise<unknown>) => work.then(() => 200, (error: { status?: number }) => error.status ?? 500);

it("parses a request body before any gate, so a malformed one is a 400 even when stale, in progress or after a manual edit, and a valid replay still answers first", async () => {
  let release = () => {};
  const { dir, m, revision } = setup(() => new Promise<void>((resolve) => { release = resolve; }));
  const staged = await m.command("stage-skill", { revision: await revision(), files, replace: false, enabled: true });
  expect(await status(m.command("stage-skill", { revision: staged.revision, files, replace: false, enabled: true, extra: 1 }))).toBe(400);
  expect(await status(m.command("stage-skill", { revision: "stale", files, replace: false, enabled: "yes", extra: 1 }))).toBe(400);
  expect(await status(m.command("stage-skill", { revision: "stale", files, replace: false, enabled: true }))).toBe(409);
  expect(await status(m.command("nonsense", { revision: staged.revision }))).toBe(400);
  expect(await status(m.command("nonsense", { revision: "stale" }))).toBe(400);
  const body = { revision: staged.revision, requestId: "order" };
  expect((await m.command("apply", body)).apply.state).toBe("waiting");
  expect(await status(m.command("apply", body))).toBe(200);
  expect(await status(m.command("apply", { ...body, extra: 1 }))).toBe(400);
  expect(await status(m.command("apply", { ...body, revision: "other" }))).toBe(409);
  expect(await status(m.command("stage-skill", { revision: staged.revision, files, replace: false, enabled: "yes" }))).toBe(400);
  expect(await status(m.command("stage-skill", { revision: staged.revision, files, replace: false, enabled: true }))).toBe(409);
  await m.command("cancel", { revision: staged.revision, requestId: "order" });
  release();
  await vi.waitFor(async () => expect((await m.view()).apply.state).toBe("cancelled"));
  writeFileSync(join(dir, "mcp.json"), '{"servers":{}}');
  const now = await revision();
  expect(await status(m.command("stage-skill", { revision: now, files, replace: false, enabled: "yes" }))).toBe(400);
  expect(await status(m.command("stage-skill", { revision: now, files, replace: false, enabled: true }))).toBe(409);
});

const validBody: Record<string, Record<string, unknown>> = {
  apply: { requestId: "extra-field-apply" }, cancel: { requestId: "extra-field-cancel" }, discard: {}, "preview-taskfast": {},
  "discard-item": { kind: "skill", name: "sample" },
  "stage-skill": { files, replace: false, enabled: true }, "taskfast-skill": { replace: false, enabled: true },
  skill: { name: "sample", operation: "enable" }, "remove-server": { name: "docs" }, "remove-credential": { name: "DOCS_TOKEN" },
  test: { name: "docs", config: { command: "node", args: [] }, secrets: {}, consent: true },
  server: { name: "docs", config: { command: "node", args: [] }, secrets: {}, enabled: false, approved: [] },
};
it.each(Object.keys(validBody))("refuses %s only because of one extra field", async (action) => {
  const { m, revision } = setup();
  const body = { revision: await revision(), ...validBody[action] };
  const message = (work: Promise<unknown>) => work.then(() => "accepted", (error: Error) => error.message);
  expect(await message(m.command(action, { ...body, unexpected: 1 }))).toBe("Unexpected request field");
  expect(await message(m.command(action, body))).not.toBe("Unexpected request field");
});
it("refuses an unknown action as a 400", async () => {
  const { m, revision } = setup();
  expect(await status(m.command("invented", { revision: await revision() }))).toBe(400);
});

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi } from "vitest";
import { CapabilityManager } from "../src/capabilities.js";
import { openAgentKit } from "./agent-kit.js";

it("publishes a staged skill through a real idle store reopen without losing a completed action or Pause", async (test) => {
  let dispatches = 0;
  const kit = await openAgentKit(test, { replies: [[["task", "claim", "--", "11111111-1111-4111-8111-111111111111"], () => { dispatches++; return { outcome: "ok" }; }]] });
  const { dir, faux } = kit;
  let agent = kit.agent;
  const manager = new CapabilityManager({
    agentDir: dir, env: "staging", active: false,
    activate: async (apply) => {
      const release = await agent.quiesce(apply.signal);
      try {
        await apply.stage();
        await agent.close();
        agent = (await openAgentKit(test, { dir, faux, startHeld: true })).agent;
        apply.verify();
        await apply.commit();
        await agent.releaseInitialHold();
      } finally { await release(); }
    },
  });
  try {
    await manager.markActive();
    faux.setResponses([fauxAssistantMessage([fauxToolCall("task_claim", { task_id: "11111111-1111-4111-8111-111111111111" })], { stopReason: "toolUse" }), fauxAssistantMessage("Claimed.")]);
    await agent.ping(); await agent.waitForIdle();
    await agent.operator.setPaused(true);
    const before = await agent.status();
    expect(dispatches).toBe(1);
    const initial = await manager.view();
    const staged = await manager.command("stage-skill", { revision: initial.revision, files: [{ path: "research/SKILL.md", text: "---\nname: research\ndescription: Review task references\n---\nRead carefully.\n" }], enabled: true, replace: false });
    await manager.command("apply", { revision: staged.revision, requestId: "activate-real-store" });
    await vi.waitFor(async () => expect((await manager.view()).apply.state).toBe("succeeded"));
    expect(existsSync(join(dir, ".agents/skills/research/SKILL.md"))).toBe(true);
    expect((await manager.view()).activeSkills.map(({ name }) => name)).toEqual(["research"]);
    expect(await agent.status()).toEqual(before);
    expect((await agent.operator.state()).paused).toBe(true);
    expect(dispatches).toBe(1);
  } finally { await manager.close(); }
});

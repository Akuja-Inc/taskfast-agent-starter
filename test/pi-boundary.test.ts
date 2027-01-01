import { copyFileSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { openAgentStorage } from "../src/core/storage.js";
import { openAgentKit } from "./agent-kit.js";
import { workTranscript } from "./work-conversation.js";

// The fixture beside this suite is a real 1.1.0 store killed mid-write; see its
// README. Reopening it under the pinned version is the upgrade's real contract.
const context = BACKGROUND_CONTEXT;
const agentId = "33333333-3333-4333-8333-333333333333";
const first = { title: "Edit the guide", description: "Copy edit the short guide.", budget: "10.00", pickup_deadline_hours: 24 };
const second = { ...first, title: "Edit another guide" };

it("reopens the 1.1.0 store: migrates the interrupted write, keeps the policy and never re-dispatches it", async (test) => {
  const faux = fauxProvider({ models: [{ id: "test" }] });
  faux.setResponses([fauxAssistantMessage("The interrupted post is not repeated.")]);
  const calls: string[][] = [];
  const { agent, dir } = await openAgentKit(test, {
    faux, spec: { limits: { dailyUsd: 10, perJobUsd: 4 } },
    replies: [[["me"], () => { calls.push(["me"]); return { outcome: "ok", data: { profile: { id: agentId } } }; }]],
    openStorage: (file) => {
      copyFileSync(new URL("./fixtures/pi-1.1.0-store/state.sqlite", import.meta.url), file);
      return openAgentStorage(file);
    },
  });
  const storePath = join(dir, "state.sqlite");
  await agent.waitForIdle();
  const tools = await agent.conversation.commit((tx) => tx.scanTasks({ conversationId: agent.conversation.id, kind: "pi.tool" }, 10), context);
  expect(tools.items.map((task) => task.state.status)).toEqual(tools.items.map(() => "terminal"));
  expect(tools.items.map((task) => task.version)).toEqual([1, 1, 4]);
  expect((tools.items[2].input as { kind: string }).kind).toBe("model");
  // The interrupted reservation became uncertain; nothing re-dispatched, spend and notes survived.
  const settled = await agent.status();
  expect(settled.identity).toEqual({ env: "staging", agentId });
  expect(settled.memory).toEqual(["Keep the guide concise."]);
  expect(Object.values(settled.actions).map((action) => action.status).sort()).toEqual(["done", "uncertain"]);
  expect(Object.values(settled.spend)).toEqual([6]);
  expect(calls).toEqual([["me"]]);
  // A second owner of the same store is still refused under the new pin.
  await expect(openAgentStorage(storePath)).rejects.toThrow(/already owned/);
  // Even an explicit repeat of both writes changes nothing: one is done, one uncertain.
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("post_task", first), fauxToolCall("post_task", second)], { stopReason: "toolUse" }),
    fauxAssistantMessage("Neither post repeats"),
  ]);
  await agent.ping();
  await agent.waitForIdle();
  expect(calls.filter((args) => args[0] === "post")).toEqual([]);
  const after = await agent.status();
  expect(Object.values(after.actions).map((action) => action.status).sort()).toEqual(["done", "uncertain"]);
  expect(Object.values(after.spend)).toEqual([6]);
  const transcript = JSON.stringify(await workTranscript(agent));
  expect(transcript).toContain("already done");
  expect(transcript).toContain("outcome unknown");
}, 30_000);

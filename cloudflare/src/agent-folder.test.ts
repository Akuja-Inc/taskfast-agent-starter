import { expect, it } from "vitest";
import { agentFolder } from "./agent-folder.js";

it("keeps the deployed agent folder fixed", () => {
  expect(agentFolder()).toBe("/tmp/agent");
});

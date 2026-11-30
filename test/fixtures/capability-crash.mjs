// Stages a capability change, then stops with the journal half published, so the
// parent can SIGKILL it. Offline: no model, no marketplace command.
import { CapabilityManager } from "../../dist/src/capabilities.js";
import { openAgentStorage } from "../../dist/src/core/storage.js";
import { join } from "node:path";

const [dir] = process.argv.slice(2);
const store = await openAgentStorage(join(dir, ".pi-state", "staging", "state.sqlite"));
const manager = new CapabilityManager({
  agentDir: dir, env: "staging",
  activate: async (apply) => {
    await apply.stage();
    process.send({ kind: "staged" });
    await new Promise(() => { setInterval(() => {}, 1000); });
  },
});
const files = [{ path: "sample/SKILL.md", text: "---\nname: sample\ndescription: A sample skill\n---\nGuidance only." }];
const staged = await manager.command("stage-skill", { revision: (await manager.view()).revision, files, replace: false, enabled: true });
await manager.command("apply", { revision: staged.revision, requestId: "crash" });
void store;

import { spawn } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { consoleLink } from "./console-link.js";

const ROOT = join(import.meta.dirname, "..");
const LINK_DEADLINE_MS = 10_000;

it("the environment demo host answers its Capabilities request with 200", async () => {
  const child = spawn(process.execPath, [join(ROOT, "test", "fixtures", "environment-host.mjs")], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const link = await consoleLink(child.stdout, LINK_DEADLINE_MS);
    const headers = { authorization: `Bearer ${link.hash.slice("#token=".length)}` };
    await expect.poll(async () => (await fetch(new URL("/api/agents", link), { headers }).then((r) => r.json()) as { agents: { id: string; state: string }[] }).agents.find((agent) => agent.id === "local-editor")?.state).toBe("ready");
    expect((await fetch(new URL("/api/agents/local-editor/capabilities", link), { headers })).status).toBe(200);
  } finally { child.kill(); }
}, 30_000);

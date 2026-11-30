import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

it("the environment demo host answers its Capabilities request with 200", async () => {
  execFileSync(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.build.json"], { cwd: ROOT });
  const child = spawn(process.execPath, [join(ROOT, "test", "fixtures", "environment-host.mjs")], { cwd: ROOT, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const link = await new Promise<URL>((resolve, reject) => {
      let text = "";
      child.on("exit", () => reject(new Error("demo host exited before printing its link")));
      child.stdout.on("data", (chunk: Buffer) => {
        text += chunk.toString();
        const line = text.split("\n").find((entry) => entry.startsWith("console: "));
        if (line) resolve(new URL(line.slice("console: ".length)));
      });
    });
    const headers = { authorization: `Bearer ${link.hash.slice("#token=".length)}` };
    await expect.poll(async () => (await fetch(new URL("/api/agents", link), { headers }).then((r) => r.json()) as { agents: { id: string; state: string }[] }).agents.find((agent) => agent.id === "local-editor")?.state).toBe("ready");
    expect((await fetch(new URL("/api/agents/local-editor/capabilities", link), { headers })).status).toBe(200);
  } finally { child.kill(); }
}, 90_000);

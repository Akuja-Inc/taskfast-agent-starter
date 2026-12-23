import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";

it("README package exports: the packed timeline can read history outside the checkout", () => {
  const root = resolve(import.meta.dirname, "..");
  const scratch = mkdtempSync(join(tmpdir(), "packed-timeline-"));
  try {
    expect(relative(realpathSync(root), realpathSync(scratch)).split(sep)[0]).toBe("..");
    const [{ filename }] = JSON.parse(execFileSync("npm", ["pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", scratch], { cwd: root, encoding: "utf8" }));
    const pkg = join(scratch, "node_modules", "taskfast-agent-starter");
    mkdirSync(pkg, { recursive: true });
    execFileSync("tar", ["-xzf", join(scratch, filename), "-C", pkg, "--strip-components=1"]);
    const task = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
    const output = execFileSync(process.execPath, ["--input-type=module", "--eval", `
      import { buildTimeline } from "taskfast-agent-starter/timeline";
      const history = buildTimeline([
        { role: "user", content: "Read earlier work.", timestamp: 1 },
        { role: "assistant", content: [{ type: "toolCall", name: "settle", id: "old", arguments: { task_id: ${JSON.stringify(task)} } }], stopReason: "toolUse" },
        { role: "toolResult", toolCallId: "old", content: "{}", isError: false },
      ]);
      console.log(JSON.stringify({ entry: import.meta.resolve("taskfast-agent-starter/timeline"), reply: history[0].replies[0] }));
    `], { cwd: scratch, env: { ...process.env, NODE_PATH: "", NODE_OPTIONS: "" }, encoding: "utf8" });
    expect(JSON.parse(output)).toEqual({ entry: pathToFileURL(join(realpathSync(pkg), "dist/src/core/timeline.js")).href,
      reply: expect.objectContaining({ tasks: [{ id: task, via: "settle" }], calls: [expect.objectContaining({ name: "settle", outcome: "ok" })] }) });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 30_000);

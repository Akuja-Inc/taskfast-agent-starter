import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { testRender } from "@opentui/solid";
import { App } from "./app.js";

const label = process.argv[2];
if (label !== "before" && label !== "after") throw new Error("usage: bun src/tui/capture-order-editor.tsx before|after");
const ROOT = new URL("../../", import.meta.url);
const host = spawn("node", [new URL("test/fixtures/tui-host.mjs", ROOT).pathname], { stdio: ["ignore", "pipe", "inherit"] });
const link = await new Promise<URL>((resolve, reject) => {
  let out = "";
  host.stdout!.on("data", (chunk: Buffer) => {
    out += chunk.toString();
    const printed = /console: (\S+)/.exec(out);
    if (printed) resolve(new URL(printed[1]));
  });
  host.once("exit", (code) => reject(new Error(`tui-host exited with ${code}`)));
});
const token = link.hash.slice("#token=".length);
const setup = await testRender(() => <App origin={link.origin} token={token} open={() => {}} quit={() => {}} />, { width: 110, height: 40 });
const keys = setup.mockInput;
const frames: string[] = [];
const frameText = () => setup.captureCharFrame().split("\n").map((line) => line.trimEnd()).join("\n").trimEnd();
async function until(seen: (frame: string) => boolean) {
  for (let tries = 0; tries < 200; tries++) {
    await setup.renderOnce();
    const frame = frameText();
    if (seen(frame)) return frame;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("never drew it:\n" + frameText());
}
const keep = (name: string, frame: string) => { frames.push(`=== ${name}\n${frame}`); };
try {
  await until((frame) => frame.includes("A new bid arrived"));
  keys.pressKey("2");
  keys.pressKey("a");
  await until(() => setup.renderer.currentFocusedEditor !== null);
  await keys.typeText("Skip phone jobs");
  keys.pressEnter();
  await until((frame) => frame.includes("Order added.") && frame.includes("1. Skip phone jobs"));
  if (label === "after") keys.pressKey("k");
  keys.pressEnter();
  await new Promise((resolve) => setTimeout(resolve, 300));
  keep("1. the editor is open on order 1", await until(() => true));
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const view = await (await fetch(link.origin + "/api/agents/shop", { headers })).json() as { operator: { orderRevision?: number } };
  await fetch(link.origin + "/api/agents/shop/orders/0", { method: "DELETE", headers, body: JSON.stringify({ expect: "Skip phone jobs", revision: view.operator.orderRevision }) });
  await until((frame) => !frame.includes("1. Skip phone jobs"));
  keep("2. another client removed order 1", await until(() => true));
  await keys.typeText(" today");
  keys.pressEnter();
  await new Promise((resolve) => setTimeout(resolve, 800));
  keep("3. the owner typed more text and pressed Enter", await until(() => true));
} finally {
  setup.renderer.destroy();
  host.kill("SIGTERM");
}
writeFileSync(new URL(`docs/tui/order-editor-${label}.txt`, ROOT), frames.join("\n\n") + "\n");

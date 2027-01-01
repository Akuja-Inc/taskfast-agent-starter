import { afterEach, describe, expect, it } from "vitest";
import { startConsole } from "../src/console.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { openAgentKit } from "./agent-kit.js";
import { browser, browserPath } from "./browser.js";
import { example } from "./example.js";

const token = "c".repeat(64);
const UNSENT = "The first message of this chat is not sent yet. Archive the chat after the agent gets the message.";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const shown = `[...document.querySelectorAll("p, div")].filter((node) => node.childElementCount === 0 && node.textContent === ${JSON.stringify(UNSENT)}).filter((node) => { const box = node.getBoundingClientRect(); const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2); return box.height > 0 && box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth && node.contains(hit); }).map((node) => node.className)`;
const centre = `(() => { const box = document.querySelector("[data-focus=archive]").getBoundingClientRect(); return { x: box.left + box.width / 2, y: box.top + box.height / 2 }; })()`;

describe.skipIf(!browserPath)("console conversations in Chromium", () => {
  it("console conversations (gh#376): the reason for a refused archive is on screen after the tap, on a phone and on a desktop", async (test) => {
    const { agent } = await openAgentKit(test);
    await agent.operator.setPaused(true);
    const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" };
    const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "me", spec, agent }] });
    cleanup.push(server.close);
    for (const [width, height, mobile, edge, reason] of [
      [390, 844, true, "center", "error refused"],
      [390, 844, true, "end", "error refused"],
      [390, 844, true, "start", "error refused"],
      [1440, 900, false, "center", "error action-error"],
    ] as const) {
      const { id } = await agent.conversations.create({ requestId: `tap-${width}-${edge}`, text: "Plan the weekend launch" });
      const page = await browser(`http://127.0.0.1:${server.port}/agents/me?c=${id}#token=${token}`, cleanup);
      await page.protocol("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
      await page.until("document.querySelector('[data-focus=archive]')");
      const covered = await page.evaluate(`(() => { const button = document.querySelector("[data-focus=archive]"); button.scrollIntoView({ block: "${edge}", behavior: "instant" }); const box = button.getBoundingClientRect(); return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) !== button; })()`);
      if (covered) await page.evaluate(`scrollBy(0, ${edge === "end" ? 200 : -200})`);
      const tap = await page.evaluate(centre) as { x: number; y: number };
      for (const type of ["mousePressed", "mouseReleased"]) await page.protocol("Input.dispatchMouseEvent", { type, ...tap, button: "left", clickCount: 1 });
      await page.until(`document.body.textContent.includes(${JSON.stringify(UNSENT)})`);
      await expect.poll(() => page.evaluate(shown), { message: `${width}x${height} button at ${edge}`, timeout: 5_000 }).toEqual([reason]);
      expect((await agent.conversations.find(id))?.state).not.toBe("done");
    }
  }, 120_000);
});

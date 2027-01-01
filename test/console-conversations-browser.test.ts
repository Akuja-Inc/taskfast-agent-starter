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

const settled = `new Promise((done) => { let last = "", same = 0; const tick = () => { const box = document.querySelector("[data-focus=archive]")?.getBoundingClientRect(); const now = box && [box.x, box.y, document.documentElement.scrollHeight].join(); same = now && now === last ? same + 1 : 0; last = now; if (same >= 10) done(true); else setTimeout(tick, 50); }; tick(); })`;

describe.skipIf(!browserPath)("console conversations in Chromium", () => {
  it("console conversations (gh#376): the reason for a refused archive is on screen after the tap, at every width and scroll position", async (test) => {
    const { agent } = await openAgentKit(test, { recoverEveryMs: 60_000 });
    await agent.operator.setPaused(true);
    for (let n = 0; n < 24; n++) await agent.conversations.create({ requestId: `older-${n}`, text: `Older chat ${n}` });
    const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" };
    const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "me", spec, agent }] });
    cleanup.push(server.close);
    const link = (c: number) => `http://127.0.0.1:${server.port}/agents/me?c=${c}#token=${token}`;
    let open: Awaited<ReturnType<typeof browser>> | undefined;
    const failed: string[] = [];
    for (const [width, height, edge, reason, typing] of [
      [390, 844, "center", "error refused"],
      [390, 844, "end", "error refused"],
      [390, 844, "start", "error refused"],
      [640, 900, "start", "error refused"],
      [641, 900, "start", "error refused"],
      [820, 900, "start", "error refused"],
      [1099, 900, "start", "error refused"],
      [844, 390, "start", "error refused"],
      [1100, 500, "start", "error refused"],
      [1440, 500, "start", "error refused"],
      [1100, 900, "none", "error action-error"],
      [1440, 900, "none", "error action-error"],
      [390, 844, "start", "error refused", true],
      [820, 900, "start", "error refused", true],
    ] as const) {
      const at = `${width}x${height} ${edge}${typing ? " while typing" : ""}`;
      const { id } = await agent.conversations.create({ requestId: `tap ${at}`, text: "Plan the weekend launch" });
      const page = open ??= await browser(link(id), cleanup);
      await page.protocol("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 640 });
      await page.go(link(id));
      await page.until("document.querySelector('[data-focus=archive]') && document.body.textContent.includes('Older chat 0')");
      await page.evaluate(settled);
      if (typing) {
        await page.evaluate(`document.querySelector("form.composer textarea").focus()`);
        await page.protocol("Input.insertText", { text: "Half a thought" });
      }
      if (edge !== "none") {
        const covered = await page.evaluate(`(() => { const button = document.querySelector("[data-focus=archive]"); button.scrollIntoView({ block: "${edge}", behavior: "instant" }); const box = button.getBoundingClientRect(); return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) !== button; })()`);
        if (covered) await page.evaluate(`scrollBy(0, ${edge === "end" ? 200 : -200})`);
        expect(await page.evaluate("scrollY"), `${at} is scrolled past the top of the page`).toBeGreaterThan(150);
      }
      await page.evaluate(settled);
      const tap = await page.evaluate(centre) as { x: number; y: number };
      expect(tap.y >= 0 && tap.y < height, `${at} Archive is on screen when tapped`).toBe(true);
      if (typing) await page.evaluate(`document.querySelector("[data-focus=archive]").click()`);
      else for (const type of ["mousePressed", "mouseReleased"]) await page.protocol("Input.dispatchMouseEvent", { type, ...tap, button: "left", clickCount: 1 });
      await page.until(`document.body.textContent.includes(${JSON.stringify(UNSENT)})`);
      await page.evaluate(settled);
      let seen: unknown;
      await expect.poll(async () => { seen = await page.evaluate(shown); return seen; }, { timeout: 3_000 }).toEqual([reason]).catch(() => failed.push(`${at}: ${JSON.stringify(seen)}`));
      if (typing) expect(await page.evaluate(`[document.activeElement.tagName, document.activeElement.value]`), at).toEqual(["TEXTAREA", "Half a thought"]);
      expect((await agent.conversations.find(id))?.state).not.toBe("done");
      if (edge !== "none" && !typing) {
        await page.evaluate(`document.querySelector(".convhead").dataset.before = "1"`);
        await agent.conversations.create({ requestId: `later ${at}`, text: "A later chat" });
        await page.until(`document.querySelector(".convhead") && !document.querySelector(".convhead").dataset.before`);
        expect(await page.evaluate(`document.querySelector(".convhead .refused")?.textContent`), `${at} after a live update`).toBe(UNSENT);
      }
    }
    expect(failed).toEqual([]);
    const page = open!;
    const { id: slow } = await agent.conversations.create({ requestId: "slow", text: "Slow chat" });
    const { id: other } = await agent.conversations.create({ requestId: "other", text: "Other chat" });
    await page.protocol("Emulation.setDeviceMetricsOverride", { width: 820, height: 900, deviceScaleFactor: 1, mobile: false });
    await page.go(link(slow));
    await page.until("document.querySelector('[data-focus=archive]') && document.body.textContent.includes('Older chat 0')");
    await page.evaluate(settled);
    await page.evaluate(`(() => { const real = window.fetch; window.fetch = (path, options) => options?.method === "POST" ? new Promise((done) => { window.release = done; }).then(() => real(path, options)) : real(path, options); })()`);
    await page.evaluate(`document.querySelector("[data-focus=archive]").click()`);
    await page.until("window.release");
    await page.evaluate(`document.querySelector('[data-focus^="conv:"][data-focus$=":${other}"]').click()`);
    await page.until(`document.querySelector(".convhead h1")?.textContent === "Other chat"`);
    await page.evaluate(settled);
    await page.evaluate("scrollTo(0, document.documentElement.scrollHeight)");
    await page.evaluate("window.release()");
    await page.until(`document.body.textContent.includes(${JSON.stringify(UNSENT)})`);
    await page.evaluate(settled);
    expect(await page.evaluate(`!!document.querySelector(".convhead .refused")`), "the reason is not put beside another chat").toBe(false);
  }, 180_000);
});

import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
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
  }, 180_000);

  it("console conversations (AGENTS.md, Console links identify destinations): a late archive refusal shows only on the agent and chat that were tapped", async (test) => {
    const alpha = await openAgentKit(test, { recoverEveryMs: 60_000 });
    const beta = await openAgentKit(test, { recoverEveryMs: 60_000 });
    await alpha.agent.operator.setPaused(true);
    const { id } = await alpha.agent.conversations.create({ requestId: "one", text: "Alpha chat" });
    beta.faux.setResponses([fauxAssistantMessage("Received."), fauxAssistantMessage("Noted.")]);
    const twin = await beta.agent.conversations.create({ requestId: "one", text: "Beta chat" });
    await beta.agent.waitForIdle();
    expect(twin.id, "both agents have a chat with the same ID").toBe(id);
    const { id: other } = await alpha.agent.conversations.create({ requestId: "two", text: "Other chat" });
    const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" };
    const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "alpha", spec, agent: alpha.agent }, { id: "beta", spec, agent: beta.agent }] });
    cleanup.push(server.close);
    const link = `http://127.0.0.1:${server.port}/agents/alpha?c=${id}#token=${token}`;
    const page = await browser(link, cleanup);
    const state = async () => [await page.evaluate(`document.body.textContent.includes(${JSON.stringify(UNSENT)})`), await page.evaluate(`!!document.querySelector(".convhead .refused")`)];
    const row = async (chat: number, title: string) => {
      await page.until(`document.querySelector('[data-focus^="conv:"][data-focus$=":${chat}"]')?.textContent.includes("${title}")`);
      await page.evaluate(`document.querySelector('[data-focus^="conv:"][data-focus$=":${chat}"]').click()`);
      await page.until(`document.querySelector(".convhead h1")?.textContent === "${title}"`);
      await page.evaluate(settled);
    };
    const agentTo = async (name: string, chat: number, title: string) => {
      await page.evaluate(`navTest.agent("${name}")`);
      await row(chat, title);
    };
    const toArchive = () => page.evaluate(`document.querySelector("[data-focus=archive]").scrollIntoView({ block: "center", behavior: "instant" })`);
    const show = async (width: number, height: number) => {
      await page.protocol("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 640 });
      await page.go(link);
      await page.until("document.querySelector('[data-focus=archive]')");
      await page.evaluate(settled);
      await toArchive();
    };
    const archive = () => page.evaluate(`document.querySelector("[data-focus=archive]").click()`);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const tapAndHold = async () => {
      const body = JSON.stringify({ action: "archive", revision: (await alpha.agent.conversations.overview()).revision });
      const want = JSON.stringify(["POST", `/api/agents/alpha/conversations/${id}`, headers, body]);
      await page.evaluate(`(() => { const real = window.fetch; window.unlisted = []; window.fetch = (path, options) => { const reply = real(path, options); if ((options?.method ?? "GET") === "GET") return reply; const sent = JSON.stringify([options.method, String(path), options.headers, options.body]); if (sent !== ${JSON.stringify(want)} || window.release) { window.unlisted.push(sent); return reply; } return new Promise((done) => { window.release = done; }).then(() => reply).then((response) => { window.delivered = [response.status, response.headers.get("x-console-refusal")]; return response; }); }; })()`);
      await archive();
      await page.until("window.release");
    };
    const deliver = async () => {
      await page.evaluate("window.release()");
      await page.until("window.delivered && changing.size === 0");
      expect(await page.evaluate("[window.delivered, window.unlisted]")).toEqual([[409, "not_archivable"], []]);
    };

    for (const [width, height] of [[390, 844], [1440, 900]] as const) {
      await show(width, height);
      await tapAndHold();
      await agentTo("beta", id, "Beta chat");
      if (width <= 640) await toArchive();
      await deliver();
      await page.evaluate(settled);
      if (width <= 640) await toArchive();
      else await page.evaluate("scrollTo(0, 0)");
      await page.screenshot(`late-refusal-${width}`);
      expect.soft(await state(), `${width}: the other agent's chat with the same ID`).toEqual([false, false]);
    }

    await show(820, 900);
    await tapAndHold();
    await row(other, "Other chat");
    await deliver();
    expect.soft(await state(), "another chat of the same agent").toEqual([false, false]);

    await show(820, 900);
    await tapAndHold();
    await page.evaluate(`navTest.click("Settings")`);
    await page.until(`!document.querySelector("[data-focus=archive]")`);
    await deliver();
    expect.soft(await state(), "the Settings page").toEqual([false, false]);

    await show(390, 844);
    await tapAndHold();
    await agentTo("beta", id, "Beta chat");
    await agentTo("alpha", id, "Alpha chat");
    await toArchive();
    await deliver();
    await page.evaluate(settled);
    expect.soft(await page.evaluate(shown), "back on the tapped chat before the reply").toEqual(["error refused"]);

    await show(390, 844);
    await tapAndHold();
    await agentTo("beta", id, "Beta chat");
    await deliver();
    await agentTo("alpha", id, "Alpha chat");
    expect.soft(await state(), "back on the tapped chat after the reply").toEqual([false, false]);
    await toArchive();
    await archive();
    await page.until("changing.size === 0");
    await page.evaluate(settled);
    expect.soft(await page.evaluate(shown), "a second tap on the tapped chat").toEqual(["error refused"]);

    const sendWithTheRosterOffline = async () => {
      await page.evaluate(`(() => { const real = window.realFetch ??= window.fetch; window.fetch = (path, options) => JSON.stringify([options?.method, String(path), options?.headers, options?.body]) === ${JSON.stringify(JSON.stringify(["GET", "/api/agents", { authorization: `Bearer ${token}` }, undefined]))} ? Promise.reject(new Error("roster offline")) : real(path, options); })()`);
      await page.evaluate(`document.querySelector("form.composer textarea").focus()`);
      await page.protocol("Input.insertText", { text: "Hello" });
      await page.evaluate(`navTest.click("Send")`);
      await page.until(`document.body.textContent.includes("roster offline")`);
      await page.evaluate(settled);
    };
    await sendWithTheRosterOffline();
    expect.soft(await page.evaluate(`document.querySelector(".convhead .refused")?.textContent`), "a later error on the tapped chat does not change the reason").toBe(UNSENT);
    await row(other, "Other chat");
    await sendWithTheRosterOffline();
    expect.soft(await page.evaluate(`!!document.querySelector(".convhead .refused")`), "a later redraw on another chat of the same agent").toBe(false);
    await agentTo("beta", id, "Beta chat");
    await sendWithTheRosterOffline();
    expect.soft(await state(), "a later redraw on the other agent").toEqual([false, false]);

    await show(390, 844);
    await archive();
    await page.until(`document.querySelector(".convhead .refused")`);
    await row(other, "Other chat");
    await row(id, "Alpha chat");
    alpha.faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("Alpha received.")));
    await alpha.agent.operator.setPaused(false);
    await alpha.agent.waitForIdle();
    await page.until(`document.body.textContent.includes("Alpha received.")`);
    await sendWithTheRosterOffline();
    await toArchive();
    await page.screenshot("dismissed-refusal-390");
    expect.soft(await state(), "a dismissed refusal does not come back with a later error").toEqual([false, false]);

    const archived = ["POST", `/api/agents/alpha/conversations/${id}`];
    const messaged = (name: string) => ["POST", `/api/agents/${name}/messages`];
    expect((page.writes as { method: string; url: string }[]).map(({ method, url }) => [method, new URL(url).pathname]))
      .toEqual([...Array.from({ length: 7 }, () => archived), messaged("alpha"), messaged("alpha"), messaged("beta"), archived, messaged("alpha")]);

    for (const agent of [alpha.agent, beta.agent]) expect((await agent.conversations.find(id))?.state).not.toBe("done");
  }, 180_000);
});

import { createServer } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { PAGE } from "../src/console-page.js";
import { browser, browserPath } from "./browser.js";
import { roster } from "./roster.js";

// Optional integration coverage. No browser dependency, model, store, CLI or account is used.
const token = "a".repeat(64);
const task = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(id: string) {
  const writes: { url: string; body: unknown }[] = [];
  const view = {
    operator: { paused: true, frozen: false, messages: [], orders: [] }, queuedMessages: [],
    events: {}, attention: [{ kind: "uncertain", id, amount: 0, at: "2026-10-13T00:00:00Z" }], timeline: [], actions: {}, spend: {}, notes: [],
    spec: { role: "poster", model: "faux:test", instructions: "You are Demo.", dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: "patient" }, limits: { dailyUsd: 50 } },
  };
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://fixture").pathname;
    if (!path.startsWith("/api/")) { res.setHeader("content-type", "text/html"); res.end(PAGE); return; }
    if (path === "/api/agents/alpha/stream") { res.writeHead(200, { "content-type": "text/event-stream" }); return; }
    res.setHeader("content-type", "application/json");
    if (req.method === "POST") {
      let raw = ""; for await (const chunk of req) raw += String(chunk);
      writes.push({ url: path, body: JSON.parse(raw) });
      res.end("{}"); return;
    }
    if (path === "/api/agents") { res.end(JSON.stringify(roster({ id: "alpha", state: "ready", generation: 1 }))); return; }
    if (path === "/api/agents/alpha") { res.end(JSON.stringify(view)); return; }
    res.writeHead(404); res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No HTTP address");
  return { url: "http://127.0.0.1:" + address.port + "/agents/alpha#token=" + token, writes };
}

describe.skipIf(!browserPath)("console attention alerts in Chromium", () => {
  // starter#288: a long action key pushed both alert controls off a phone screen.
  it("AGENTS.md payout approval is not payment: at 390 px both alert controls stay on the card, draft the task_get check and mark the original key", async () => {
    const id = `payout-approval:${task}:42`;
    const f = await fixture(id);
    const page = await browser(f.url, cleanup);
    await page.protocol("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await page.until("document.querySelector('.card.attn button.dismiss')");
    await page.screenshot("attention-phone");
    expect(await page.evaluate("(() => { const card = document.querySelector('.card.attn').getBoundingClientRect(); return [...document.querySelectorAll('.card.attn button')].map((button) => { const box = button.getBoundingClientRect(); return { label: button.getAttribute('aria-label'), inside: box.width > 0 && box.left >= card.left && box.right <= Math.min(card.right, 390), icon: button.querySelector('svg').getBoundingClientRect().width }; }); })()"))
      .toEqual([{ label: "Fix this", inside: true, icon: 16 }, { label: "Mark checked", inside: true, icon: 16 }]);
    expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);
    expect(await page.evaluate("document.querySelector('.card.attn strong').textContent")).toBe(id);
    await page.evaluate("document.querySelector('.card.attn button.fix').click()");
    expect(await page.evaluate("document.querySelector('form.composer textarea').value"))
      .toBe(`Payout approval is unconfirmed. This action did not spend money. Do not repeat it. Call task_get with task_id ${task} and check task.settlement.payment_status for disbursed.`);
    expect(f.writes).toEqual([]);
    await page.evaluate("document.querySelector('.card.attn button.dismiss').click()");
    await expect.poll(() => f.writes).toEqual([{ url: "/api/agents/alpha/checked", body: { id } }]);
  }, 60_000);
});

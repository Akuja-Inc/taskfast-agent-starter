import { afterEach, describe, expect, it } from "vitest";
import { initialOperator } from "../src/core/operator.js";
import { stubAgent } from "./agent-stub.js";
import { browser, browserPath } from "./browser.js";
import { realConsole, token } from "./console-real-host.js";

// Optional integration coverage. No browser dependency, model, store, CLI or account is used.
const task = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(id: string) {
  const agent = stubAgent(), status = await agent.status();
  const host = await realConsole({
    id: "alpha",
    spec: { role: "poster", model: "faux:test", instructions: "You are Demo.", dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: "patient" }, limits: { dailyUsd: 50 } },
    agent: {
      ...agent,
      status: async () => ({ ...status, actions: { [id]: { status: "uncertain", amount: 0, day: "2026-10-13", at: "2026-10-13T00:00:00Z" } } }),
      operator: { ...agent.operator, state: async () => ({ ...initialOperator(), paused: true }) },
    },
  });
  cleanup.push(host.close);
  return { host, url: host.url + "/agents/alpha#token=" + token };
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
    expect(page.writes).toEqual([]);
    await page.evaluate("document.querySelector('.card.attn button.dismiss').click()");
    await f.host.expectRequests({ method: "POST", url: "/api/agents/alpha/checked", status: 204 });
    await expect.poll(() => page.writes).toEqual([expect.objectContaining({ postData: JSON.stringify({ id }) })]);
  }, 60_000);
});

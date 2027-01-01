import { afterEach, describe, expect, it } from "vitest";
import { initialOperator, type QueuedOperatorMessage } from "../src/core/operator.js";
import { stubAgent } from "./agent-stub.js";
import { browser, browserPath } from "./browser.js";
import { realConsole, token } from "./console-real-host.js";

// Optional integration coverage. No browser dependency, model, store, CLI or account is used.
const task = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
const cleanup: (() => Promise<void>)[] = [];
const bounds = "(() => { const card = document.querySelector('.card.attn').getBoundingClientRect(); return [...document.querySelectorAll('.card.attn button')].map((button) => { const box = button.getBoundingClientRect(); return { label: button.getAttribute('aria-label'), inside: box.width > 0 && box.left >= card.left && box.right <= Math.min(card.right, 390), icon: button.querySelector('svg').getBoundingClientRect().width }; }); })()";
const onPhone = [{ label: "Fix this", inside: true, icon: 16 }, { label: "Mark checked", inside: true, icon: 16 }];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

async function fixture(id: string) {
  const agent = stubAgent(), status = await agent.status();
  const queued: QueuedOperatorMessage[] = [];
  const listeners = new Set<() => void>();
  const host = await realConsole({
    id: "alpha",
    spec: { role: "poster", model: "faux:test", instructions: "You are Demo.", dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: "patient" }, limits: { dailyUsd: 50 } },
    agent: {
      ...agent,
      changes: (listener) => { listeners.add(listener); return () => void listeners.delete(listener); },
      status: async () => ({ ...status, actions: { [id]: { status: "uncertain", amount: 0, day: "2026-10-13", at: "2026-10-13T00:00:00Z" } } }),
      operator: { ...agent.operator, state: async () => ({ ...initialOperator(), paused: true }), queued: async () => [...queued] },
    },
  });
  cleanup.push(host.close);
  const publish = (text: string) => {
    queued.push({ requestId: "stream-" + queued.length, text, mode: "followUp" });
    for (const listener of listeners) listener();
  };
  return { host, publish, url: host.url + "/agents/alpha#token=" + token };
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
    expect(await page.evaluate(bounds)).toEqual(onPhone);
    expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);
    expect(await page.evaluate("document.querySelector('.card.attn strong').textContent")).toBe(id);
    await page.evaluate("document.querySelector('.card.attn button.fix').click()");
    const draft = `Payout approval is unconfirmed. This action did not spend money. Do not repeat it. Call task_get with task_id ${task} and check task.settlement.payment_status for disbursed.`;
    const typed = () => page.evaluate("document.querySelector('form.composer textarea').value");
    const streamed = async (text: string) => {
      f.publish(text);
      await page.until(`[...document.querySelectorAll('#queued-messages:not([hidden]) .queued-rows > *')].some((row) => row.textContent.includes('${text}') && row.getBoundingClientRect().height > 0)`);
    };
    expect(await typed()).toBe(draft);
    await page.until("following.up");
    await streamed("First streamed change");
    expect(await typed()).toBe(draft);
    await page.evaluate("document.activeElement.blur()");
    await streamed("Second streamed change");
    expect(await typed()).toBe(draft);
    expect(await page.evaluate(bounds)).toEqual(onPhone);
    expect(await page.evaluate("document.documentElement.scrollWidth")).toBe(390);
    const dismiss = await page.evaluate("(() => { const button = document.querySelector('.card.attn button.dismiss'); button.scrollIntoView({ block: 'center', behavior: 'instant' }); const box = button.getBoundingClientRect(); const x = box.left + box.width / 2, y = box.top + box.height / 2; return { x, y, onTop: document.elementFromPoint(x, y)?.closest('button') === button }; })()") as { x: number; y: number; onTop: boolean };
    expect(dismiss.onTop).toBe(true);
    await page.screenshot("attention-phone-after-change");
    expect(page.writes).toEqual([]);
    for (const type of ["mousePressed", "mouseReleased"]) await page.protocol("Input.dispatchMouseEvent", { type, x: dismiss.x, y: dismiss.y, button: "left", clickCount: 1 });
    await f.host.expectRequests({ method: "POST", url: "/api/agents/alpha/checked", status: 204 });
    await expect.poll(() => page.writes).toEqual([expect.objectContaining({ postData: JSON.stringify({ id }) })]);
  }, 60_000);
});

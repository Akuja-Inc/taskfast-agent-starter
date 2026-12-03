#!/usr/bin/env python3
"""Capture the Settings conflict box after a refused order save (#211).
Run from the repository root after pnpm build:
python3 docs/console/conflict-capture.py before|after [source-worktree]
The source worktree needs dist/ built. Needs Python Playwright and Chromium.
The page script runs in a real browser against a mocked fetch: no host, agent,
credentials, wallet, model provider or marketplace server is involved. The
stream is up, the owner edits order 1, the save is refused with a 409, and a
newer list arrives afterwards.
"""
import json
import shutil
import subprocess
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

OUTPUT = Path(__file__).resolve().parent
ROOT = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else OUTPUT.parents[1]
LABEL = sys.argv[1]
assert LABEL in ("before", "after")
html = subprocess.run(["node", "--input-type=module", "-e", "import { PAGE } from './dist/src/console-page.js'; process.stdout.write(PAGE);"], cwd=ROOT, check=True, capture_output=True, text=True).stdout
MOCK = """
(() => {
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const state = { orders: ['Old order', 'Other order'], rev: 7 };
  const view = () => ({
    operator: { paused: false, frozen: false, messages: [], orders: state.orders, orderRevision: state.rev }, queuedMessages: [],
    events: {}, attention: [], timeline: [], actions: {}, spend: {}, notes: [], notesRevision: 4,
    spec: { role: 'poster', model: 'faux:test', instructions: 'You are Demo.', dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: 'patient' }, limits: { dailyUsd: 50 } },
  });
  let push = () => {};
  window.__publish = (orders, rev) => { state.orders = orders; state.rev = rev; push(view()); };
  window.fetch = async (path, init = {}) => {
    if (path === '/api/agents') return json({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] });
    if (String(path).endsWith('/stream')) {
      const encoder = new TextEncoder();
      const body = new ReadableStream({ start(controller) { push = (next) => controller.enqueue(encoder.encode('event: view\\ndata: ' + JSON.stringify(next) + '\\n\\n')); push(view()); } });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if ((init.method || 'GET') === 'PUT') return json({ error: 'orders changed; refresh' }, 409);
    return json(view());
  };
})();
"""
chromium = shutil.which("chromium") or "/snap/bin/chromium"
with sync_playwright() as playwright:
    browser = playwright.chromium.launch(executable_path=chromium)
    page = browser.new_page(viewport={"width": 900, "height": 900}, device_scale_factor=1, locale="en-US", timezone_id="UTC", color_scheme="light", bypass_csp=True)
    page.add_init_script(MOCK)
    page.route("http://127.0.0.1:4999/**", lambda route: route.fulfill(status=200, content_type="text/html", body=html))
    page.goto("http://127.0.0.1:4999/agents/shop?tab=settings#token=" + "a" * 64)
    # Plain evaluate calls: they do not depend on Playwright actionability waits.
    def until(selector):
        for _ in range(300):
            if page.locator(selector).count():
                return
            page.wait_for_timeout(100)
        raise SystemExit("never appeared: " + selector)
    until('[aria-label="Edit order 1"]')
    page.evaluate("document.querySelector('[aria-label=\"Edit order 1\"]').click()")
    page.evaluate("""() => { const input = document.querySelector('#order-edit'); input.value = 'My edited order'; input.dispatchEvent(new Event('input', { bubbles: true })); input.form.requestSubmit(); }""")
    until(".conflict")
    box = page.locator(".reads-block:has(.conflict)")
    box.screenshot(path=str(OUTPUT / f"conflict-{LABEL}-refused.png"))
    page.evaluate("window.__publish(['Fresh order', 'Other order', 'New order'], 8)")
    page.wait_for_timeout(1500)
    box.screenshot(path=str(OUTPUT / f"conflict-{LABEL}-newer.png"))
    print(json.dumps({"label": LABEL, "carry": page.get_by_label("Use my edit on order", exact=False).count(), "refreshing": "refreshing" in box.inner_text()}))
    browser.close()

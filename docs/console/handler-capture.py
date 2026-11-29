#!/usr/bin/env python3
import json
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from playwright.sync_api import sync_playwright

OUTPUT = Path(__file__).resolve().parent
LABEL = sys.argv[1]
ROOT = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else OUTPUT.parents[1]
assert LABEL in ("before", "after")
chromium = shutil.which("chromium") or "/snap/bin/chromium"

host = subprocess.Popen(["node", "test/fixtures/tui-host.mjs"], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
try:
    link = next(m[1] for line in host.stdout if (m := re.search(r"console: (\S+)", line)))
    base, token = link.split("#token=")

    def post(path, body):
        request = urllib.request.Request(base.rstrip("/") + path, data=json.dumps(body).encode(), method="POST", headers={"authorization": f"Bearer {token}", "content-type": "application/json"})
        urllib.request.urlopen(request, timeout=60).close()

    def roster():
        request = urllib.request.Request(base.rstrip("/") + "/api/agents", headers={"authorization": f"Bearer {token}"})
        with urllib.request.urlopen(request, timeout=10) as response:
            return json.load(response)["agents"]

    deadline = time.monotonic() + 60
    while not any(agent["id"] == "shop" and agent.get("state", "ready") == "ready" for agent in roster()):
        if time.monotonic() > deadline:
            raise SystemExit("shop did not become ready within 60 seconds")
        time.sleep(0.5)

    for text in ("Keep every bid under $20", "Skip jobs that need a phone call"):
        post("/api/agents/shop/orders", {"text": text})
    for text in ("The Halvorsen guide uses Oxford commas", "Poster 7f3a pays within a day"):
        post("/api/agents/shop/notes", {"text": text})

    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(executable_path=chromium)
        page = browser.new_page(viewport={"width": 1440, "height": 1100}, device_scale_factor=1, locale="en-US", timezone_id="UTC", color_scheme="light", bypass_csp=True)
        page.goto(link)
        page.locator("nav a").filter(has_text="Settings").first.click()
        page.get_by_text("Skip jobs that need a phone call").first.wait_for(timeout=30000)
        page.screenshot(path=str(OUTPUT / f"handler-lists-{LABEL}.png"), full_page=True)
        page.get_by_role("button", name="Edit order 1").click()
        page.locator("#order-edit").fill("Keep every bid under $15")
        page.locator("#order-edit").press("Enter")
        page.get_by_text("Order saved.").wait_for(timeout=30000)
        page.get_by_role("button", name="Edit note 2").click()
        page.locator("#note-edit").fill("Poster 7f3a pays within two days")
        page.locator("#note-edit").press("Enter")
        page.get_by_text("Note saved.").wait_for(timeout=30000)
        page.get_by_role("button", name="Remove order 2").click()
        page.get_by_text("Order removed.").wait_for(timeout=30000)
        page.screenshot(path=str(OUTPUT / f"handler-edited-{LABEL}.png"), full_page=True)
        page.close()
        browser.close()
finally:
    host.terminate()
    host.wait(timeout=15)

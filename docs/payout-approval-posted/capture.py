import asyncio
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time

from playwright.async_api import async_playwright, expect


OUT = Path(__file__).resolve().parent
ROOT = OUT.parent.parent
CAPTURES = Path(os.environ.get("CAPTURE_DIR") or OUT)
SAVED = "Approval saved. Check payment status in task_get."
CLOCK = "Ask the operator to correct the host clock before requesting a new payout approval."
PAYMENT = "Only disbursed confirms payment."
UNCERTAIN = "This action did not spend money."
GROUP = 'escrow_payout_approval: "POSTED", '


def target(label, scratch):
    if label != "before":
        return ROOT
    root = Path(scratch)
    (root / "node_modules").symlink_to(ROOT / "node_modules", target_is_directory=True)
    (root / "examples").symlink_to(ROOT / "examples", target_is_directory=True)
    shutil.copy(ROOT / "package.json", root)
    shutil.copytree(OUT, root / "docs" / OUT.name, ignore=shutil.ignore_patterns("*.png", "*.txt"))
    shutil.copytree(ROOT / "dist", root / "dist")
    shutil.copytree(ROOT / "src", root / "src", ignore=shutil.ignore_patterns("node_modules"))
    (root / "src/tui/node_modules").symlink_to(ROOT / "src/tui/node_modules", target_is_directory=True)
    for path in (root / "src/console-projection.ts", root / "dist/src/console-projection.js"):
        text = path.read_text()
        assert text.count(GROUP) == 1, path
        path.write_text(text.replace(GROUP, ""))
    return root


async def web(origin, token, label):
    async with async_playwright() as pw:
        browser = await pw.firefox.launch()
        for width, height, name in ((1440, 1250, "desktop"), (390, 844, "phone")):
            page = await browser.new_page(viewport={"width": width, "height": height})
            await page.goto(f"{origin}/agents/shop#token={token}")
            await expect(page.get_by_text(SAVED, exact=True)).to_be_visible(timeout=60_000)
            posted = page.get_by_text("POSTED · " + ("0" if label == "before" else "1"), exact=True)
            await expect(posted).to_have_count(1)
            if label == "uncertain":
                await expect(page.get_by_text(UNCERTAIN, exact=False)).to_be_visible()
                await page.get_by_role("button", name="Fix this", exact=True).click()
                await expect(page.locator("form.composer textarea")).to_have_value(re.compile(r"did not spend money.*payment_status for disbursed"))
            else:
                await page.get_by_role("button", name="1 tool call, 1 failed", exact=True).click()
                await expect(page.get_by_text(CLOCK, exact=True)).to_be_visible()
                await page.get_by_role("button", name="1 tool call", exact=True).click()
                await expect(page.get_by_text(PAYMENT, exact=False)).to_be_visible()
            await page.screenshot(path=CAPTURES / f"web-{name}-{label}.png", full_page=True)
            await page.close()
        await browser.close()


def capture(root, label):
    session = f"payout-approval-posted-{os.getpid()}"
    terminal = None
    host_args = ["node", str(root / "docs" / OUT.name / "host.mjs")]
    if label == "uncertain":
        host_args.append("--uncertain")
    host = subprocess.Popen(host_args, cwd=root, stdout=subprocess.PIPE, text=True)

    def tmux(*args):
        return subprocess.check_output(["tmux", *args], text=True)

    def pane():
        return tmux("capture-pane", "-p", "-t", session)

    def until(check):
        end = time.monotonic() + 60
        while time.monotonic() < end:
            if check():
                return
            time.sleep(.2)
        raise RuntimeError("Terminal capture timed out: " + pane())

    try:
        for line in host.stdout:
            match = re.search(r"console: (\S+)", line)
            if match:
                link = match[1]
                break
        else:
            raise RuntimeError("Offline host did not start the console")
        origin, token = link.split("/#token=")
        command = f"cd {shlex.quote(str(root / 'src/tui'))} && TASKFAST_CONSOLE_URL={shlex.quote(link)} bun main.tsx"
        tmux("new-session", "-d", "-s", session, "-x", "130", "-y", "50", command)
        tmux("set-option", "-t", session, "status", "off")
        title = f"{session}-{label}"
        terminal = subprocess.Popen(["zutty", "-quiet", "-title", title, "-geometry", "130x50", "-font", "DejaVuSansMono", "-fontsize", "14", "-e", "tmux", "attach-session", "-t", session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if label == "uncertain":
            until(lambda: "Payout approval is unconfirmed" in pane() and "payment_status" in pane())
        else:
            until(lambda: SAVED in pane())
        tmux("send-keys", "-t", session, "i")
        until(lambda: "Spend today" in pane())
        if label != "uncertain":
            tmux("send-keys", "-t", session, "Enter")
            until(lambda: "correct the host" in pane())
        assert ("POSTED · 1" in pane()) == (label != "before"), pane()
        windows = subprocess.check_output(["xwininfo", "-root", "-tree"], text=True)
        window = re.search(r'(0x[0-9a-f]+) "' + re.escape(title) + '"', windows)[1]
        subprocess.run(["import", "-window", window, str(CAPTURES / f"tui-{label}.png")], check=True)
        asyncio.run(web(origin, token, label))
    finally:
        if terminal:
            terminal.terminate()
        subprocess.run(["tmux", "kill-session", "-t", session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        host.terminate()
        if host.wait(timeout=30) != 0:
            raise RuntimeError("Offline host did not see exactly the expected commands")


label = sys.argv[1]
assert label in ("before", "after", "uncertain"), label
CAPTURES.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(prefix="payout-approval-proof-") as scratch:
    capture(target(label, scratch), label)
print(f"{label}: desktop, phone and terminal captured")

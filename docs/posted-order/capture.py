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
BASE = "80bc7194f0220cbc87bdc57803c862dc8f1760d8"
A = "A: Edit the product guide"
B = "B: Proofread the returns page"
LAST = "Approval saved."


def target(label, scratch):
    if label == "after":
        subprocess.run(["bun", "run", "build"], cwd=ROOT, check=True)
        return ROOT
    root = Path(scratch)
    for name in ("node_modules", "examples"):
        (root / name).symlink_to(ROOT / name, target_is_directory=True)
    for name in ("package.json", "tsconfig.json", "tsconfig.build.json"):
        shutil.copy(ROOT / name, root)
    shutil.copytree(ROOT / "src", root / "src", ignore=shutil.ignore_patterns("node_modules"))
    (root / "src/tui/node_modules").symlink_to(ROOT / "src/tui/node_modules", target_is_directory=True)
    shutil.copytree(OUT, root / "docs" / OUT.name, ignore=shutil.ignore_patterns("*.png"))
    (root / "src/console-projection.ts").write_bytes(subprocess.check_output(["git", "show", f"{BASE}:src/console-projection.ts"], cwd=ROOT))
    subprocess.run(["bun", "run", "build"], cwd=root, check=True)
    return root


def order(text):
    return sorted((A, B), key=text.index)


async def web(origin, token, label, wanted):
    async with async_playwright() as pw:
        browser = await pw.firefox.launch()
        for width, height, name in ((1440, 1250, "desktop"), (390, 844, "phone")):
            page = await browser.new_page(viewport={"width": width, "height": height})
            await page.goto(f"{origin}/agents/shop?c=1#token={token}")
            await expect(page.get_by_text(LAST, exact=True)).to_be_visible(timeout=60_000)
            group = page.get_by_text("POSTED · 2", exact=True).locator("xpath=..")
            await expect(group).to_contain_text(A)
            await expect(group).to_contain_text(B)
            assert order(await group.inner_text()) == wanted, await group.inner_text()
            await page.screenshot(path=OUT / f"web-{name}-{label}.png", full_page=True)
            await page.close()
        await browser.close()


def capture(root, label):
    wanted = [B, A] if label == "before" else [A, B]
    session = f"posted-order-{os.getpid()}"
    terminal = None
    host = subprocess.Popen(["node", str(root / "docs" / OUT.name / "host.mjs")], cwd=root, stdout=subprocess.PIPE, text=True)

    def pane():
        return subprocess.check_output(["tmux", "capture-pane", "-p", "-t", session], text=True)

    def until(check):
        end = time.monotonic() + 60
        while time.monotonic() < end:
            if check():
                return
            time.sleep(.2)
        raise RuntimeError("Terminal capture timed out: " + pane())

    def sidebar():
        lines = pane().splitlines()
        row, column = next((i, line.index("POSTED · 2")) for i, line in enumerate(lines) if "POSTED · 2" in line)
        return "\n".join(line[column:] for line in lines[row + 1:row + 3])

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
        subprocess.run(["tmux", "new-session", "-d", "-s", session, "-x", "130", "-y", "50", command], check=True)
        subprocess.run(["tmux", "set-option", "-t", session, "status", "off"], check=True)
        title = f"{session}-{label}"
        terminal = subprocess.Popen(["zutty", "-quiet", "-title", title, "-geometry", "130x50", "-font", "DejaVuSansMono", "-fontsize", "14", "-e", "tmux", "attach-session", "-t", session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        until(lambda: "Conversations" in pane())
        for _ in range(3):
            time.sleep(2)
            if LAST in pane():
                break
            subprocess.run(["tmux", "send-keys", "-t", session, "]"], check=True)
        until(lambda: LAST in pane())
        subprocess.run(["tmux", "send-keys", "-t", session, "i"], check=True)
        until(lambda: "POSTED · 2" in pane() and A[:12] in sidebar() and B[:12] in sidebar())
        assert sorted((A, B), key=lambda t: sidebar().index(t[:12])) == wanted, pane()
        time.sleep(1)
        windows = subprocess.check_output(["xwininfo", "-root", "-tree"], text=True)
        window = re.search(r'(0x[0-9a-f]+) "' + re.escape(title) + '"', windows)[1]
        subprocess.run(["import", "-window", window, str(OUT / f"tui-{label}.png")], check=True)
        asyncio.run(web(origin, token, label, wanted))
    finally:
        if terminal:
            terminal.terminate()
        subprocess.run(["tmux", "kill-session", "-t", session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        host.terminate()
        if host.wait(timeout=30) != 0:
            raise RuntimeError("Offline host did not see exactly the expected commands")


label = sys.argv[1]
assert label in ("before", "after"), label
with tempfile.TemporaryDirectory(prefix="posted-order-proof-") as scratch:
    capture(target(label, scratch), label)
print(f"{label}: desktop, phone and terminal captured")

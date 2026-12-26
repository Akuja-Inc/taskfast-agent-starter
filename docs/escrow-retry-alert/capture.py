#!/usr/bin/env python3
# Usage: bun run build && python3 docs/escrow-retry-alert/capture.py before|after
import asyncio, html, re, subprocess, sys, time
from pathlib import Path
from playwright.async_api import async_playwright, expect

OUT = Path(__file__).resolve().parent
ROOT = OUT.parent.parent
LABEL = sys.argv[1]
assert LABEL in ('before', 'after')
NEW = 'without proof that no deposit was sent'
SESSION = f'escrow-alert-{LABEL}'
host = subprocess.Popen(['node', str(OUT / 'host.mjs')], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)


def pane():
    return subprocess.run(['tmux', 'capture-pane', '-p', '-t', SESSION], capture_output=True, text=True, check=True).stdout


async def shoot(origin, token):
    async with async_playwright() as pw:
        browser = await pw.firefox.launch()
        for width, name in ((1440, 'desktop'), (390, 'phone')):
            page = await browser.new_page(viewport={'width': width, 'height': 1200})
            await page.goto(origin + '/agents/shop#token=' + token)
            card = page.locator('.card.attn').first
            await expect(card).to_contain_text('counted as spent', timeout=60000)
            await expect(page.get_by_text(NEW)).to_have_count(1 if LABEL == 'after' else 0)
            await card.screenshot(path=str(OUT / f'web-{name}-{LABEL}.png'))
            await page.close()
        link = f'{origin}/#token={token}'
        subprocess.run(['tmux', 'new-session', '-d', '-s', SESSION, '-x', '120', '-y', '40', f'cd {ROOT}/src/tui && TASKFAST_CONSOLE_URL={link} bun main.tsx'], check=True)
        deadline = time.time() + 60
        while 'UNCERTAIN' not in pane() or 'mark it' not in ' '.join(pane().split()):
            assert time.time() < deadline, pane()
            time.sleep(1)
        lines = pane().split('\n')
        start = next(i for i, line in enumerate(lines) if 'UNCERTAIN' in line)
        page = await browser.new_page(viewport={'width': 1100, 'height': 200})
        await page.set_content(f'<pre style="font:14px monospace;background:#111;color:#eee;padding:12px;margin:0;display:inline-block">{html.escape(chr(10).join(lines[start:start + 5]))}</pre>')
        await page.locator('pre').screenshot(path=str(OUT / f'tui-{LABEL}.png'))
        await browser.close()


try:
    for line in host.stdout:
        match = re.search(r'console: (\S+)', line)
        if match:
            break
    else:
        raise RuntimeError('host did not print a link')
    asyncio.run(shoot(*match[1].split('/#token=')))
    print(f'{LABEL}: ok')
finally:
    subprocess.run(['tmux', 'kill-session', '-t', SESSION], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    host.terminate()
    host.wait(timeout=30)

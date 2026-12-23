#!/usr/bin/env python3
import asyncio, re, subprocess, sys
from pathlib import Path
from playwright.async_api import async_playwright, expect

OUT = Path(__file__).resolve().parent
LABEL = sys.argv[1]
assert LABEL in ('before', 'after')
host = subprocess.Popen(['node', str(OUT / 'host.mjs')], cwd=OUT.parent.parent, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)


async def web(origin, token):
    async with async_playwright() as pw:
        browser = await pw.firefox.launch()
        for width, height, name in ((1440, 1600, 'desktop'), (390, 1600, 'phone')):
            page = await browser.new_page(viewport={'width': width, 'height': height})
            await page.goto(origin + '/agents/shop#token=' + token)
            chip = page.locator('.calls-chip').first
            await expect(chip).to_be_visible(timeout=60000)
            await chip.click()
            card = page.locator('.call.failed').first
            await expect(card).to_contain_text('could not be read')
            await expect(page.get_by_text('Nothing was sent.')).to_have_count(1 if LABEL == 'after' else 0)
            await card.screenshot(path=str(OUT / f'web-{name}-{LABEL}.png'))
            await page.close()
        await browser.close()


try:
    for line in host.stdout:
        match = re.search(r'console: (\S+)', line)
        if match:
            break
    else:
        raise RuntimeError('host did not print a link')
    asyncio.run(web(*match[1].split('/#token=')))
    print(f'{LABEL}: ok')
finally:
    host.terminate()
    host.wait(timeout=30)

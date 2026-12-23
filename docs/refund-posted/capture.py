#!/usr/bin/env python3
import asyncio, os, re, shlex, subprocess, sys, time
from pathlib import Path
from playwright.async_api import async_playwright, expect

OUT = Path(__file__).resolve().parent
ROOT = OUT.parent.parent
LABEL = sys.argv[1]
assert LABEL in ('before', 'after')
TITLE = 'Write 5 product descriptions'
session = f'refund-posted-{os.getpid()}'
host = subprocess.Popen(['node', str(OUT / 'host.mjs')], cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
terminal = None


def tmux(*args):
    return subprocess.check_output(['tmux', *args], text=True)


def until(check):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if check():
            return
        time.sleep(.2)
    raise RuntimeError('capture condition timed out: ' + tmux('capture-pane', '-p', '-t', session))


async def web(origin, token):
    async with async_playwright() as pw:
        browser = await pw.firefox.launch()
        for width, height, name in ((1440, 900, 'desktop'), (390, 844, 'phone')):
            page = await browser.new_page(viewport={'width': width, 'height': height})
            await page.goto(origin + '/agents/shop#token=' + token)
            await expect(page.get_by_text('I asked for the refund').first).to_be_visible(timeout=60000)
            posted = page.get_by_text('POSTED · ' + ('1' if LABEL == 'after' else '0'))
            await expect(posted).to_have_count(1, timeout=30000)
            await page.screenshot(path=str(OUT / f'web-{name}-{LABEL}.png'), full_page=True)
            await page.close()
        await browser.close()


try:
    for line in host.stdout:
        match = re.search(r'console: (\S+)', line)
        if match:
            link = match[1]
            break
    else:
        raise RuntimeError('host did not print a link')
    origin, token = link.split('/#token=')
    command = f'cd {shlex.quote(str(ROOT / "src/tui"))} && TASKFAST_CONSOLE_URL={shlex.quote(link)} bun main.tsx'
    tmux('new-session', '-d', '-s', session, '-x', '130', '-y', '50', command)
    tmux('set-option', '-t', session, 'status', 'off')
    title = f'refund-posted-{LABEL}-{os.getpid()}'
    terminal = subprocess.Popen(['zutty', '-quiet', '-title', title, '-geometry', '130x50', '-font', 'DejaVuSansMono', '-fontsize', '14', '-e', 'tmux', 'attach-session', '-t', session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until(lambda: 'I asked for the refund' in tmux('capture-pane', '-p', '-t', session))
    tmux('send-keys', '-t', session, 'i')
    until(lambda: 'Spend today' in tmux('capture-pane', '-p', '-t', session))
    time.sleep(2)
    pane = tmux('capture-pane', '-p', '-t', session)
    assert ('POSTED · 1' in pane) == (LABEL == 'after'), pane
    windows = subprocess.check_output(['xwininfo', '-root', '-tree'], text=True)
    window = re.search(r'(0x[0-9a-f]+) "' + re.escape(title) + '"', windows).group(1)
    subprocess.run(['import', '-window', window, str(OUT / f'tui-{LABEL}.png')], check=True)
    (OUT / f'tui-{LABEL}.txt').write_text(pane)
    asyncio.run(web(origin, token))
    print(f'{LABEL}: ok')
finally:
    if terminal:
        terminal.terminate()
    subprocess.run(['tmux', 'kill-session', '-t', session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    host.terminate()
    host.wait(timeout=30)

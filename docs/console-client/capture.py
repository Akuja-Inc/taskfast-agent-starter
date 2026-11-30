#!/usr/bin/env python3
"""Capture real browser and terminal pixels for the console client change. No marketplace or provider access.
Usage: python3 docs/console-client/capture.py before|after /absolute/built/worktree
The worktree needs built sources (pnpm install), installed TUI pins (bun install in src/tui), Playwright,
Chromium, X11, Zutty and tmux. The host is docs/console-client/host.mjs run against that worktree's dist.
"""
import asyncio
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from playwright.async_api import async_playwright, expect

OUT = Path(__file__).resolve().parent
LABEL, ROOT = sys.argv[1], Path(sys.argv[2]).resolve()
assert LABEL in ('before', 'after')
SOURCES = ['src/console-page.ts', 'src/console-capabilities-page.ts', 'src/console-live.ts', 'src/tui/app.tsx', 'src/tui/keys.ts', 'src/tui/screen.ts']
(OUT / f'{LABEL}-source.json').write_text(json.dumps({
    'commit': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
    'sha256': {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in SOURCES},
    'hostSha256': hashlib.sha256((OUT / 'host.mjs').read_bytes()).hexdigest(),
    'captureScriptSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
    'capture': 'Chromium browser screenshots and ImageMagick import of real Zutty/OpenTUI window pixels. Synthetic local host only.',
}, indent=2) + '\n')
HOLD = Path(tempfile.mkdtemp()) / 'hold'
HOLD.touch()
env = {**os.environ, 'TUI_HOST_ROOT': str(ROOT), 'TUI_HOST_HOLD': str(HOLD)}
host = subprocess.Popen(['node', str(OUT / 'host.mjs')], cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
terminal = None
session = f'console-client-{LABEL}-{os.getpid()}'
FINDINGS = {}

def tmux(*args):
    return subprocess.check_output(['tmux', *args], text=True)

def until(check, seconds=25):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = check()
        if value:
            return value
        time.sleep(.1)
    raise RuntimeError('capture condition timed out')

def pane():
    return tmux('capture-pane', '-p', '-t', session)

def api(origin, token, method, path, body=None):
    req = urllib.request.Request(origin + path, method=method, data=None if body is None else json.dumps(body).encode(), headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req) as res:
        data = res.read()
        return json.loads(data) if data else None

async def browser_capture(link):
    origin, token = link.split('/#token=')
    skill = Path(tempfile.mkdtemp()) / 'demo-skill'
    skill.mkdir()
    (skill / 'SKILL.md').write_text('---\nname: demo-skill\ndescription: Shows the compatibility note.\n---\nGuidance only.\n')
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(executable_path=os.environ.get('CHROMIUM', '/snap/bin/chromium'), headless=True, args=['--no-sandbox'])
        context = await browser.new_context(viewport={'width': 1440, 'height': 1050}, color_scheme='light', device_scale_factor=1)
        await context.add_init_script("sessionStorage.setItem('agent','shop');localStorage.setItem('tf-theme','light')")
        page = await context.new_page()
        errors = []
        page.on('pageerror', lambda error: errors.append(str(error)))
        await page.goto(link)
        await expect(page.locator('form.composer textarea')).to_be_visible()
        await expect(page.locator('.note[role=status]')).to_contain_text('waiting')
        for name, width, height, theme in [('desktop', 1440, 1050, 'light'), ('dark', 1440, 1050, 'dark'), ('phone', 390, 844, 'light')]:
            await page.set_viewport_size({'width': width, 'height': height})
            await page.evaluate('document.documentElement.dataset.theme=' + json.dumps(theme))
            await page.screenshot(path=str(OUT / f'web-timeline-{LABEL}-{name}.png'), full_page=True)
            FINDINGS[f'webTimelineOverflowsPx-{name}'] = await page.evaluate('document.documentElement.scrollWidth - innerWidth')
        FINDINGS['webHeader'] = (await page.locator('.brand .sr-only').first.inner_text())
        FINDINGS['webTimelineNote'] = (await page.locator('.note[role=status]').first.inner_text())
        FINDINGS['webTasks'] = await page.evaluate("[...document.querySelectorAll('aside section')].filter(s=>s.textContent.startsWith('Tasks')).map(s=>s.innerText)[0]")
        await page.set_viewport_size({'width': 1440, 'height': 1050})
        await page.evaluate("document.documentElement.dataset.theme='light'")
        await page.goto(origin + '/agents/shop?tab=capabilities')
        await expect(page.locator('#capabilities-root h1')).to_be_visible()
        FINDINGS['webCapabilitiesHeading'] = await page.locator('#capabilities-root h1').inner_text()
        for name, width, height, theme in [('desktop', 1440, 1050, 'light'), ('dark', 1440, 1050, 'dark'), ('phone', 390, 844, 'light')]:
            await page.set_viewport_size({'width': width, 'height': height})
            await page.evaluate('document.documentElement.dataset.theme=' + json.dumps(theme))
            await page.screenshot(path=str(OUT / f'web-capabilities-heading-{LABEL}-{name}.png'), full_page=True)
        await page.set_viewport_size({'width': 1440, 'height': 1050})
        await page.evaluate("document.documentElement.dataset.theme='light'")
        await page.get_by_role('button', name='Import folder').first.click()
        await page.locator('input[type=file]').set_input_files(str(skill))
        await expect(page.locator('.cap-detail .note').first).to_be_visible()
        FINDINGS['webCapabilitiesCopy'] = await page.locator('.cap-detail .note').first.inner_text()
        for name, width, height, theme in [('desktop', 1440, 1050, 'light'), ('dark', 1440, 1050, 'dark'), ('phone', 390, 844, 'light')]:
            await page.set_viewport_size({'width': width, 'height': height})
            await page.evaluate('document.documentElement.dataset.theme=' + json.dumps(theme))
            await page.screenshot(path=str(OUT / f'web-capabilities-copy-{LABEL}-{name}.png'), full_page=True)
        assert not errors, errors
        await browser.close()

def shoot(window, name):
    subprocess.run(['import', '-window', window, str(OUT / f'tui-{name}-{LABEL}.png')], check=True)
    (OUT / f'tui-{name}-{LABEL}.txt').write_text(pane())

try:
    for line in host.stdout:
        match = re.search(r'console: (\S+)', line)
        if match:
            link = match[1]
            break
    else:
        raise RuntimeError('host did not print a link')
    origin, token = link.split('/#token=')
    until(lambda: 'task_abort' in json.dumps(api(origin, token, 'GET', '/api/agents/shop')['timeline']), 40)
    api(origin, token, 'POST', '/api/agents/shop/messages', {'requestId': 'proof-hold', 'text': 'Take your time.'})
    time.sleep(1)
    api(origin, token, 'POST', '/api/agents/shop/messages', {'requestId': 'proof-a', 'text': 'Check the photo deadline before bidding.'})
    api(origin, token, 'POST', '/api/agents/shop/paused', {'value': True})
    held = api(origin, token, 'GET', '/api/agents/shop')
    FINDINGS['bufferedMessages'] = len(held['operator']['messages'])
    FINDINGS['queuedMessages'] = len(held['queuedMessages'])
    asyncio.run(browser_capture(link))
    cols, rows = 130, 48
    command = f'cd {shlex.quote(str(ROOT / "src/tui"))} && TASKFAST_CONSOLE_URL={shlex.quote(link)} bun main.tsx'
    tmux('new-session', '-d', '-s', session, '-x', str(cols), '-y', str(rows), command)
    tmux('set-option', '-t', session, 'status', 'off')
    title = f'console-client-{LABEL}'
    terminal = subprocess.Popen(['zutty', '-quiet', '-title', title, '-geometry', f'{cols}x{rows}', '-font', 'DejaVuSansMono', '-fontsize', '14', '-e', 'tmux', 'attach-session', '-t', session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    until(lambda: 'WORKING ON' in pane())
    time.sleep(.5)
    windows = subprocess.check_output(['xwininfo', '-root', '-tree'], text=True)
    window = re.search(r'(0x[0-9a-f]+) "' + re.escape(title) + '"', windows).group(1)
    shoot(window, 'tasks')
    FINDINGS['tuiState'] = re.search(r'● (paused[^ ]* · \d+ waiting)', pane()).group(1)
    tmux('send-keys', '-t', session, 'f')
    until(lambda: 'Confirm' in pane())
    shoot(window, 'confirm-freeze')
    tmux('send-keys', '-t', session, 'y')
    until(lambda: 'SPENDING FROZEN' in pane())
    shoot(window, 'frozen-bar')
    tmux('send-keys', '-t', session, 'f')
    until(lambda: 'SPENDING FROZEN' not in pane())
    HOLD.unlink()
    time.sleep(1)
    spec = api(origin, token, 'GET', '/api/agents/shop')['spec']
    tmux('send-keys', '-t', session, '2', 'Tab', 'j', 'Enter')
    time.sleep(.5)
    tmux('send-keys', '-t', session, 'C-a', 'C-k', '25', 'Enter')
    until(lambda: 'Unsaved changes' in pane())
    time.sleep(.5)
    generation = [a for a in api(origin, token, 'GET', '/api/agents')['agents'] if a['id'] == 'shop'][0]['generation']
    api(origin, token, 'PUT', '/api/agents/shop/spec', {**spec, 'limits': {'perJobUsd': 15, 'dailyUsd': 50}})
    until(lambda: [a for a in api(origin, token, 'GET', '/api/agents')['agents'] if a['id'] == 'shop'][0]['generation'] > generation and [a for a in api(origin, token, 'GET', '/api/agents')['agents'] if a['id'] == 'shop'][0]['state'] == 'ready', 40)
    until(lambda: 'Unsaved changes' in pane())
    time.sleep(1)
    tmux('send-keys', '-t', session, 'C-s')
    until(lambda: 'Confirm' in pane())
    tmux('send-keys', '-t', session, 'y')
    until(lambda: re.search(r'Saved\. Only this agent reopened|Limits changed elsewhere|limits changed', pane()))
    time.sleep(.5)
    shoot(window, 'stale-save')
    FINDINGS['tuiStaleSaveNotice'] = [l.strip() for l in pane().splitlines() if re.search(r'Saved\. Only|Limits changed|limits changed', l)][-1]
    time.sleep(3)
    FINDINGS['limitsAfterTuiSave'] = api(origin, token, 'GET', '/api/agents/shop')['spec'].get('limits')
    (OUT / f'findings-{LABEL}.json').write_text(json.dumps(FINDINGS, indent=2, ensure_ascii=False) + '\n')
    print(json.dumps(FINDINGS, indent=2, ensure_ascii=False))
finally:
    if terminal:
        terminal.terminate()
    subprocess.run(['tmux', 'kill-session', '-t', session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    host.terminate()
    host.wait(timeout=15)

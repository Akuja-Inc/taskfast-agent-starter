#!/usr/bin/env python3
"""Capture the slice 8 conversation-list screens from the real OpenTUI client in Zutty/X11.
  python3 docs/tui/newconv-capture.py HOST_TS BEFORE_WORKTREE
HOST_TS is a throwaway Bun script outside the checkout that seeds test/seed-conversations.ts (its release
function exposed) and serves it through startConsole; it prints "console: <link>" and releases the held runs on
SIGUSR1. BEFORE_WORKTREE is the slice 7 worktree (base of this slice) whose TUI makes newconv-before.
The link goes to the TUI only through TASKFAST_CONSOLE_URL. Needs Bun, tmux, Zutty, X11, xwininfo, ImageMagick.
"""
import os, re, shlex, signal, subprocess, sys, time
from pathlib import Path

OUT = Path(__file__).resolve().parent
ROOT = OUT.parents[1]
HOST = sys.argv[1]
BEFORE = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else None  # omit to keep the existing newconv-before
host = subprocess.Popen(["bun", HOST], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd=ROOT)
for line in host.stdout:
    m = re.search(r"console: (\S+)", line)
    if m:
        link = m[1]
        break
else:
    raise SystemExit("host printed no link")
env = dict(os.environ, TASKFAST_CONSOLE_URL=link)
sent = []  # every key sequence, for the evidence file


def tmux(*a):
    return subprocess.check_output(["tmux", *a], text=True)


def cap(s):
    return tmux("capture-pane", "-p", "-t", s)


def wait(s, text, t=30):
    end = time.time() + t
    while time.time() < end:
        if text in cap(s):
            return True
        time.sleep(.2)
    print("WAIT TIMEOUT", s, text)
    return False


def keys(s, *ks, literal=False):
    for k in ks:
        subprocess.run(["tmux", "send-keys", "-t", s, *(["-l"] if literal else []), k], check=True)
        sent.append((s, k if not literal else f'"{k}"'))
        time.sleep(.4)


def goto(s, title):
    """Focus the list and move the cursor (the row marked with the focus pointer in the list column) to title."""
    keys(s, "l")
    for _ in range(80):
        rows = [l[:42] for l in cap(s).splitlines()]
        if any("▶" in r and title in r for r in rows):
            return
        keys(s, "j")
    raise RuntimeError("row not found " + title)


def shot(s, name, cols, rows):
    time.sleep(.8)
    title = "nc-" + name
    z = subprocess.Popen(["zutty", "-quiet", "-title", title, "-geometry", f"{cols}x{rows}", "-font", "DejaVuSansMono", "-fontsize", "14", "-e", "tmux", "attach-session", "-t", s], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            w = re.search(r'(0x[0-9a-f]+) "' + re.escape(title) + '"', subprocess.check_output(["xwininfo", "-root", "-tree"], text=True))
            if w:
                break
            time.sleep(.1)
        time.sleep(1.2)
        subprocess.run(["import", "-window", w[1], str(OUT / f"{name}.png")], check=True)
        (OUT / f"{name}.txt").write_text(cap(s))
    finally:
        z.terminate(); z.wait(timeout=5)


def session(s, cols, rows, root):
    subprocess.run(["tmux", "kill-session", "-t", s], stderr=subprocess.DEVNULL)
    subprocess.run(["tmux", "new-session", "-d", "-s", s, "-x", str(cols), "-y", str(rows), f"cd {shlex.quote(str(root / 'src/tui'))} && exec bun main.tsx"], env=env, check=True)
    subprocess.run(["tmux", "set-option", "-t", s, "status", "off"], check=True)


names = []
try:
    # newconv-before: today's TUI (slice 7) on the same host
    if BEFORE:
        session("nc-before", 130, 44, BEFORE); wait("nc-before", "spend"); time.sleep(3)
        shot("nc-before", "newconv-before", 130, 44); tmux("kill-session", "-t", "nc-before")
    # list, job, search, new chat in one 130 by 44 session
    s = "nc-main"; session(s, 130, 44, ROOT); wait(s, "Conversations"); wait(s, "NEEDS YOU"); time.sleep(2)
    goto(s, "Clean 2,000-row CRM export"); keys(s, "Enter"); wait(s, "Clean 2,000-row CRM export [")
    shot(s, "newconv-list", 130, 44)
    keys(s, "/"); keys(s, "grant report", literal=True); keys(s, "Enter")
    goto(s, "Proofread 40-page grant report"); keys(s, "Enter"); wait(s, "[PAID]")
    keys(s, "/"); keys(s, "Escape"); time.sleep(1)
    shot(s, "newconv-job", 130, 44)
    # answer: the asked-you chat, A, then 1 picks the first option into the line; not sent
    keys(s, "/"); keys(s, "C-u"); keys(s, "Translate restaurant", literal=True); keys(s, "Enter"); goto(s, "Translate restaurant menu"); keys(s, "Enter"); wait(s, "ASKED YOU")
    keys(s, "A"); keys(s, "1"); time.sleep(1)
    shot(s, "newconv-answer", 130, 44)
    keys(s, "Escape")
    # archive: an archivable chat, X, confirm box captured; n cancels
    keys(s, "/"); keys(s, "C-u"); keys(s, "Why so many bids", literal=True); keys(s, "Enter")
    goto(s, "Why so many bids"); keys(s, "Enter"); time.sleep(2)
    keys(s, "X"); wait(s, "Archive \"", 10); time.sleep(1)
    shot(s, "newconv-archive", 130, 44)
    keys(s, "n"); keys(s, "/"); keys(s, "Escape")
    keys(s, "/"); keys(s, "C-u"); keys(s, "CRM", literal=True); keys(s, "Enter")
    for _ in range(12):  # t cycles the chips; stop on Assigned, the CRM job's state
        keys(s, "t")
        if "\u25b8Assigned" in cap(s).splitlines()[4][:42]:
            break
    time.sleep(1.5)
    shot(s, "newconv-search", 130, 44)
    keys(s, "/"); keys(s, "Escape")
    for _ in range(12):  # back to the All chip: a chip left on hides the new chat (see BUG 1 in the differences file)
        if "t All" in cap(s).splitlines()[4][:42]:
            break
        keys(s, "t")
    # narrow
    n = "nc-narrow"; session(n, 90, 32, ROOT); wait(n, "spend"); time.sleep(3)
    shot(n, "newconv-narrow-folded", 90, 32)
    keys(n, "i"); time.sleep(1.5)
    shot(n, "newconv-narrow", 90, 32); tmux("kill-session", "-t", n)
    # new chat: let the held runs finish so the cap has a free slot, then n + first message
    os.kill(host.pid, signal.SIGUSR1); time.sleep(4)
    keys(s, "Escape"); keys(s, "n"); keys(s, "How did today go?", literal=True); keys(s, "Enter")
    wait(s, "31 bids placed", 40); time.sleep(1.5)
    shot(s, "newconv-new-chat", 130, 44); tmux("kill-session", "-t", s)
finally:
    for x in ("nc-before", "nc-main", "nc-narrow"):
        subprocess.run(["tmux", "kill-session", "-t", x], stderr=subprocess.DEVNULL)
    host.terminate()
    host.wait(timeout=30)
(OUT / "newconv-keys.txt").write_text("\n".join(f"{a} {b}" for a, b in sent) + "\n")

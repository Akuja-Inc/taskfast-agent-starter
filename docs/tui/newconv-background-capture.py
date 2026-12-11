#!/usr/bin/env python3
import os, re, subprocess, sys, time
from pathlib import Path

OUT = Path(__file__).resolve().parent
ROOT = OUT.parents[1]
host = subprocess.Popen(["bun", sys.argv[1]], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True, cwd=ROOT)
for line in host.stdout:
    m = re.search(r"console: (\S+)", line)
    if m:
        link = m[1]
        break
else:
    raise SystemExit("host printed no link")
env = dict(os.environ, TASKFAST_CONSOLE_URL=link)
session = f"bg-{os.getpid()}"
tmux = lambda *a: subprocess.run(["tmux", *a], check=True, capture_output=True, text=True).stdout
cap = lambda: tmux("capture-pane", "-t", session, "-p")
subprocess.run(["tmux", "new-session", "-d", "-s", session, "-x", "130", "-y", "44", "-e", f"TASKFAST_CONSOLE_URL={link}", "bun", "run", "tui"], cwd=ROOT, check=True, env=env)
try:
    for _ in range(100):
        if "ACTIVE" in cap():
            break
        time.sleep(.2)
    time.sleep(1)
    tmux("send-keys", "-t", session, "l")
    for _ in range(80):
        rows = [l[:42] for l in cap().splitlines()]
        if any("▶" in r and "Background" in r for r in rows):
            break
        tmux("send-keys", "-t", session, "j")
        time.sleep(.3)
    else:
        raise RuntimeError("Background row not found")
    tmux("send-keys", "-t", session, "Enter")
    time.sleep(2)
    title = "nc-background"
    z = subprocess.Popen(["zutty", "-quiet", "-title", title, "-geometry", "130x44", "-font", "DejaVuSansMono", "-fontsize", "14", "-e", "tmux", "attach-session", "-t", session], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            w = re.search(r'(0x[0-9a-f]+) "' + re.escape(title) + '"', subprocess.check_output(["xwininfo", "-root", "-tree"], text=True))
            if w:
                break
            time.sleep(.1)
        time.sleep(1.5)
        subprocess.run(["import", "-window", w[1], str(OUT / "newconv-background.png")], check=True)
        (OUT / "newconv-background.txt").write_text(cap())
    finally:
        z.terminate(); z.wait(timeout=5)
finally:
    subprocess.run(["tmux", "kill-session", "-t", session])
    host.terminate(); host.wait(timeout=20)

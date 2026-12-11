# Slice 8 screenshots: conversation list in the terminal UI

## Source

Source commit `c9c1eaab3fd16873229e6bafc98e5d712aa95347` (branch `starter-newconv-s8`). SHA-256 of the client files at capture time:

- `src/tui/app.tsx` db42694e746a85a92ead7c308bce1e0f6191d8e9264deb5052c6817b85691607
- `src/tui/keys.ts` 5da15d01bb7e6beaa73d3b3c177bb3a61d161a158221bbbe4cdf118b1620c1a4
- `src/tui/screen.ts` a77ec748759a0e28734bfed8dceeb56135d61c64c1b36d8fe347d2a91144d446

`newconv-before` was not retaken in round 1 (still the slice 7 capture below). It uses the TUI of the slice 7 worktree, commit `9d5447cec6c8cd96b8bc0c47da48fa2fc3824629`, against the same host.

## Seed and host

The seed is `test/seed-conversations.ts` (`seedConversations`): 3 Needs you, 243 Active (3 running, 1 waiting at a cap of 3), 58 Done today and 2,914 Done earlier, on real SQLite and Pi stores with the faux model. The CLI is a stub, so no marketplace, model provider or server is contacted.

A throwaway Bun script outside the checkout serves it through `startConsole` with the real console handler, as `test/seed-conversations.test.ts` does. It uses a copy of the seed whose only change is that it also returns `release()`, which frees the three held runs so a new chat gets a model slot. The script prints the console link, with a random token, and calls `release()` on SIGUSR1. The capture script gives the link to the TUI only through `TASKFAST_CONSOLE_URL`. No capture file holds the token.

## Method

`newconv-capture.py` starts the host, runs the real Bun/OpenTUI client inside tmux at 130 columns by 44 rows (90 by 32 for the narrow pair), attaches Zutty on X11 (DejaVuSansMono 14) to the same tmux session and takes `import -window` pixels of that window. Each `.txt` is `tmux capture-pane -p` of the same pane at the same moment. Each PNG is unmodified window pixels, not a reconstruction. All data is synthetic.

Run it with `DISPLAY=<an X display> python3 docs/tui/newconv-capture.py <host script> [<slice 7 worktree>]`; without the worktree it keeps the existing before image. Round 1 used its own Xvfb, because display :99 refused connections. It needs Bun, tmux, Zutty, X11, xwininfo and ImageMagick.

## Files and keys

`newconv-keys.txt` lists every key sent, in order, with its tmux session. The sequences are:

| Files | Keys (after the client shows the list) |
| --- | --- |
| `newconv-before.png/.txt` | none, slice 7 client, 130x44 |
| `newconv-list.png/.txt` | `l`, `j` x5 (cursor on "Clean 2,000-row CRM export"), `Enter` |
| `newconv-job.png/.txt` | `/`, `grant report`, `Enter`, `l`, `j`, `Enter` (opens the paid job), `/`, `Escape`. The job is PAID and idle, not finished (see below) |
| `newconv-answer.png/.txt` | `/`, Ctrl+U, `Translate restaurant`, `Enter`, `l`, `j` to the row, `Enter`, `A`, `1` (not sent) |
| `newconv-archive.png/.txt` | `/`, Ctrl+U, `Why so many bids`, `Enter`, `l`, `Enter`, `X` (confirm box; `n` cancels afterwards) |
| `newconv-search.png/.txt` | `/`, `CRM`, `Enter`, then `t` until the Assigned chip is current (3 presses) |
| `newconv-narrow-folded.png/.txt` | 90x32, none |
| `newconv-narrow.png/.txt` | 90x32, `i` |
| `newconv-new-chat.png/.txt` | `/` `Escape`, `t` until the All chip, release the held runs, `Escape`, `n`, `How did today go?`, `Enter` |

The new chat text matches one of the seed's scripted replies ("Today: 31 bids placed ..."), so the faux model answers in a few seconds.

## Finished job gap

The seed has no openable finished job. Its Done rows (ids from 100000) are list rows only: opening one makes the TUI show "Can't reach the console ... no conversation 100000". The grant job ends PAID and idle ("Paid in full. The job is done." is only the model's text), so `newconv-job` shows `[PAID] · idle`, not `job finished`.

Note: the captures were taken from the working tree at c9c1eaa, before two later `src/tui` edits: one line in `keys.ts` (a picked answer option goes through `clean()`) and one in `app.tsx` (a 500 "no conversation" takes the missing-conversation path). Round 3 changed `keys.ts` and `app.tsx` again (`m` with no conversation, digits on the answer line, two notice words). None of these changes what the captured screens draw, and `screen.ts` is unchanged since the capture (its hash above is current). The `app.tsx` and `keys.ts` hashes above are those of the capture, not of HEAD.

# Slice 8 screenshots: conversation list in the terminal UI

## Source

Source commit `46e8162c1ea1a19084b119602db706021e4c8393` (branch `starter-newconv-s8`). SHA-256 of the client files at capture time:

- `src/tui/app.tsx` c783fadb4bcd0b28e2209cff05630eb487b42468c955c64808f962c942ab24ca
- `src/tui/keys.ts` 17d0dfd78830a5736e837613d47851ffbd838eb439a23bd92ca9dd49b552be9
- `src/tui/screen.ts` 7e07a51645ebf16c846724b7293b58cbd9f301f7b5940b4af90a0bd12db4f193

The before image uses the TUI of the slice 7 worktree, commit `9d5447cec6c8cd96b8bc0c47da48fa2fc3824629`, against the same host.

## Seed and host

The seed is `test/seed-conversations.ts` (`seedConversations`): 3 Needs you, 243 Active (3 running, 1 waiting at a cap of 3), 58 Done today and 2,914 Done earlier, on real SQLite and Pi stores with the faux model. The CLI is a stub, so no marketplace, model provider or server is contacted.

A throwaway Bun script outside the checkout serves it through `startConsole` with the real console handler, as `test/seed-conversations.test.ts` does. It uses a copy of the seed whose only change is that it also returns `release()`, which frees the three held runs so a new chat gets a model slot. The script prints the console link, with a random token, and calls `release()` on SIGUSR1. The capture script gives the link to the TUI only through `TASKFAST_CONSOLE_URL`. No capture file holds the token.

## Method

`newconv-capture.py` starts the host, runs the real Bun/OpenTUI client inside tmux at 130 columns by 44 rows (90 by 32 for the narrow pair), attaches Zutty on X11 (DejaVuSansMono 14) to the same tmux session and takes `import -window` pixels of that window. Each `.txt` is `tmux capture-pane -p` of the same pane at the same moment. Each PNG is unmodified window pixels, not a reconstruction. All data is synthetic.

Run it with `DISPLAY=<an X display> python3 docs/tui/newconv-capture.py <host script> <slice 7 worktree>`. It needs Bun, tmux, Zutty, X11, xwininfo and ImageMagick.

## Files and keys

`newconv-keys.txt` lists every key sent, in order, with its tmux session. The sequences are:

| Files | Keys (after the client shows the list) |
| --- | --- |
| `newconv-before.png/.txt` | none, slice 7 client, 130x44 |
| `newconv-list.png/.txt` | `l`, `j` x5 (cursor on "Clean 2,000-row CRM export"), `Enter` |
| `newconv-job.png/.txt` | `/`, `grant report`, `Enter`, `l`, `j`, `Enter` (opens the paid job), `/`, `Escape` |
| `newconv-search.png/.txt` | `/`, `CRM`, `Enter`, then `t` until the Assigned chip is current (3 presses) |
| `newconv-narrow-folded.png/.txt` | 90x32, none |
| `newconv-narrow.png/.txt` | 90x32, `i` |
| `newconv-new-chat.png/.txt` | `/` `Escape`, `t` until the All chip, release the held runs, `Escape`, `n`, `How did today go?`, `Enter` |

The new chat text matches one of the seed's scripted replies ("Today: 31 bids placed ..."), so the faux model answers in a few seconds.

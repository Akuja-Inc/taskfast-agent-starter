# Background conversation (starter#252, slice 5b)

The operator answered plan question 1 on 2026-12-11: one background conversation. This page records the decisions the code and tests carry.

- **One row, always listed.** A `background` row titled "Background" takes every check-in and every event with no job. Job events keep their job conversations. The list labels it Background and never calls it the main conversation (plan decision 6).
- **Routing switch.** `route()` in `conversations.ts` sends a non-job event to `openBackground()`, and `checkin()` queues its text as the row's opening input. Switching back is one line in `route()` and one in `checkin()`.
- **Daily reset.** The first call on a new UTC day finds the row from an earlier day. If it is idle, has no waiting run, no pending input and no note, it moves to Done with the reason "reset at 00:00 UTC", and a new row opens. The new conversation's first input starts with the open-work summary, which is the handoff. Pi cannot delete or reset a peer conversation, so a reset is a new conversation. Policy, notes, routes and every other session document stay, as `src/core/agent.test.ts` shows for `reset()` on the earlier conversation.
- **A held row does not reset.** A question, a refusal, an uncertain write or an abandoned event holds the row, so the operator can still answer it. The reset happens on the next call after the operator clears it.
- **Summary once a day.** The open-work summary starts the day's conversation only. Later check-ins and events send their own text, so the model's prompt cache stays warm.
- **Check-ins.** One waits at a time: a check-in is skipped while the row has a pending input, waits for the run cap, is running, or holds an open question. An uncertain, refused or abandoned note does not block the next check-in.
- **Existing stores.** Event and check-in rows opened before this change finish as before. A retried event keeps the conversation it was pinned to.
- **Seed.** The slice 7 seed gains one Background row, so its bulk rows lose one bid placed (167, not 168 in the chip).
- **Captures.** `docs/console/newconv-background.png` comes from `PLAYWRIGHT=<playwright folder> node --experimental-transform-types docs/console/newconv-background-capture.mjs`, on the slice 7 seed. `docs/tui/newconv-background.png` and `.txt` come from `docs/tui/newconv-background-capture.py <host script>` under Xvfb, with Zutty and tmux at 130 by 44, against a throwaway host that serves the same seed.

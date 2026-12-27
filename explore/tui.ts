// The terminal console's rules and actions for `bun run explore tui`. Each rule of our own names
// the promise it checks.
import { always, eventually, now } from "@antithesishq/bombadil";
import { actions, extract, weighted, type ActionTemplate } from "@antithesishq/bombadil/terminal";

export { exitSuccess, noReplacementChars } from "@antithesishq/bombadil/terminal/defaults";

const COMPOSER = " Message · Enter follow-up";

const seen = extract(({ grid }) => {
  const rows = Array.from({ length: grid.size.rows }, (_, index) => grid.rowText(index));
  const screen = rows.join("\n");
  // The typed text is on the row under the composer's title, right of the box's left edge.
  const title = rows.findIndex((row) => row.includes(COMPOSER));
  const typed = title < 0 ? "" : rows[title + 1]?.slice(rows[title]!.indexOf(COMPOSER) - 1) ?? "";
  // Only a whole text counts: it ends at the box's edge, and the reply is on the next row. A text
  // clipped by a resize, or wrapped onto a second row, can share its start with another message.
  const sent = rows.flatMap((row, index) => /— |No reply yet/.test(rows[index + 1] ?? "") ? /\bYOU +\d\d:\d\d +([05-9]{16}[^│█▀▄]*)[│█▀▄]/.exec(row)?.[1]?.trimEnd() ?? [] : []);
  const composer: "empty" | "digits" | "other" = title < 0 ? "other"
    : screen.includes("Your message to the agent") ? "empty" : /[05-9]{8}/.test(typed) ? "digits" : "other";
  return {
    token: /token=[0-9a-f]/i.test(screen) || (screen.match(/[0-9a-f]{40}/gi) ?? []).some((hex) => hex.replace(/\d/g, "").length >= 8),
    // The Timeline tab of a ready agent, wide enough for both columns, with no help over it.
    listMissing: grid.size.columns >= 100 && screen.includes("[1 Timeline]") && !screen.includes(" Keys ") && !screen.includes("Conversations ·"),
    composer,
    copies: sent.filter((text, index) => sent.indexOf(text) !== index),
  };
});

// README.md "Terminal UI": the conversation list folds only below 100 columns (src/tui/keys.ts).
// OpenTUI redraws a resize about 100 ms late, so the list has 500 ms. Longer would let a stray key (i) hide a fault.
export const wideScreenShowsConversations = always(now(() => seen.current.listMissing).implies(eventually(() => !seen.current.listMissing).within(500, "milliseconds")));
// README.md "Terminal UI": the TUI keeps the token in memory, so no screen shows it.
export const tokenNeverOnScreen = always(() => !seen.current.token);
// README.md "Terminal UI" and src/console-session.ts: a retry keeps its request ID, so one send adds the message once.
// A resize reflows the old frame until the redraw, which can cut messages to the same start, so a
// repeat counts only when it lasts 500 ms.
export const oneSendAddsOneMessage = always(now(() => seen.current.copies.length > 0).implies(eventually(() => seen.current.copies.length === 0).within(500, "milliseconds")));

const type = (pattern: string): ActionTemplate => ({ TypeText: { Regexp: pattern } });
// Not q, which ends the run, and not o, which starts xdg-open.
const KEYS = ["1", "2", "j", "k", "g", "G", "\\t", "<", ">", "\\r", "r", "s", "w", "p", "f", "y", "n", "c", "R", "a", "d", "A", "X", "\\[", "\\]", "/", "t", "l", "i", "\\?", "\\x13"];

export const explore = weighted([
  // A digit 1 to 4 picks a tab or an offered answer, so the marker text has none.
  [50, actions(() => (seen.current.composer === "empty" ? [type("[05-9]{16}")] : []))],
  [50, actions(() => (seen.current.composer === "digits" ? [type("\\r")] : []))],
  [12, type("m")],
  [8, type("\\x1b")],
  [30, actions(() => KEYS.map(type))],
  [3, { Resize: { columns: [60, 160], rows: 40 } }],
  [3, { ScrollUp: {} }],
  [3, { ScrollDown: {} }],
  [2, { Wait: {} }],
]);

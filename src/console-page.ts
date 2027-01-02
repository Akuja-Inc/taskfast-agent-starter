import { capabilitiesPage, CAPABILITIES_CSS, capabilityRules, readCapabilityFolder } from "./console-capabilities-page.js";
import { follow } from "./console-live.js";
import { consoleNavigation } from "./console-navigation.js";
import { markdown } from "./console-markdown.js";
import { consoleProjection } from "./console-projection.js";
import { consoleDrafts } from "./console-drafts.js";
import { consoleProtocol } from "./console-protocol.js";
import { consoleSession } from "./console-session.js";
import { foldPolls } from "./console-polling.js";
import { KEEP_DAYS, MAX_INSTRUCTIONS, POLL_MINUTES, RUNNING } from "./core/spec.js";

// The page runs the same stream follower and markdown subset as the terminal UI.
export const LIVE = follow.toString();
const MARKDOWN = markdown.toString();
const PROJECTION = consoleProjection.toString();
const SESSION = consoleSession.toString();
const DRAFTS = consoleDrafts.toString();
const PROTOCOL = consoleProtocol.toString();
const FOLD_POLLS = foldPolls.toString();

// The console's single page. Kept as a module because the TypeScript build copies no
// HTML. Everything from the server or the marketplace is set as text, never as markup.
export const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Agent console</title>
<style>
:root { --yellow: #FFCC00; --ground: #F2F2EF; --panel: #FFFFFF; --ink: #0B0B0B; --soft: #3D3D38; --muted: #5E5E56; --hairline: rgba(11,11,11,.72); --agent: #1D4ED8; --cli: #7C3AED; --ok: #1D6B34; --warn: #B45309; --warn-bg: #FDF3E3; --bad: #B3261E; --square: #0B0B0B; --code-bg: #0B0B0B; --code-ink: #E9E7DC; --chrome-line: #4A4E55; --chrome-well: #17191c; --chrome-panel: #1C1C19; --chrome-text: #F2F1EA; --chrome-ok: #56D364; --chrome-bad: #F85149; --primary-bg: #0B0B0B; --primary-ink: #FFF; --band-rule: 1px solid #0B0B0B; --sq-ring: none; --sans: "Segoe UI", Frutiger, "Frutiger Next", Roboto, "Helvetica Neue", "Noto Sans", "Liberation Sans", Arial, system-ui, sans-serif; accent-color: var(--agent); }
[data-theme="dark"] { --ground: #131311; --panel: var(--chrome-panel); --ink: var(--chrome-text); --soft: #C9C8BE; --muted: #A3A298; --hairline: rgba(242,241,234,.5); --agent: #7AA8FF; --cli: #B794F6; --ok: var(--chrome-ok); --warn: #D29922; --warn-bg: #3A2E10; --bad: var(--chrome-bad); --square: #000000; --primary-bg: var(--yellow); --primary-ink: #0B0B0B; --band-rule: 3px solid #0B0B0B; --sq-ring: 1px solid rgba(255,255,255,.28); }
* { box-sizing: border-box; }
html { scrollbar-color: var(--muted) var(--ground); }
body { margin: 0; background: var(--ground); color: var(--ink); font: 15px/1.45 var(--sans); caret-color: var(--agent); }
::selection { background: var(--yellow); color: #0B0B0B; }
code, pre, .mono { font-family: ui-monospace, "SFMono-Regular", Menlo, monospace; }
.num { font-variant-numeric: tabular-nums; }
a { color: var(--agent); text-underline-offset: 3px; }
button, input, select, textarea { font: inherit; }
:focus-visible { outline: 2px solid var(--agent); outline-offset: 2px; }
button { min-height: 44px; padding: 0 16px; border-radius: 6px; border: 1px solid var(--ink); background: var(--panel); color: var(--ink); cursor: pointer; display: inline-flex; align-items: center; gap: 8px; }
button.primary { background: var(--primary-bg); border-color: var(--primary-bg); color: var(--primary-ink); font-weight: 600; }
input, select, textarea { padding: 10px; border: 1px solid var(--muted); border-radius: 6px; min-height: 44px; background: var(--panel); color: var(--ink); width: 100%; }
label { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--soft); }
.band { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 12px; background: var(--yellow); color: #0B0B0B; border: 1px solid #0B0B0B; border-bottom: var(--band-rule); font-weight: 700; letter-spacing: .01em; padding: 8px 18px; }
.band-title { display: flex; align-items: baseline; gap: 12px; flex: 1; min-width: 0; }
.band-plate { display: inline-flex; align-items: center; justify-content: center; min-width: 44px; height: 44px; background: var(--square); color: #FFF; font-size: 24px; }
.band .msg { font-weight: 500; color: rgba(11,11,11,.72); }
.banner { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; font-size: 13px; font-weight: 600; letter-spacing: .04em; padding: 6px 24px; }
.banner .host { font-weight: 400; letter-spacing: .02em; opacity: .85; font-size: 12px; }
.banner.local { background: #2E5E8C; color: #FFF; } .banner.staging { background: #F2C14E; color: #2B2000; } .banner.prod { background: var(--bad); color: #FFF; }
header { background: #0B0B0B; color: var(--chrome-text); }
header .row, .page { max-width: 1280px; margin: 0 auto; padding: 10px 24px; display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: center; }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 700; }
.sq.brand-sq { background: var(--yellow); color: #14532D; }
.sq.brand-sq.paused { color: #7F1D1D; }
header .rule { align-self: stretch; width: 1px; background: var(--chrome-line); }
header .switcher { display: inline-flex; align-items: center; gap: 6px; background: var(--chrome-panel); border: 1px solid var(--chrome-line); border-radius: 6px; padding: 4px 6px 4px 4px; }
header .switcher select { background: none; border: none; min-height: 40px; color: var(--chrome-text); width: auto; }
header button { background: transparent; color: var(--chrome-text); border-color: var(--chrome-line); }
header button.theme { padding: 0; width: 44px; justify-content: center; }
nav { display: flex; align-items: center; }
nav a { display: inline-flex; align-items: center; min-height: 44px; padding: 0 14px; color: var(--chrome-text); text-decoration: none; }
nav a[aria-current="page"] { background: var(--yellow); color: #0B0B0B; font-weight: 700; }
.spacer { margin-left: auto; display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.frozen { background: var(--bad); color: #FFF; padding: 10px 24px; font-size: 14px; }
.page { padding: 24px; align-items: flex-start; gap: 24px; }
main { flex: 999 1 560px; min-width: 0; display: flex; flex-direction: column; gap: 16px; }
aside { flex: 1 1 320px; min-width: 0; display: flex; flex-direction: column; gap: 16px; }
.section { display: flex; flex-direction: column; gap: 12px; }
[hidden] { display: none !important; }
.card { background: var(--panel); border: 1px solid var(--hairline); border-radius: 2px; padding: 16px 18px; display: flex; flex-direction: column; gap: 10px; }
.card.attn { border-color: var(--warn); }
.attn-head { display: flex; gap: 10px; align-items: center; }
.attn-head strong { min-width: 0; overflow-wrap: anywhere; }
.attn-head + div { overflow-wrap: anywhere; }
/* A phone gives a long action key its own row, so the two controls stay at the tag row's right end. */
@media (max-width: 640px) { .attn-head:has(> strong.mono) { flex-wrap: wrap; } .attn-head > strong.mono { order: 1; flex-basis: 100%; } }
.attn-actions { flex: none; margin-left: auto; display: inline-flex; gap: 8px; }
.attn-actions .sq { border: none; padding: 0; }
.attn-actions .sq.fix { background: var(--warn); }
.attn-actions .sq.fix:hover { background: var(--bad); }
.attn-actions .sq.dismiss:hover { color: var(--warn); }
/* What the agent reads: one card of owned blocks in prompt order, each headed on Ground. */
.card.reads { padding: 0; gap: 0; overflow: hidden; }
.reads-block + .reads-block, .reads-raw { border-top: 1px solid var(--hairline); }
.reads-head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 12px 18px; background: var(--ground); border-bottom: 1px solid var(--hairline); }
.reads-title { font-weight: 700; }
.reads-body { padding: 14px 18px; display: flex; flex-direction: column; gap: 12px; }
.reads-list { margin: 0; padding-left: 26px; display: flex; flex-direction: column; gap: 4px; }
.reads-list li::marker { color: var(--muted); font-variant-numeric: tabular-nums; }
.reads-row { display: flex; gap: 12px; align-items: center; min-height: 44px; overflow-wrap: anywhere; }
/* Row actions: solid 28px squares, each with an invisible 44px hit area. */
.row-actions { flex: none; margin-left: auto; display: inline-flex; gap: 16px; }
.row-actions .sq { position: relative; min-height: 28px; padding: 0; border: none; border-radius: 0; }
.row-actions .sq::before { content: ""; position: absolute; inset: -8px; }
.row-edit { flex: 1; }
.limit-input { width: 9em; min-height: 36px; padding: 6px 8px; text-align: right; font-variant-numeric: tabular-nums; }
.limit-notice:empty { display: none; }
.row-edit input { flex: 1 1 280px; width: auto; }
.reads-raw > summary { min-height: 44px; padding: 12px 18px; cursor: pointer; }
.reads-raw > pre { margin: 0 18px 16px; }
.note { padding: 12px 16px; border-radius: 2px; background: var(--warn-bg); border: 1px solid var(--warn); color: var(--ink); font-size: 14px; }
.tag { font: 700 11px/1 var(--sans); letter-spacing: .07em; text-transform: uppercase; padding: 5px 8px; border-radius: 2px; background: var(--square); color: #FFF; }
.tag.warn { background: var(--warn); } .tag.bad { background: var(--bad); }
.sq { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; flex: none; background: var(--square); color: #FFF; outline: var(--sq-ring); }
.sq svg { width: 16px; height: 16px; }
.sq.agent { background: var(--agent); } .sq.you { background: var(--yellow); color: #0B0B0B; outline: 1px solid rgba(11,11,11,.28); } .sq.cli { background: var(--cli); }
.sq.ok { background: var(--ok); } .sq.warn { background: var(--warn); } .sq.bad { background: var(--bad); }
.turn { padding: 0; gap: 0; overflow: hidden; }
/* Event heads are native buttons: reset the base button chrome so the row keeps its look. */
.turn > .head { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; min-height: 0; padding: 12px 18px; border: none; border-bottom: 1px solid var(--hairline); border-radius: 0; background: var(--ground); text-align: left; }
.raw-chev { display: inline-flex; color: var(--muted); }
.head[aria-expanded="true"] .raw-chev { transform: rotate(180deg); }
.turn > .body { padding: 16px 18px; display: flex; flex-direction: column; gap: 14px; }
.poll-run { border: 1px solid var(--hairline); border-radius: 2px; background: var(--panel); min-width: 0; }
.poll-run > summary, .poll-check > summary { list-style: none; display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 12px 18px; cursor: pointer; scroll-margin-top: var(--under-band); }
.poll-run summary::-webkit-details-marker { display: none; }
.poll-run summary .raw-chev { margin-left: auto; flex: none; }
.poll-run[open] > summary > .raw-chev, .poll-check[open] > summary > .raw-chev { transform: rotate(180deg); }
.poll-heading { min-width: 0; flex: 1; }
.poll-title { display: flex; gap: 12px; flex-wrap: wrap; align-items: baseline; }
.poll-meta, .poll-scope { display: block; margin-top: 4px; overflow-wrap: anywhere; }
.poll-check { border-top: 1px solid var(--hairline); }
.poll-check > summary { flex-wrap: wrap; background: var(--ground); }
.poll-check > .turn { border: none; border-top: 1px solid var(--hairline); border-radius: 0; }
.call-result { flex-basis: 100%; min-width: 0; }
.band .msg { overflow-wrap: anywhere; }
@media (max-width: 640px) { .band { flex-wrap: wrap; } .poll-run > summary, .poll-check > summary { padding: 12px; } }
.small { font-size: 13px; color: var(--muted); }
.head-msg { flex: 1 1 300px; font-size: 15px; color: var(--ink); }
.reply { display: flex; flex-direction: column; gap: 6px; }
.reply-text { flex: 1 1 320px; margin: 0; line-height: 1.35; display: flex; gap: 10px; align-items: flex-start; }
/* Reply markdown: tight blocks, the model's newlines kept, code on the Sign Black plate. */
.md { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.md p, .md ul, .md ol { margin: 0; }
.md p, .md li { white-space: pre-line; overflow-wrap: anywhere; }
.md ul, .md ol { padding-left: 22px; display: flex; flex-direction: column; gap: 2px; }
.md li::marker { color: var(--muted); }
.md li > ul, .md li > ol { margin-top: 2px; }
.md code { font-size: 13px; padding: 1px 5px; border-radius: 2px; background: var(--code-bg); color: var(--code-ink); }
.md table { border-collapse: collapse; }
.md th, .md td { padding: 3px 10px; border: 1px solid var(--hairline); text-align: left; vertical-align: top; overflow-wrap: anywhere; }
.md th { font-weight: 600; background: var(--ground); }
.calls { display: flex; flex-direction: column; gap: 4px; font: 13px ui-monospace, monospace; }
.call { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; padding: 6px 10px; border-radius: 2px; background: var(--ground); }
.call.failed, .call.uncertain { background: var(--warn-bg); }
.call .name { flex: 1 1 240px; overflow-wrap: anywhere; }
button.calls-chip { position: relative; min-height: 28px; height: 28px; padding: 0 4px; border: none; background: none; color: var(--cli); font-size: 13px; gap: 6px; }
button.calls-chip::before { content: ""; position: absolute; left: -4px; right: -4px; top: 50%; transform: translateY(-50%); height: 44px; }
.calls-chip .num { color: var(--ink); }
.dot { width: 8px; height: 8px; border-radius: 50%; flex: none; }
.dot.warn { background: var(--warn); } .dot.bad { background: var(--bad); }
/* Only the newest turn's dots pulse: a historical failure stands still, so an idle page keeps the compositor free. */
.dot.live { animation: dotpulse 1.6s ease-in-out infinite; }
@keyframes dotpulse { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: .4; transform: scale(.68); } }
@media (prefers-reduced-motion: reduce) { .dot.live { animation: none; } }
.task { display: flex; flex-direction: column; gap: 2px; position: relative; padding: 6px 36px 6px 10px; border: 1px solid var(--hairline); border-radius: 2px; background: var(--panel); color: var(--ink); text-decoration: none; }
.task .go { position: absolute; top: 6px; right: 6px; width: 18px; height: 18px; }
.monu { font-size: clamp(48px, 6vw, 64px); font-weight: 800; letter-spacing: -.02em; }
pre { margin: 0; padding: 10px 12px; border-radius: 2px; background: var(--code-bg); color: var(--code-ink); font-size: 12px; white-space: pre-wrap; overflow-wrap: anywhere; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.json { position: relative; }
.json pre { padding-right: 104px; min-height: 52px; }
.copy { position: absolute; top: 6px; right: 6px; padding: 0 10px; gap: 6px; font-size: 12px; background: var(--chrome-panel); color: var(--code-ink); border-color: var(--chrome-line); }
.copy:hover { background: #2A2D31; }
.copy.done { background: var(--ok); border-color: var(--ok); color: #FFF; }
.copy.failed { background: var(--bad); border-color: var(--bad); color: #FFF; }
.check { display: flex; gap: 10px; align-items: center; }
.check .word { font-weight: 700; min-width: 5em; } .check .word.ok { color: var(--ok); } .check .word.warn { color: var(--warn); }
.grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 14px; }
@media (max-width: 640px) { .grid { grid-template-columns: minmax(0, 1fr); } }
form.inline { display: flex; flex-direction: row; flex-wrap: wrap; gap: 10px; align-items: flex-end; }
form.inline label { flex: 1 1 280px; }
.samples { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.samples-label { font-size: 12px; color: var(--muted); }
.sample { border: 1px dashed var(--muted); border-radius: 999px; background: none; color: var(--soft); padding: 4px 12px; min-height: 30px; font-size: 13px; }
.sample:hover { border-style: solid; color: var(--ink); }
.hint { display: flex; justify-content: flex-end; gap: 14px; font-size: 12px; color: var(--muted); }
kbd { font: 600 11px ui-monospace, monospace; background: var(--ground); border: 1px solid var(--hairline); border-bottom-width: 2px; border-radius: 3px; padding: 1px 5px; color: var(--soft); }
textarea::placeholder { color: var(--muted); }
.queue-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 12px; align-items: start; background: var(--ground); border-style: dashed; color: var(--soft); }
.queue-row::before { content: "Queued"; content: "Queued" / ""; grid-column: 1; grid-row: 1; justify-self: end; align-self: center; font-size: 24px; font-weight: 700; line-height: 1; color: var(--muted); opacity: .2; pointer-events: none; }
.queue-mode, .queue-text { grid-column: 1; }
.queue-mode { grid-row: 1; padding-right: 104px; font-size: 13px; font-weight: 700; }
.queue-when { font-weight: 400; color: var(--muted); }
.queue-text { grid-row: 2; }
.queue-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.queue-actions { grid-column: 2; grid-row: 1 / 3; display: flex; flex-direction: column; gap: 8px; }
.queue-actions button { justify-content: center; }
@media (max-width: 640px) { .queue-row { grid-template-columns: minmax(0, 1fr); } .queue-actions { grid-column: 1; grid-row: 3; flex-direction: row; flex-wrap: wrap; } }
.queue-error { grid-column: 1 / -1; }
.queue-error:empty, .queue-notice:empty, .list-notice:empty { display: none; }
.list-notice { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
button:disabled, button[aria-disabled="true"] { cursor: wait; opacity: .6; }
.startup { overflow-wrap: anywhere; }
.startup-actions { display: flex; flex-wrap: wrap; gap: 10px; }
.startup-feedback:empty { display: none; }
header .switcher, header .spacer { min-width: 0; max-width: 100%; }
header .switcher select { min-width: 0; max-width: 100%; }
.sq.brand-sq.unready { color: #0B0B0B; }
.error { color: var(--bad); font-size: 14px; }
.unlock { max-width: 560px; margin: 0 auto; padding: 72px 24px; display: flex; flex-direction: column; gap: 16px; }
/* The rail: marks beside the turns, sized from --composer-space to end above the pinned composer. --under-band clears the sticky band. */
.railed { --under-band: 56px; display: grid; grid-template-columns: minmax(0, 1fr) 30px; gap: 12px; align-items: start; }
.railed > .turns { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.turn { scroll-margin-top: var(--under-band); }
.rail { position: sticky; top: var(--under-band); height: calc(100vh - var(--under-band) - var(--composer-space, 240px) - 16px); min-height: 120px; display: flex; flex-direction: column; gap: 1px; }
/* The rail passes under the band like content, and rises above it only while a peek is open. */
.rail:hover, .rail:focus-within { z-index: 3; }
.rail-earlier { flex: none; display: flex; flex-direction: column; gap: 2px; padding-bottom: 6px; margin-bottom: 5px; border-bottom: 1px dashed var(--muted); }
.rail-earlier button.tick { flex: 0 0 4px; max-height: none; }
button.tick { position: relative; flex: 1 1 0; min-height: 1px; max-height: 14px; padding: 0; border: none; border-radius: 0; background: none; justify-content: flex-end; align-items: stretch; }
.tick::after { content: ""; width: 12px; background: var(--ink); }
.tick.poll::after { background: var(--muted); opacity: .45; }
.tick.operator::after { width: 24px; background: var(--yellow); outline: 1px solid #0B0B0B; outline-offset: -1px; }
.tick.bad::after, .tick.warn::after { width: 18px; opacity: 1; }
.tick.bad::after { background: var(--bad); } .tick.warn::after { background: var(--warn); }
.tick:hover::after, .tick[aria-current="true"]::after { width: 30px; opacity: 1; }
.tick[aria-current="true"]:not(.operator)::after { background: var(--ink); }
.tick:focus-visible { outline-offset: 0; }
.peek { display: none; position: absolute; right: calc(100% + 10px); top: 50%; transform: translateY(-50%); width: max-content; max-width: 320px; flex-direction: column; gap: 4px; padding: 8px 10px; background: var(--panel); border: 1px solid var(--hairline); color: var(--ink); font-size: 13px; text-align: left; z-index: 4; pointer-events: none; }
.peek-text { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.tick:hover .peek, .tick:focus-visible .peek { display: flex; }
.card.earlier { flex-direction: row; align-items: center; justify-content: space-between; gap: 12px; }
/* The composer stays on the bottom edge while the timeline scrolls under it. */
form.composer { position: sticky; bottom: 0; z-index: 3; display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px 10px; align-items: end; }
form.composer > label { grid-column: 1; }
form.composer button.send { grid-column: 2; grid-row: 1; justify-content: center; }
form.composer .samples, form.composer .hint { grid-column: 1 / -1; }
/* A pictogram square (.sq) sized as a control. */
button.jump { display: none; position: absolute; left: 50%; top: -58px; transform: translateX(-50%); width: 44px; height: 44px; padding: 0; border-radius: 0; border-color: var(--square); }
button.jump svg { transform: rotate(90deg); }
body.away button.jump { display: inline-flex; }
@media (max-width: 640px) { .railed { grid-template-columns: minmax(0, 1fr); } .rail { display: none; } form.composer .samples, form.composer .hint { display: none; } }
/* Many conversations: the list, the selected conversation and the agent panel in a 1,600 px page. */
header .row { max-width: 1600px; }
.page.three { max-width: 1600px; display: grid; grid-template-columns: 360px minmax(0, 1fr) 300px; align-items: start; gap: 24px; }
.page.three > main, .page.three > aside { min-width: 0; }
.page.three > aside .band { position: static; }
.page.three > aside { position: sticky; top: 0; max-height: 100vh; overflow-y: auto; overscroll-behavior: contain; }
@media (max-width: 1099px) { .page.three { grid-template-columns: minmax(0, 1fr); } .page.three > aside { position: static; max-height: none; overflow-y: visible; } }
.convs { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.convs-list { display: flex; flex-direction: column; gap: 12px; }
.convs .band { position: static; padding: 6px 14px; min-height: 44px; }
.convs .band-plate { min-width: 36px; height: 32px; font-size: 18px; }
.convs .find { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; }
.convs .search { display: block; position: relative; }
.convs .search svg { position: absolute; left: 12px; top: 15px; color: var(--muted); }
.convs .search input { padding-left: 36px; }
.convs .chips { display: flex; flex-wrap: wrap; gap: 6px; }
.convs .chip { min-height: 30px; padding: 0 10px; font-size: 13px; border-radius: 2px; border-color: var(--hairline); gap: 6px; }
.convs .chip .num { color: var(--muted); }
.convs .chip[aria-pressed="true"] { background: var(--ink); border-color: var(--ink); color: var(--panel); font-weight: 600; }
.convs .chip[aria-pressed="true"] .num { color: inherit; opacity: .75; }
.convs .rows { background: var(--panel); border: 1px solid var(--hairline); border-radius: 2px; display: flex; flex-direction: column; }
.convs .row { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; gap: 4px 10px; align-items: start; padding: 10px 12px; text-decoration: none; color: var(--ink); }
.convs .row + .row { border-top: 1px solid var(--hairline); }
.convs .row.attn { background: var(--warn-bg); }
.convs .row[aria-current="true"] { background: var(--yellow); color: #0B0B0B; }
.convs .row[aria-current="true"] .meta, .convs .row[aria-current="true"] .when, .convs .row[aria-current="true"] .jstate, .convs .row[aria-current="true"] .why, .convs .row[aria-current="true"] .run, .convs .row[aria-current="true"] .wait { color: rgba(11,11,11,.72); }
.convs .row[aria-current="true"] .run .dot { background: #0B0B0B; }
.convs .row .title { font-weight: 600; line-height: 1.3; overflow-wrap: anywhere; }
.convs .row .meta { grid-column: 2 / -1; font-size: 13px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 2px 8px; }
.convs .row .when { font-size: 12px; color: var(--muted); white-space: nowrap; padding-top: 2px; }
.convs .row .why { grid-column: 2 / -1; font-size: 13px; color: var(--ink); overflow-wrap: anywhere; }
.convs .jstate { font: 700 11px/1.6 var(--sans); letter-spacing: .07em; text-transform: uppercase; color: var(--soft); }
.convs .run { display: inline-flex; align-items: center; gap: 6px; font-weight: 700; font-size: 12px; color: var(--ok); }
.convs .run .dot { background: var(--ok); }
.convs .wait { font-weight: 700; font-size: 12px; color: var(--warn); }
.sq.job { background: var(--square); } .sq.event { background: var(--muted); }
.convs .more { display: flex; justify-content: space-between; align-items: center; gap: 8px; padding: 8px 12px; border-top: 1px solid var(--hairline); font-size: 13px; color: var(--muted); }
.convs .more button { min-height: 32px; font-size: 13px; padding: 0 10px; }
.convs .empty { padding: 10px 12px; font-size: 13px; color: var(--muted); }
.convs details.fold > summary { list-style: none; display: flex; align-items: center; gap: 12px; min-height: 44px; padding: 6px 14px; background: var(--panel); border: 1px solid var(--hairline); border-radius: 2px; cursor: pointer; font-weight: 700; }
.convs details.fold > summary::-webkit-details-marker { display: none; }
.convs details.fold > summary .msg { font-weight: 500; color: var(--muted); flex: 1; }
.convs details.fold[open] > .rows { border-top: none; }
.convhead { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; gap: 6px 12px; align-items: start; }
.convhead h1 { margin: 0; font-size: 20px; line-height: 1.25; letter-spacing: -.005em; overflow-wrap: anywhere; }
.convhead .titleline { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; min-width: 0; }
.convhead .titleline .tag.ok { background: var(--ok); }
.convhead .facts { grid-column: 2 / -1; display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 13px; color: var(--soft); }
.convhead .acts { display: flex; gap: 8px; align-items: center; }
.convhead .refused { grid-column: 1 / -1; margin: 0; }
.card.seed { background: var(--ground); }
.seed summary { cursor: pointer; display: flex; gap: 10px; align-items: center; font-weight: 600; min-height: 32px; }
.card.ask { border: 2px solid var(--ink); }
.ask .q { font-size: 17px; font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
.ask .opts { display: flex; flex-wrap: wrap; gap: 8px; }
.slotbar { display: grid; grid-template-columns: repeat(auto-fill, minmax(76px, 1fr)); gap: 4px; }
.slot { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; background: var(--square); color: #FFF; font-size: 13px; min-height: 56px; overflow-wrap: anywhere; }
.slot b { font-size: 11px; letter-spacing: .07em; text-transform: uppercase; color: var(--chrome-ok); }
.slot.free { background: var(--ground); color: var(--muted); } .slot.free b { color: var(--muted); }
.notice-wait { display: flex; gap: 12px; align-items: center; padding: 12px 16px; background: var(--warn-bg); border: 1px solid var(--warn); border-radius: 2px; font-size: 14px; }
${CAPABILITIES_CSS}
</style>
<script>try{var t=localStorage.getItem("tf-theme");if(t!=="dark"&&t!=="light")t=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";document.documentElement.dataset.theme=t;}catch(e){}</script>
</head>
<body>
<div id="app"></div>
<script>
"use strict";
const app = document.getElementById("app");
const store = { get: (k) => { try { return sessionStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { sessionStorage.setItem(k, v); } catch {} }, drop: (k) => { try { sessionStorage.removeItem(k); } catch {} } };
const tokenLink = /^#token=([0-9a-f]{64})$/;
const fromLink = tokenLink.exec(location.hash);
if (fromLink) { store.set("token", fromLink[1]); history.replaceState(history.state, "", location.pathname + location.search); }
// A token link in an open tab is same-document navigation, so startup above never sees it.
// Reload rather than install in place: old requests' 401s could clear the new token.
addEventListener("hashchange", () => { if (tokenLink.test(location.hash)) location.reload(); });
const destinations = (${consoleNavigation.toString()})();
const initialDestination = destinations.read(location.pathname, location.search);
let navigationIndex = history.state && Number.isInteger(history.state.consoleNavigation) ? history.state.consoleNavigation : 0;
let revertingNavigation = false;
// A saved address can name a page by a name it no longer uses; show the current one.
const savedTabName = new URLSearchParams(location.search).get("tab");
let navigationUrl = savedTabName && !initialDestination.invalid && savedTabName !== initialDestination.tab ? destinations.href(initialDestination) : location.pathname + location.search;
history.replaceState({ consoleNavigation: navigationIndex }, "", navigationUrl);
let token = store.get("token");
const ui = { agent: initialDestination.agent || (initialDestination.invalid ? null : store.get("agent")), tab: initialDestination.tab, conversation: initialDestination.conversation, missing: false, capability: initialDestination.capability, invalidDestination: initialDestination.invalid, open: new Set(initialDestination.open), raw: new Set(initialDestination.raw), folds: new Set(), checks: new Set(), draft: "", draftFor: initialDestination.conversation ?? undefined, messageError: "", notices: new Map(), error: "", specDraft: null, reopening: false, focusComposer: true, scrollComposer: false, windowN: 12 };
let revealLinkedPanels = true;
let list = null, view = null;
const drafts = new Map(), startupRequests = new Map();
const selected = () => list && list.agents.find((a) => a.id === ui.agent);
const stateOf = (entry) => entry ? entry.state : "missing";
const generationOf = (entry) => entry ? entry.generation : 0;
const ready = () => stateOf(selected()) === "ready";
// The list belongs to the agent; the view and its stream to one conversation of it.
const listKey = () => token && ready() ? token + " " + ui.agent + " " + generationOf(selected()) : null;
const selectionKey = () => { const key = listKey(); return key && ui.conversation !== null ? key + " c" + ui.conversation : key; };
// The conversation the view shows; undefined before the view names one, which is the root's.
const convId = () => view && view.selected ? view.selected.id : undefined;
const shownId = () => ui.conversation ?? convId();
function selectAgent(id) {
  if (id === ui.agent) return;
  if (!navigate(destinationAt({ agent: id, open: [], raw: [], conversation: null }))) {
    const selector = document.querySelector('select[aria-label="Agent"]'); if (selector) selector.value = ui.agent;
  }
}

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "text") node.textContent = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) if (child !== null && child !== undefined && child !== false) node.append(child instanceof Node ? child : String(child));
  return node;
}
// Stroke icons drawn as SVG, which document.createElement cannot make. Pictograms in
// squares are solid silhouettes (solid: true), the wayfinding mark material.
function icon(paths, size, solid) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const attrs = { width: size || 14, height: size || 14, viewBox: "0 0 24 24", "aria-hidden": "true", ...(solid
    ? { fill: "currentColor", "fill-rule": "evenodd", stroke: "none" }
    : { fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round" }) };
  for (const [k, v] of Object.entries(attrs)) svg.setAttribute(k, v);
  for (const d of paths) { const p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", d); svg.append(p); }
  return svg;
}
const COPY_ICON = ["M9 9h11v11H9z", "M5 15H4V4h11v1"];
const DONE_ICON = ["M5 12l5 5 9-10"];
// Solid pictograms for the black squares: one silhouette per meaning.
const ICON = {
  check: ["M9.55 15.85 4.2 10.5l1.4-1.4 3.95 3.95L18.4 4.2l1.4 1.4z"],
  exclaim: ["M11 4h2v10h-2zM11 17h2v2h-2z"],
  bell: ["M12 22a2.5 2.5 0 002.45-2h-4.9A2.5 2.5 0 0012 22zM18 15v-4a6 6 0 10-12 0v4l-2 2h16z"],
  clock: ["M12 2a10 10 0 100 20 10 10 0 000-20zM11 6h2v5.3l4.2 2.5-1 1.7-5.2-3.1z"],
  person: ["M12 11.5a4.5 4.5 0 100-9 4.5 4.5 0 000 9zm0 2c-4.2 0-8 2.1-8 5V22h16v-3.5c0-2.9-3.8-5-8-5z"],
  agent: ["M12 1a1 1 0 00-1 1v2.1A7.5 7.5 0 004.5 11.5V17a4 4 0 004 4h7a4 4 0 004-4v-5.5A7.5 7.5 0 0013 4.1V2a1 1 0 00-1-1zM8.5 12h2.2v2.4H8.5zM13.3 12h2.2v2.4h-2.2z"],
  cli: ["M4 3h16a1 1 0 011 1v5a1 1 0 01-1 1H4a1 1 0 01-1-1V4a1 1 0 011-1zm1.5 2v2h2V5h-2zM4 13h16a1 1 0 011 1v5a1 1 0 01-1 1H4a1 1 0 01-1-1v-5a1 1 0 011-1zm1.5 2v2h2v-2h-2z"],
  arrow: ["M13 4l8 8-8 8-1.4-1.4L17.2 13H3v-2h14.2l-5.6-5.6z"],
  info: ["M12 2a10 10 0 100 20 10 10 0 000-20zm-1 5h2v2h-2zm0 4h2v6h-2z"],
  flag: ["M5 2h2v20H5V2zm4 1h11l-2.5 4L20 11H9V3z"],
  both: ["M10 4H3v7h2V7.4L9.6 12 5 16.6V14H1v7h7v-2H4.4L9 14.4 13.6 19 11 21h7v-7h-2v2.6L11.4 12 16 7.4V10h2V3h-7v1z"],
  wrench: ["M22 6.5a5.5 5.5 0 01-7.6 5.07L8 18l-2.5 2.5a2.12 2.12 0 01-3-3L5 15l6.43-6.4A5.5 5.5 0 0117.5 1l-3 3 2.5 2.5 3-3c.33.63.5 1.32.5 2z"],
  x: ["M5.7 4.3L4.3 5.7 10.6 12l-6.3 6.3 1.4 1.4L12 13.4l6.3 6.3 1.4-1.4L13.4 12l6.3-6.3-1.4-1.4L12 10.6z"],
  pencil: ["M3 17.25V21h3.75L17.81 9.94l-3.75-3.75zM20.71 7.04a1 1 0 000-1.41l-2.34-2.34a1 1 0 00-1.41 0l-1.83 1.83 3.75 3.75z"],
  job: ["M9 3h6a2 2 0 012 2v1h4a1 1 0 011 1v4H2V7a1 1 0 011-1h4V5a2 2 0 012-2zm0 2v1h6V5H9zM2 13h8v2h4v-2h8v6a1 1 0 01-1 1H3a1 1 0 01-1-1v-6z"],
};
// Stroke glyphs for plain controls outside pictogram squares.
const GLYPH = {
  sun: ["M12 17a5 5 0 100-10 5 5 0 000 10z", "M12 1v2", "M12 21v2", "M4.2 4.2l1.4 1.4", "M18.4 18.4l1.4 1.4", "M1 12h2", "M21 12h2", "M4.2 19.8l1.4-1.4", "M18.4 5.6l1.4-1.4"],
  moon: ["M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"],
  chevron: ["M6 9l6 6 6-6"],
  search: ["M11 18a7 7 0 100-14 7 7 0 000 14z", "M21 21l-5-5"],
  plus: ["M12 5v14", "M5 12h14"],
};
// Built once per name and size, then cloned: render() rebuilds the page on every push.
const picts = {};
const pict = (name, size) => (picts[name + size] ||= icon(ICON[name], size, true)).cloneNode(true);
const band = (title, msg) => el("div", { class: "band" }, el("span", { text: title }), msg === undefined ? null : el("span", { class: "msg", text: msg }));
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  // Fallback for browsers that refuse the async clipboard here.
  const area = el("textarea", { style: "position:fixed;opacity:0", readonly: true, text });
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch {}
  area.remove();
  return ok;
}
// Every JSON block the page shows: pretty-printed, as text, with a copy button.
function jsonBlock(key, value) {
  let text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (typeof value === "string") { try { text = JSON.stringify(JSON.parse(value), null, 2); } catch {} }
  const state = ui.copied && ui.copied.key === key ? ui.copied.state : null;
  const label = state === "done" ? "Copied" : state === "failed" ? "Copy failed" : "Copy";
  return el("div", { class: "json" },
    el("pre", { text }),
    el("button", { class: "copy" + (state ? " " + state : ""), "data-focus": "copy:" + key, type: "button", "aria-label": state ? label : "Copy JSON", onclick: async () => {
      const ok = await copyText(text);
      ui.copied = { key, state: ok ? "done" : "failed" };
      render();
      clearTimeout(ui.copiedTimer);
      ui.copiedTimer = setTimeout(() => { ui.copied = null; render(); }, 1600);
    } }, icon(state === "done" ? DONE_ICON : COPY_ICON), el("span", { text: label })),
    el("span", { class: "sr-only", role: "status", "aria-live": "polite", text: state === "done" ? "JSON copied" : state === "failed" ? "Could not copy JSON" : "" }));
}
async function api(method, path, body, signal) {
  const res = await fetch(path, { method, signal, headers: { authorization: "Bearer " + token, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  if (res.status === 401) { capabilities.clear(); token = null; store.drop("token"); render(); throw new Error("The console token was refused. Paste the link bun run agents printed."); }
  if (!res.ok) {
    const refused = await protocol.read(res);
    const error = new Error(refused.message ?? res.statusText); error.status = res.status; error.refusal = refused.refusal;
    // This route returns only redacted CapabilityError details or a fixed generic error.
    error.safeCapability = refused.message !== undefined && path.startsWith("/api/agents/") && path.split("/")[4] === "capabilities" && path.split("/").length <= 6 && (res.headers.get("content-type") || "").startsWith("application/json");
    throw error;
  }
  return res.status === 204 ? null : res.json();
}
function showError() {
  const box = document.querySelector(".action-error");
  if (box) { box.textContent = ui.error; return; }
  const anchor = document.querySelector(".page");
  if (!ui.error || !anchor || !anchor.parentElement || anchor.parentElement.querySelector(".action-error")) return;
  anchor.parentElement.insertBefore(el("div", { class: "page" }, el("div", { class: "error action-error", role: "alert", text: ui.error })), anchor);
}
const onScreen = (at) => ui.tab === "timeline" && at.agent === ui.agent && at.action === "conversations/" + shownId();
function revealRefusal(at) {
  const alert = document.querySelector(".action-error"), box = alert?.getBoundingClientRect();
  const head = document.querySelector("[data-focus=archive]")?.closest(".convhead");
  if (!box || !head || !onScreen(at) || at.action !== "conversations/" + view?.selected?.id || document.elementFromPoint(box.left + box.width / 2, box.top + 1) === alert) return;
  ui.refused = at;
  const note = head.querySelector(".refused") || head.appendChild(el("p", { class: "error refused" }));
  note.textContent = at.text;
  note.scrollIntoView({ block: "center" });
}
async function act(method, action, body) {
  const agent = ui.agent;
  try { ui.error = ""; ui.refused = null; await api(method, "/api/agents/" + encodeURIComponent(agent) + "/" + action, body); await refresh(); return true; }
  // A 409 says the operator acted on stale state (the orders changed): show the reason over fresh data.
  catch (error) {
    const refused = error.refusal === "not_archivable" ? { agent, action, text: error.message } : null;
    if (refused && !onScreen(refused)) { await refresh(); return false; }
    ui.error = error.refusal === "limits_changed" ? "Limits changed in another tab or the terminal UI. The form keeps your edits; review them and save again."
      : error.refusal === "conversations_changed" ? "The conversation list changed first, in this page's stream, another tab or the terminal UI. Nothing was changed. Check the current list and try again."
      : error.message;
    ui.refused = null;
    render(); showError();
    if (refused) revealRefusal(refused);
    if (error.status === 409) await refresh();
    return false;
  }
}
// Orders and the owner's note writes apply from the agent's next turn, apart from Save &
// reopen, so a change reports beside its list rather than in the page error. done()
// applies a success to the shown list at once, sets its notice and may name the control
// to focus next.
const LISTS = {
  orders: { one: "order", One: "Order", changed: "Orders changed. The list now shows the current orders." },
  notes: { one: "note", One: "Note", changed: "Notes changed. The list now shows the current notes." },
};
const revisionOf = (kind) => kind === "orders" ? view.operator.orderRevision : view.notesRevision;
const items = (kind) => kind === "orders" ? view.operator.orders : view.notes;
const conflictBox = (kind) => document.querySelector('[data-focus="' + LISTS[kind].one + '-conflict"]');
// One write at a time per agent and list: a second one would be sent against a revision the first is about to move.
const pending = new Map();
async function changeList(kind, method, action, body, done, draftId) {
  const held = ui.agent + " " + kind;
  // A repeat submit of the draft already in flight changes nothing, so it must not redraw its input.
  if (draftId && pending.get(held) === draftId) return;
  if (pending.has(held)) { ui.listNotice = { kind, text: "Wait for the last change to finish." }; render(true); return; }
  // A conflicted editor has nothing to send: point the owner at the conflict box.
  if (draftId) { const request = writes.submit(draftId); if (!request) { if (writes.get("edit")?.id === draftId && writes.get("edit").state === "conflicted") { render(true); conflictBox(kind)?.focus({ preventScroll: true }); } return; } ({ method, path: action, body } = request); }
  let focus = null;
  const sentTo = ui.agent, sentAt = view ? revisionOf(kind) : undefined;
  let outcome = { ok: true };
  pending.set(held, draftId);
  try { await api(method, "/api/agents/" + encodeURIComponent(sentTo) + "/" + action, body); }
  catch (error) { outcome = { ok: false, status: error.status, refusal: error.refusal, message: error.message }; }
  finally { pending.delete(held); }
  const ack = draftId ? writes.ack(draftId, outcome) : null;
  if (outcome.ok) {
    if (ui.agent === sentTo && view) {
      const applied = revisionOf(kind) === sentAt;
      if (applied) { lag[kind] += 1; if (kind === "orders") view.operator.orderRevision += 1; else view.notesRevision += 1; }
      writes.bumped(kind, sentAt, method === "DELETE" ? Number(action.split("/").pop()) : undefined);
      focus = done(applied, ack, { body });
      writes.viewed(kind, items(kind).length);
    }
  }
  // A 409 says the list was stale (another tab, the TUI or the agent changed it): show the current one.
  else { if (ui.agent === sentTo && view) { if (writes.conflict(outcome)) writes.rejected(kind, body?.revision ?? sentAt); writes.viewed(kind, items(kind).length); } ui.listNotice = { kind, text: writes.conflict(outcome) ? LISTS[kind].changed : outcome.message }; }
  render(true);
  void refresh();
  // With no row left to take it, focus goes to the add input, or to the last note.
  (ack?.conflicted && conflictBox(kind) || focus && document.querySelector(focus) || document.querySelector(kind === "orders" ? "#order-input" : '[data-focus="note-x:' + ((view?.notes.length ?? 0) - 1) + '"]'))?.focus({ preventScroll: true });
}
${LIVE}
${MARKDOWN}
${FOLD_POLLS}
const protocol = (${PROTOCOL})();
const projection = (${PROJECTION})();
const writes = (${DRAFTS})({ id: () => crypto.randomUUID() });
const session = (${SESSION})({ request: (method, path, body) => api(method, path, body), id: () => crypto.randomUUID(), changed: (scope) => { if (scope === "queue") render(); else updateMessageStatus(); } });
const { mentionsMoney, ORDER_SAMPLES, money, usdc, replyKey } = projection;
const capabilities = (${capabilitiesPage.toString()})({ el, api, readFolder: ${readCapabilityFolder.toString()}, rules: (${capabilityRules.toString()})(), navigate: (route) => {
  ui.capability = route;
  writeDestination();
} });
function destination() {
  return { agent: ui.agent, tab: ui.tab, open: [...ui.open], raw: [...ui.raw], capability: ui.capability, conversation: ui.conversation, invalid: ui.invalidDestination };
}
// Another page of the console: a fresh capability screen and a valid destination.
const destinationAt = (change) => ({ ...destination(), capability: destinations.empty().capability, invalid: false, ...change });
function writeDestination(replace = false) {
  const url = destinations.href(destination());
  if (url === navigationUrl) return;
  if (!replace) navigationIndex++;
  history[replace ? "replaceState" : "pushState"]({ consoleNavigation: navigationIndex }, "", url);
  navigationUrl = url;
}
// The agent.json form never saves limits; the Limits card owns them.
const withoutLimits = (spec) => JSON.stringify({ ...spec, limits: undefined });
const LIMITS = [["perJobUsd", "Per job", "Per job limit", "on one job."], ["dailyUsd", "Daily (UTC)", "Daily limit", "in a day."]];
const limitChanges = () => ui.limitsDraft && view ? LIMITS.filter(([key]) => ui.limitsDraft[key] !== (view.spec.limits || {})[key]) : [];
function settingsDirty() { return (!!ui.specDraft && (!view || withoutLimits(ui.specDraft) !== withoutLimits(view.spec))) || writes.dirty() || limitChanges().length > 0; }
function navigate(next, traversed = false) {
  const leaving = next.agent !== ui.agent || next.tab !== ui.tab || JSON.stringify(next.capability) !== JSON.stringify(ui.capability) || next.invalid !== ui.invalidDestination;
  if (leaving) {
    if (settingsDirty() && !confirm("Discard unsaved Settings edits?")) return false;
    if (!capabilities.leave()) return false;
    ui.specDraft = null; writes.clear(); ui.limitsDraft = null;
  }
  if (next.agent !== ui.agent) {
    ui.listNotice = null;
    swapDraft(next.agent, next.conversation);
    ui.agent = next.agent;
    ui.conversation = next.conversation;
    resetList();
    if (ui.agent) store.set("agent", ui.agent); else store.drop("agent");
    view = null;
    ui.windowN = 12;
    ui.folds.clear(); ui.checks.clear();
  } else if (next.conversation !== ui.conversation) {
    // Each conversation keeps its own unsent draft; naming the conversation already shown keeps it.
    if (next.conversation !== ui.draftFor) swapDraft(ui.agent, next.conversation);
    ui.conversation = next.conversation;
  }
  ui.tab = next.tab; ui.capability = next.capability; ui.invalidDestination = next.invalid;
  ui.open = new Set(next.open); ui.raw = new Set(next.raw); ui.error = ""; ui.refused = null;
  toEnd = false; revealLinkedPanels = true;
  if (!traversed) writeDestination();
  syncSelection(); render(true); void refresh();
  return true;
}
addEventListener("popstate", (event) => {
  if (revertingNavigation) { revertingNavigation = false; return; }
  const index = event.state && Number.isInteger(event.state.consoleNavigation) ? event.state.consoleNavigation : 0;
  const url = location.pathname + location.search;
  const next = destinations.read(location.pathname, location.search);
  if (navigate(next, true)) { navigationIndex = index; navigationUrl = url; }
  else if (index !== navigationIndex) { revertingNavigation = true; history.go(navigationIndex - index); }
  else history.replaceState({ consoleNavigation: navigationIndex }, "", navigationUrl);
});
addEventListener("beforeunload", (event) => { if (settingsDirty()) { event.preventDefault(); event.returnValue = true; } });
function selectTab(tab) {
  if (tab === ui.tab && !ui.invalidDestination) return;
  if (!navigate(destinationAt({ tab }))) return;
  document.querySelector(tab === "capabilities" ? "#capabilities-root h1" : 'nav a[aria-current="page"]')?.focus({ preventScroll: true });
}
function followTab(event, tab) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) return;
  event.preventDefault(); selectTab(tab);
}
// Every link that leaves the console opens a new tab that cannot reach back into this one.
const AWAY = { target: "_blank", rel: "noopener noreferrer" };
// A reply's markdown, built node by node: no markup string from the model reaches the DOM.
function mdRuns(runs) {
  return runs.map((run) => {
    let node = run.code ? el("code", { text: run.text }) : run.text;
    if (run.em) node = el("em", {}, node);
    if (run.strong) node = el("strong", {}, node);
    // Link text can lie, so the full address rides on the title.
    return run.href ? el("a", { href: run.href, title: run.href, ...AWAY }, node) : node;
  });
}
const mdList = (list) => el(list.start === undefined ? "ul" : "ol", { start: list.start !== 1 ? list.start : null }, list.items.map((item) => el("li", {}, mdRuns(item.runs), item.list ? mdList(item.list) : null)));
const mdTable = (t) => el("table", {},
  el("thead", {}, el("tr", {}, t.head.map((runs) => el("th", {}, mdRuns(runs))))),
  el("tbody", {}, t.rows.map((row) => el("tr", {}, row.map((runs) => el("td", {}, mdRuns(runs)))))));
const mdBlock = (block) => block.kind === "code" ? el("pre", { text: block.text })
  : block.kind === "list" ? mdList(block)
  : block.kind === "table" ? mdTable(block)
  : el("p", {}, mdRuns(block.runs));
// One line of operator text: its bold, italic, code and links, or the plain text when it parses as anything else.
function inlineMarkdown(text) {
  const blocks = markdown(text);
  return blocks.length === 1 && blocks[0].kind === "p" ? mdRuns(blocks[0].runs) : text;
}
// The same words with the markers gone, for the rail's peek.
const plain = (node) => node.text !== undefined ? node.text
  : node.head ? [node.head, ...node.rows].flat().map((cell) => cell.map(plain).join("")).join(" ")
  : node.runs ? node.runs.map(plain).join("") + (node.list ? " " + plain(node.list) : "") : node.items.map(plain).join(" ");
// The stream being followed: which agent with which token, whether it is delivering,
// and how to stop it.
let following = { key: null, up: false, stop: () => {} };
let detailRequest = null, rosterRequest = null;
// A list response older than the shown one (a poll that began before our write acked) is dropped.
const lag = { orders: 0, notes: 0 }; // local bumps after our own writes; only a host list counts as newer
function takeView(next) {
  if (view && (next.operator.orderRevision < view.operator.orderRevision || next.notesRevision < view.notesRevision)) return false;
  const opening = !view || !!view.switching, byDefault = ui.conversation === null;
  view = next; lag.orders = lag.notes = 0;
  writes.viewed("orders", items("orders").length); writes.viewed("notes", items("notes").length);
  // A link without c opens the agent's default conversation: the newest that needs you, else the newest active one.
  // When the view without c already shows it, nothing changes. Otherwise only the address bar changes (replaced, so
  // Back does not loop) and the stream follows the default; nothing is written.
  // Only the view a link opens: a later push never moves the operator to another conversation.
  if (opening && ui.conversation === null && next.conversations && next.selected && next.conversations.default !== next.selected.id) {
    ui.conversation = next.conversations.default;
    writeDestination(true);
    // After the caller has read this view: switching streams drops it.
    queueMicrotask(() => { syncSelection(); render(); });
  }
  if (opening) {
    // A restart drops the view. Words typed before it stay with their conversation, whatever opens now.
    if (ui.draftFor !== undefined && ui.draftFor !== shownId()) swapDraft(ui.agent, shownId());
    ui.draftFor = shownId();
    named.add(draftKey());
    restoreDraft();
    if (byDefault) void reclaimDrafts(ui.agent, draftKey());
  }
  syncList();
  render();
  return true;
}
function syncSelection() {
  const key = selectionKey();
  ui.reopening = !!ui.agent && !selected();
  if (key === following.key) return;
  ui.missing = false;
  following.stop();
  if (detailRequest) detailRequest.abort();
  // Another conversation of the same agent: keep the list and the agent panel, and hold the middle column (and every
  // send) until its own view arrives.
  const sameAgent = !!(view && view.conversations && listKey() && (following.key === listKey() || String(following.key).startsWith(listKey() + " c")));
  detailRequest = null; view = sameAgent ? { ...view, switching: true, selected: undefined, timeline: [], queuedMessages: [] } : null;
  // Explicit URL references survive startup and generation changes; opaque IDs prevent row drift.
  ui.folds.clear(); ui.checks.clear(); revealLinkedPanels = true;
  ui.windowN = 12; timelineLength = 0; toEnd = !ui.open.size && !ui.raw.size;
  following = { key, up: false, stop: () => {} };
  if (key) following.stop = follow("/api/agents/" + encodeURIComponent(ui.agent) + "/stream" + chosen(), token,
    (next) => { if (selectionKey() !== key || following.key !== key) return; following.up = true; takeView(next); },
    () => { if (selectionKey() !== key || following.key !== key) return; following.up = false; refreshDetail(); });
}
async function refreshDetail(again = true) {
  const key = selectionKey();
  if (!key || following.up || detailRequest || ui.missing) return;
  const controller = new AbortController();
  let dropped = false;
  detailRequest = controller;
  try {
    const next = await api("GET", "/api/agents/" + encodeURIComponent(ui.agent) + chosen(), undefined, controller.signal);
    if (!controller.signal.aborted && selectionKey() === key && following.key === key && !following.up) dropped = !takeView(next) || !writes.carryable("orders", revisionOf("orders")) || !writes.carryable("notes", revisionOf("notes"));
  } catch (error) {
    // A conversation this agent cannot show: say so, stop asking, and offer the default. Never show another one.
    if (!controller.signal.aborted && selectionKey() === key && ui.conversation !== null && error.refusal === "no_conversation") {
      // A conversation that no view ever showed cannot own words. They stay in the composer and follow the operator.
      if (!named.has(draftKey())) ui.draftFor = undefined;
      ui.missing = true; following.stop(); render(true);
    }
    else if (!controller.signal.aborted && selectionKey() === key) { ui.error = error.message; render(); }
  } finally { if (detailRequest === controller) detailRequest = null; if (dropped && again) void refreshDetail(false); }
}
const chosen = () => ui.conversation === null ? "" : "?c=" + ui.conversation;
// A draft belongs to the conversation it was typed in: ui.draftFor, which outlives a dropped view. The agent alone is the key
// only until a view names the conversation. A list holds that conversation's drafts that are not in the composer, newest last.
const draftKey = (agent = ui.agent, conversation = ui.draftFor) => agent + (conversation == null ? "" : " c" + conversation);
function swapDraft(agent, conversation) {
  if (ui.draft) drafts.set(draftKey(), [...(drafts.get(draftKey()) || []), { draft: ui.draft, messageError: ui.messageError }]);
  const saved = drafts.get(draftKey(agent, conversation))?.pop();
  ui.draft = saved?.draft || ""; ui.messageError = saved?.messageError || "";
  ui.draftFor = conversation ?? undefined;
}
// The New conversation form is an unsent draft of its agent. Closed, it keeps its words.
const newChatKey = (agent = ui.agent) => agent + " new";
const newChat = () => drafts.get(newChatKey())?.find((chat) => chat.open);
const answering = new Set(), named = new Set();
const inFlight = (text) => session.busy(ui.agent, text, ui.draftFor) || answering.has(draftKey() + "\\n" + text.trim());
// Brings saved drafts back ahead of the composer's words. Two texts never join while either is being sent.
function restoreDraft() {
  const list = drafts.get(draftKey());
  for (let saved; (saved = list?.at(-1)) && !(ui.draft && (inFlight(saved.draft) || inFlight(ui.draft)));) {
    list.pop();
    const failed = saved.messageError || ui.messageError;
    ui.messageError = ui.draft && failed ? "An earlier message was not confirmed. These words go out as one new message. To retry under its ID, send the earlier words alone." : failed;
    ui.draft = [saved.draft, ui.draft].filter(Boolean).join("\\n\\n");
    const textarea = document.querySelector("form.composer textarea");
    if (textarea) textarea.value = ui.draft;
  }
}
// Words typed on a link before any view showed its conversation. Only the host knows whether it exists: when it does they
// stay there, when it does not they go to the default conversation. Any other answer moves nothing; the next visit asks again.
async function reclaimDrafts(agent, home) {
  for (const key of [...drafts.keys()]) {
    if (!key.startsWith(agent + " c") || named.has(key) || !drafts.get(key)?.length) continue;
    try { await api("GET", "/api/agents/" + encodeURIComponent(agent) + "?c=" + key.slice(agent.length + 2)); named.add(key); }
    catch (error) {
      if (error.refusal !== "no_conversation") continue;
      drafts.set(home, [...(drafts.get(key) || []), ...(drafts.get(home) || [])]);
      drafts.delete(key);
      if (draftKey() === home) { restoreDraft(); render(); }
    }
  }
}
// The host has these words: drop them from the conversation they were sent in, on screen or not. Edited words stay.
function clearSent(agent, key, draft) {
  drafts.set(key, (drafts.get(key) || []).filter((saved) => saved.draft !== draft));
  if (!composerHolds(agent, key, draft)) return;
  ui.draft = "";
  const textarea = document.querySelector("form.composer textarea");
  if (textarea) textarea.value = "";
}
// A send that was refused or not confirmed keeps its words, even when newer words replaced them in the composer.
function keepFailed(agent, key, draft, messageError) {
  const list = drafts.get(key) || [];
  for (const saved of list) if (saved.draft === draft) saved.messageError = messageError;
  if (composerHolds(agent, key, draft)) ui.messageError = messageError;
  else if (!list.some((saved) => saved.draft === draft)) drafts.set(key, [...list, { draft, messageError }]);
}
const composerHolds = (agent, key, draft) => ui.agent === agent && draftKey() === key && ui.draft === draft;

// The conversation list's pages live here, apart from view: a stream push or a conversation switch keeps them.
// Each section's answer is dropped when a newer request for it was sent or the agent changed.
const convList = { key: null, revision: null, q: "", state: "", seq: { needs: 0, active: 0, done: 0 }, needs: null, active: null, done: null, error: "", open: { today: false, earlier: false } };
// Drops list replies still on their way: they answer a search, chip or agent that is gone. Not every section is asked again.
function dropPending() { for (const section in convList.seq) convList.seq[section]++; }
function resetList() { dropPending(); Object.assign(convList, { key: null, revision: null, q: "", state: "", needs: null, active: null, done: null, error: "", open: { today: false, earlier: false } }); }
const filtered = () => !!(convList.q || convList.state);
function syncList() {
  const key = listKey(), c = view && view.conversations;
  if (!key || !c) return;
  if (convList.key !== key) { resetList(); convList.key = key; }
  if (convList.revision === c.revision) return;
  convList.revision = c.revision;
  reloadList();
}
function reloadList() {
  if (filtered()) void loadList("needs");
  void loadList("active");
  if (convList.open.today || convList.open.earlier) void loadList("done");
}
async function loadList(section, more = false) {
  const key = listKey();
  if (!key) return;
  const n = ++convList.seq[section], shown = more ? convList[section] : null;
  const query = new URLSearchParams({ section });
  if (convList.q) query.set("q", convList.q);
  if (convList.state) query.set("state", convList.state);
  if (shown && shown.next) query.set("cursor", shown.next);
  try {
    const body = await api("GET", "/api/agents/" + encodeURIComponent(ui.agent) + "/conversations?" + query.toString());
    if (n !== convList.seq[section] || listKey() !== key) return;
    convList[section] = { rows: [...(shown ? shown.rows : []), ...body.rows], next: body.next, counts: body.counts };
    convList.error = "";
  } catch (error) {
    if (n !== convList.seq[section] || listKey() !== key) return;
    convList.error = "Could not load the list. " + error.message;
  }
  patchList();
}
let searchTimer = 0;
function searchFor(text) {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { if (convList.q === text.trim()) return; convList.q = text.trim(); filterChanged(); }, 250);
}
function filterChanged() {
  dropPending();
  convList.needs = convList.active = convList.done = null;
  reloadList();
  patchList();
}
// Rebuilds the list in place, keeping focus on the control that had it; the search box sits outside and is never rebuilt.
function patchList() {
  const box = document.querySelector(".convs-list");
  if (!box || !view || !view.conversations) return;
  const focused = box.contains(document.activeElement) ? document.activeElement.getAttribute("data-focus") : null;
  box.replaceChildren(...listBody().flat(Infinity).filter(Boolean));
  if (focused) [...box.querySelectorAll("[data-focus]")].find((node) => node.getAttribute("data-focus") === focused)?.focus({ preventScroll: true });
}
// Roster polling never awaits a view or MCP. Even a hung detail request cannot
// hide another agent's startup outcome or keep a cancelled generation on screen.
async function refresh() {
  if (!token || rosterRequest) { render(); return; }
  const auth = token;
  const controller = new AbortController();
  rosterRequest = controller;
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const body = await api("GET", "/api/agents", undefined, controller.signal);
    if (token !== auth) return;
    let next;
    try { next = session.parseRoster(body); } catch (invalid) { list = null; syncSelection(); ui.specDraft = ui.limitsDraft = null; ui.draft = ui.messageError = ""; writes.clear(); drafts.delete(ui.agent); ui.rosterWarning = invalid.message + " Unsaved changes were discarded because the agent list was invalid."; render(); return; }
    ui.rosterWarning = "";
    const changed = JSON.stringify(list) !== JSON.stringify(next);
    list = next;
    if (!ui.agent && !ui.invalidDestination) ui.agent = list.agents[0] ? list.agents[0].id : null;
    if (!ui.invalidDestination) writeDestination(true);
    syncSelection();
    if (changed) render();
    void refreshDetail();
  } catch (error) { if (token === auth) { ui.error = controller.signal.aborted ? "Cannot refresh agent status. Retrying…" : error.message; render(); } }
  finally { clearTimeout(timeout); if (rosterRequest === controller) rosterRequest = null; }
}
async function startupAction(action) {
  const entry = selected();
  if (!entry || (action === "retry" ? stateOf(entry) !== "stopped" : stateOf(entry) !== "starting")) return;
  const key = entry.id + "/" + generationOf(entry);
  if (startupRequests.get(key)?.pending) return;
  const state = { pending: true, text: action === "retry" ? "Requesting retry…" : "Requesting cancellation…" };
  startupRequests.set(key, state);
  updateStartupStatus();
  try {
    await api("POST", "/api/agents/" + encodeURIComponent(entry.id) + "/startup/" + action, { generation: generationOf(entry) });
    state.text = action === "retry" ? "Retry accepted. Waiting for startup status." : "Cancellation accepted. Waiting for startup status.";
  } catch (error) { state.text = "Request not confirmed. " + error.message; }
  finally { state.pending = false; updateStartupStatus(); void refresh(); }
}
function updateStartupStatus() {
  const state = startupRequests.get(ui.agent + "/" + generationOf(selected()));
  const feedback = document.querySelector(".startup-feedback"), button = document.querySelector(".startup-action");
  if (feedback) feedback.textContent = state ? state.text : "";
  if (button) button.setAttribute("aria-disabled", String(!!state?.pending));
}
function startupPanel() {
  const entry = selected(), state = stateOf(entry);
  const title = state === "starting" ? "Starting agent" : state === "stopped" ? "Agent stopped" : state === "ready" ? "Loading agent" : ui.agent ? "Agent unavailable" : "No agents found";
  const reason = state === "stopped" ? entry.reason : state === "starting" ? (entry.phase === "waiting-for-close" ? "Waiting for the previous attempt to close before starting." : "Opening the agent and checking its configured capabilities.") : state === "ready" ? "Waiting for this agent's view." : list && ui.agent ? "Destination unavailable. This agent is not in the host's roster. Choose another agent in the selector. The requested URL has been kept." : "Waiting for the host's agent roster. Other agents remain available in the selector.";
  return el("div", { class: "page startup" }, el("main", {},
    band(title),
    el("section", { class: "card", "aria-label": "Agent startup" },
      el("strong", { class: "mono", text: ui.agent ? "agents/" + ui.agent + "/" : "agents/" }),
      el("div", { role: "status", text: reason }),
      el("div", { class: "small", text: "Messages cannot be sent until this agent is ready. Your draft stays in this browser tab; it has not been queued." }),
      el("div", { class: "startup-actions" },
        state === "stopped" || state === "starting" ? el("button", { type: "button", class: "startup-action", "aria-disabled": "false", onclick: () => startupAction(state === "stopped" ? "retry" : "cancel"), text: state === "stopped" ? "Retry startup" : "Cancel startup" }) : null),
      el("div", { class: "small startup-feedback", role: "status", "aria-live": "polite" })),
    ui.tab === "timeline" && ui.agent && list ? el("form", { class: "card composer", onsubmit: (e) => { e.preventDefault(); } },
      el("label", {}, "Draft for " + ui.agent, el("textarea", { rows: 3, "aria-label": "Message " + ui.agent, "aria-describedby": "startup-draft-note", text: ui.draft, oninput: (e) => { ui.draft = e.target.value; }, onkeydown: (e) => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" || e.key === "Enter" && !e.shiftKey && !e.isComposing) e.preventDefault(); } })),
      el("button", { type: "button", class: "primary send", "aria-disabled": "true", text: "Send" }),
      el("div", { class: "small", id: "startup-draft-note", style: "grid-column:1 / -1", text: "Not sent. Waiting for this agent to be ready." })) : null));
}

// Times in the console are relative; absolute values ride on title attributes.
const rel = (ms) => {
  const diff = ms - Date.now(), abs = Math.abs(diff);
  if (abs < 45000) return "just now";
  const unit = abs < 3600000 ? [Math.round(abs / 60000), "m"] : abs < 86400000 ? [Math.round(abs / 3600000), "h"] : abs < 604800000 ? [Math.round(abs / 86400000), "d"] : null;
  if (!unit) return new Date(ms).toLocaleDateString();
  return diff >= 0 ? "in " + unit[0] + unit[1] : unit[0] + unit[1] + " ago";
};
const today = () => new Date().toISOString().slice(0, 10);
function taskLink(id) { return list ? projection.taskLink(list.env, id) : null; }
function taskSummary(id) {
  const parts = projection.taskParts(view, id);
  if (parts.error !== undefined) return { title: parts.title, summary: "Could not read: " + parts.error };
  const summary = [parts.status, parts.budget && "budget " + parts.budget, parts.worker ? "worker assigned" : null,
    parts.due ? "due " + rel(parts.due) : null, parts.pickup ? "pickup by " + rel(parts.pickup) : null];
  return { title: parts.title, summary: summary.filter(Boolean).join(" · ") };
}
// Action names read as words, not enum codes. VIA holds only the labels the fallback
// cannot reach; the escape is doubled so the browser receives \w, not a plain w.
const VIA = { bid_create: "Bid", bid_accept: "Accept Bid", bid_reject: "Reject Bid", task_claim: "Claim", task_submit: "Submit" };
const viaLabel = (via) => VIA[via] || (via || "").replace(/_/g, " ").replace(/^\\w| \\w/g, (c) => c.toUpperCase());
function taskCard(ref) {
  const { title, summary } = taskSummary(ref.id);
  const href = taskLink(ref.id);
  const inner = [el("span", { class: "small", text: viaLabel(ref.via) + (href ? "" : " · " + ref.id) }), el("strong", { text: title }), summary ? el("span", { class: "small", text: summary }) : null, el("span", { class: "sq go" }, pict("arrow", 13))];
  return href ? el("a", { class: "task", href, ...AWAY }, inner) : el("div", { class: "task" }, inner);
}

function header() {
  const op = ready() && view ? view.operator : null;
  const waiting = op ? projection.waiting(view) : 0;
  const [envClass, envText] = list ? [list.env, projection.banner(list.env).text] : ["", "Environment pending · waiting for host"];
  const dark = document.documentElement.dataset.theme === "dark";
  // The brand robot carries the run state; the role square carries what the agent does.
  const ROLE = { poster: "flag", worker: "wrench", both: "both" };
  const me = list && list.agents.find((a) => a.id === ui.agent);
  const roleGlyph = ROLE[me && me.role] || ROLE.poster;
  const roleTitle = me && me.role ? me.role : "agent role";
  const stateText = !ready() || !view ? (stateOf(me) === "starting" ? "Starting" : stateOf(me) === "stopped" ? "Stopped" : "Waiting for agent") : op.paused ? "Paused · " + waiting + " waiting" : "Running";
  return [
    el("div", { class: "banner " + envClass, role: "status" }, el("span", { text: envText }), el("span", { class: "host", text: location.host })),
    el("header", {}, el("div", { class: "row" },
      el("span", { class: "brand" }, el("span", { class: "sq brand-sq" + (!op ? " unready" : op.paused ? " paused" : ""), title: stateText }, pict("agent", 16)), "Agent console", el("span", { class: "sr-only", role: "status", text: stateText.toLowerCase() })),
      el("nav", { "aria-label": "Console" },
        [["timeline", "Timeline"], ["settings", "Settings"], ["capabilities", "Capabilities"]].map(([tab, text]) =>
          el("a", { href: destinations.href(destinationAt({ tab })), "aria-current": ui.tab === tab ? "page" : null, onclick: (e) => followTab(e, tab), text }))),
      el("div", { class: "spacer" },
        el("span", { class: "rule" }),
        el("span", { class: "switcher" },
          el("span", { class: "sq you", title: roleTitle }, pict(roleGlyph, 15)),
          el("select", { "aria-label": "Agent", onchange: (e) => selectAgent(e.target.value) },
            ui.reopening ? [el("option", { value: ui.agent, selected: true, text: ui.agent + " · reopening…" })] : [],
            (list ? list.agents : []).map((a) => el("option", { value: a.id, selected: a.id === ui.agent, text: a.id + (a.role ? " · " + a.role : "") + (stateOf(a) === "ready" ? "" : " · " + stateOf(a)) })))),
        el("button", { class: "theme", "aria-label": dark ? "Switch to the light theme" : "Switch to the dark theme", title: dark ? "Switch to the light theme" : "Switch to the dark theme", onclick: () => {
          const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
          document.documentElement.dataset.theme = next;
          try { localStorage.setItem("tf-theme", next); } catch {}
          render();
        } }, icon(dark ? GLYPH.sun : GLYPH.moon, 18)),
        op ? el("button", { "aria-pressed": String(op.paused), onclick: () => act("POST", "paused", { value: !op.paused }), text: op.paused ? "Resume" : "Pause" }) : null,
        op ? el("button", { "aria-pressed": String(op.frozen), "aria-label": op.frozen ? "Unfreeze spending" : "Freeze spending", title: op.frozen ? "Unfreeze spending" : "Freeze spending", onclick: () => act("POST", "frozen", { value: !op.frozen }), text: op.frozen ? "Unfreeze" : "Freeze" }) : null))),
    op && op.frozen ? el("div", { class: "frozen", role: "alert" }, el("strong", { text: "Spending is frozen. " }), projection.frozen.banner) : null,
  ];
}

// One ghost help + one ghost close per alert, at the tag row's right end. Help drafts
// a fix-it message into the composer; close clears the alert only (never the ledger).
function draftInto(text) {
  ui.draft = text;
  ui.messageError = "";
  const textarea = document.querySelector("form.composer textarea");
  if (textarea) textarea.value = text;
  // The operator asked for the composer: its focus scrolls it into view. A rebuild
  // that only restores focus does not scroll (render reads scrollComposer).
  ui.focusComposer = true;
  ui.scrollComposer = true;
  render();
  if (textarea) { textarea.focus(); ui.focusComposer = ui.scrollComposer = false; }
}
function attnActions(id, draftFix) {
  return el("span", { class: "attn-actions" },
    el("button", { class: "sq fix", title: "Drafts a fix-it message into the composer", "aria-label": "Fix this", onclick: draftFix }, pict("wrench", 13)),
    el("button", { class: "sq dismiss", title: "Mark checked", "aria-label": "Mark checked", onclick: () => act("POST", "checked", { id }) }, pict("x", 13)));
}
function attention() {
  if (!view.attention.length) return null;
  return el("section", { class: "section", "aria-labelledby": "attention" },
    el("div", { class: "band", id: "attention" },
      el("span", { class: "band-title" }, el("span", { text: "Needs your attention" }), el("span", { class: "msg", text: "holds until you dismiss it" })),
      el("span", { class: "band-plate num", text: view.attention.length })),
    view.attention.map((item) => {
      if (item.kind === "uncertain") {
        const payout = projection.payoutApprovalAlert(item.id);
        return el("div", { class: "card attn" },
          el("div", { class: "attn-head" }, el("span", { class: "sq warn" }, pict("exclaim", 16)), el("span", { class: "tag warn", text: "UNCERTAIN" }), el("strong", { class: "mono", text: item.id }),
            attnActions(item.id, () => draftInto(payout ?? "The action " + item.id + " is uncertain and counted as spent. Read the current marketplace state, tell me whether it reached the server, and do not repeat the write" + (item.id.startsWith("escrow:") ? " unless its own reply says to" : "") + "."))),
          el("div", { text: payout ?? money(item.amount) + " is counted as spent and the agent will not retry it" + (item.id.startsWith("escrow:") ? " without proof that no deposit was sent" : "") + ". The command may or may not have reached the server." }), convLink(item.conversation));
      }
      if (item.kind === "abandoned") return el("div", { class: "card attn" },
        el("div", { class: "attn-head" }, el("span", { class: "sq bad" }, pict("exclaim", 16)), el("span", { class: "tag bad", text: "ABANDONED" }), el("strong", { text: (item.event && item.event.event) || item.id }), el("span", { class: "small", text: " · " + item.attempts + " attempts failed" })),
        el("div", { style: "display:flex;gap:10px;flex-wrap:wrap" },
          el("button", { class: "primary", onclick: () => act("POST", "retry", { eventId: item.id }), text: "Run again" }),
          el("button", { "aria-expanded": String(ui.raw.has("a:" + item.id)), onclick: () => { toggle(ui.raw, "a:" + item.id); }, text: "Raw event" })),
        ui.raw.has("a:" + item.id) ? jsonBlock("a:" + item.id, item.event) : null,
        el("div", { class: "small", text: "Run again queues one fresh attempt. Writes already made stay blocked from repeating." }), convLink(item.conversation));
      return el("div", { class: "card attn" },
        el("div", { class: "attn-head" }, el("span", { class: "sq bad" }, pict("exclaim", 16)), el("span", { class: "tag bad", text: "DEAD-LETTERED" }), el("strong", { text: item.reason }),
          attnActions(item.id, () => draftInto("A marketplace event was dead-lettered (" + item.reason + ") and will not be redelivered. Read the current marketplace state and continue from where it stopped."))),
        el("div", { class: "small", text: "The stream gave up on this event " + rel(Date.parse(item.at)) + " and acknowledged it, so the server will not send it again." }),
        jsonBlock("d:" + item.id, item.line));
    }));
}

// Conversations: kind squares, the list column, the selected conversation's head and what waits on the operator.
const KIND = { operator: ["you", "person", "Chat"], job: ["job", "job", "Job"], event: ["event", "clock", "Event"], background: ["event", "clock", "Background"] };
const kindOf = (row) => KIND[row.kind] || KIND.event;
const NEEDS = { question: ["Asked you", "warn"], refused: ["Rule stopped it", "bad"], uncertain: ["Uncertain", "warn"], abandoned: ["Abandoned", "bad"] };
const needsOf = (needs) => NEEDS[needs.kind] || [needs.kind, "warn"];
const shortTask = (id) => id.length > 8 ? id.slice(0, 8) + "…" : id;
const age = (at) => rel(Date.parse(at)).replace(" ago", "");
// A job state reads as words: "bid placed" shows as Bid placed.
const stateLabel = (key) => key.charAt(0).toUpperCase() + key.slice(1);
const convHref = (id) => destinations.href(destinationAt({ tab: "timeline", conversation: id, open: [], raw: [] }));
function openConversation(id) {
  const focused = document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute("data-focus");
  const chat = newChat(); if (chat) chat.open = false;
  if (navigate(destinationAt({ tab: "timeline", conversation: id, open: [], raw: [] })) && focused) [...document.querySelectorAll("[data-focus]")].find((node) => node.getAttribute("data-focus") === focused)?.focus({ preventScroll: true });
}
function followConversation(event, id) {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button) return;
  event.preventDefault(); openConversation(id);
}
const convLink = (id) => id === undefined ? null : el("a", { href: convHref(id), onclick: (e) => followConversation(e, id) }, "Open its conversation");
// One list row: a link to its conversation.
function convRow({ row, running, place, at, status }, band) {
  const [cls, glyph, kind] = kindOf(row), from = status && status.from;
  const label = from === "needs" ? needsOf(row.needs)[0] : from === "done" ? "Done" : from === "state" ? stateLabel(row.jobState) : kind;
  return el("a", { class: "row" + (row.needs ? " attn" : ""), href: convHref(row.id), "aria-current": row.id === shownId() ? "true" : null, "data-focus": "conv:" + band + ":" + row.id, onclick: (e) => followConversation(e, row.id) },
    el("span", { class: "sq " + cls }, pict(glyph, 16)),
    el("span", { class: "title", text: row.title }),
    running ? el("span", { class: "run" }, el("span", { class: "dot" }), "Running")
      : place ? el("span", { class: "wait num", text: "Waiting #" + place })
      : el("span", { class: "when num", title: new Date(Date.parse(at)).toLocaleString(), text: age(at) }),
    el("span", { class: "meta" }, el("span", { class: "jstate", text: label }), row.taskId ? el("span", { class: "mono", text: "task " + shortTask(row.taskId) }) : null,
      row.done && row.done.reason ? el("span", { text: row.done.reason }) : null),
    row.needs ? el("span", { class: "why", text: row.needs.text }) : null);
}
const rowsOf = (rows, band, empty) => el("div", { class: "rows" }, rows.length ? rows.map((entry) => convRow(entry, band)) : el("div", { class: "empty", text: empty }));
const listBand = (title, msg, n) => el("div", { class: "band" }, el("span", { class: "band-title" }, el("span", { text: title }), el("span", { class: "msg", text: msg })), n === undefined ? null : el("span", { class: "band-plate num", text: n.toLocaleString() }));
const moreButton = (section, label) => el("button", { type: "button", "data-focus": "more:" + label, onclick: () => loadList(section, true), text: "Show 50 more" });
function listBody() {
  const c = view.conversations, counts = c.counts, picked = filtered();
  const decided = projection.conversationList(c, { pages: convList, filtered: picked, now: Date.now() });
  const loading = () => el("div", { class: "small", text: "Loading…" });
  const fold = ({ key, count, rows, more }, title, msg) => el("details", { class: "fold", open: convList.open[key], ontoggle: (e) => {
    if (e.target.open === convList.open[key]) return;
    convList.open[key] = e.target.open;
    if (e.target.open && !convList.done) void loadList("done");
  } },
    el("summary", { "data-focus": "fold:" + key }, el("span", { text: title }), el("span", { class: "msg", text: msg }), count === undefined ? null : el("span", { class: "num", text: count.toLocaleString() })),
    !rows ? el("div", { class: "rows" }, el("div", { class: "empty", text: "Loading…" }))
      : [rowsOf(rows, "done-" + key, picked ? "No match here." : "None."),
        more ? el("div", { class: "rows" }, el("div", { class: "more" }, el("span", { text: "Newest first" }), moreButton("done", key))) : null]);
  const SECTIONS = {
    needs: ({ count, rows }) => [listBand("Needs you", "holds until you answer", count),
      rows ? rowsOf(rows, "needs", picked ? "No match needs you." : "Nothing waits on you.") : loading()],
    slots: ({ rows }) => [listBand("Model slots", c.slots.running.length + " of " + c.slots.limit + " running"), rowsOf(rows, "slots", "No conversation is running.")],
    line: ({ count, rows }) => [listBand("Waiting line", "starts as a slot frees", count), rowsOf(rows, "line", "Nobody waits.")],
    active: ({ count, rows, more }) => [listBand("Active", picked ? "matching rows" : counts.running + " running · " + counts.waiting + " waiting", count),
      rows ? el("div", { class: "rows" }, rows.length ? rows.map((entry) => convRow(entry, "active")) : el("div", { class: "empty", text: picked ? "No match." : "No active conversations." }),
        el("div", { class: "more" }, el("span", { class: "num", text: "Showing " + rows.length.toLocaleString() + (count === undefined ? "" : " of " + count.toLocaleString()) + " · newest activity first" }), more ? moreButton("active", "active") : null))
        : loading()],
    today: (section) => fold(section, "Done today", "paid, rejected or closed · last 24 hours"),
    earlier: (section) => fold(section, "Done earlier", "search to find"),
  };
  return [
    el("div", { class: "chips", role: "group", "aria-label": "Job state" }, decided.chips.map(({ key, n }) => el("button", { type: "button", class: "chip", "aria-pressed": String(convList.state === key), "data-focus": "chip:" + (key || "all"), onclick: () => { if (convList.state === key) return; convList.state = key; filterChanged(); } }, key ? stateLabel(key) : "All", el("span", { class: "num", text: n.toLocaleString() })))),
    convList.error ? el("div", { class: "error", role: "status", text: convList.error }) : null,
    decided.sections.map((section) => SECTIONS[section.key](section)),
  ];
}
function convsColumn() {
  return el("section", { class: "convs", "aria-label": "Conversations" },
    el("div", { class: "find" },
      el("label", { class: "search" }, el("span", { class: "sr-only", text: "Search conversations" }), icon(GLYPH.search, 16),
        el("input", { type: "search", placeholder: "Search jobs", "data-focus": "conv-search", value: convList.q, oninput: (e) => searchFor(e.target.value) })),
      el("button", { type: "button", class: "primary", "data-focus": "conv-new", "aria-pressed": String(!!newChat()), onclick: () => { const [chat] = drafts.get(newChatKey()) || [{ title: "", text: "" }]; chat.open = true; drafts.set(newChatKey(), [chat]); render(true); document.querySelector("#new-chat-text")?.focus(); } }, icon(GLYPH.plus, 16), "New conversation")),
    el("div", { class: "convs-list" }, listBody()));
}
// The one status pill, from the selected conversation's heading status.
function pillOf(s) {
  const status = projection.headingStatus(s);
  if (!status) return null;
  const text = status.from === "state" ? stateLabel(s.jobState) : status.from === "needs" ? needsOf(s.needs)[0] : "Done";
  const cls = status.from === "needs" ? "tag " + needsOf(s.needs)[1] : s.jobState === "paid" ? "tag ok" : "tag";
  return el("span", { class: cls, title: "Last seen " + rel(Date.parse(s.jobStateAt || s.activityAt)) + ", from events and tool results; not a live server read", text });
}
function convHeader() {
  const s = view.selected, revision = view.conversations.revision, [cls, glyph, kind] = kindOf(s);
  const href = s.kind === "job" && s.taskId ? taskLink(s.taskId) : null;
  return el("section", { class: "card", "aria-label": "Selected conversation" }, el("div", { class: "convhead" },
    el("span", { class: "sq " + cls }, pict(glyph, 16)),
    el("span", { class: "titleline" }, el("h1", { text: s.title }), pillOf(s)),
    el("span", { class: "acts" },
      href ? el("a", { href, ...AWAY }, "Open on TaskFast") : null,
      s.archivable ? el("button", { type: "button", "data-focus": "archive", onclick: () => changeConversation(s.id, { action: "archive", revision }), text: "Archive" }) : null),
    el("div", { class: "facts" },
      el("span", { text: kind + (s.side === "work" ? " · you work" : s.side === "hire" ? " · you hire" : "") }),
      s.taskId ? el("span", {}, "task ", el("span", { class: "mono", text: shortTask(s.taskId) })) : null,
      el("span", { title: new Date(Date.parse(s.createdAt)).toLocaleString(), text: "started " + rel(Date.parse(s.createdAt)) }),
      s.done ? el("span", { text: "done " + rel(Date.parse(s.done.at)) + (s.done.reason ? " · " + s.done.reason : "") + " · read-only" }) : null,
      s.jobStateAt ? el("span", { class: "small", text: "status last seen " + rel(Date.parse(s.jobStateAt)) }) : null),
    ui.error && ui.refused?.agent === ui.agent && ui.refused.action === "conversations/" + s.id ? el("p", { class: "error refused", text: ui.refused.text }) : null));
}
// One change per conversation at a time: a double click must not send the same revision twice.
const changing = new Set();
async function changeConversation(id, body) {
  const held = ui.agent + " " + id;
  if (changing.has(held)) return false;
  changing.add(held);
  try { return await act("POST", "conversations/" + id, body); } finally { changing.delete(held); }
}
// Answers keep their request ID until the host confirms one, so a retry of the same answer is admitted once.
const answers = new Map();
async function answer(id, text, revision) {
  const key = ui.agent + " " + id + " " + text;
  if (!answers.has(key)) answers.set(key, crypto.randomUUID());
  if (await changeConversation(id, { action: "answer", requestId: answers.get(key), text, revision })) { answers.delete(key); return true; }
  return false;
}
function askCard(s, revision) {
  return el("section", { class: "card ask", "aria-label": "Asked you" },
    el("div", { class: "attn-head" }, el("span", { class: "sq warn" }, pict("person", 16)), el("span", { class: "tag warn", text: "Asked you" }),
      el("span", { class: "small", text: rel(Date.parse(s.needs.at)) + " · the agent is waiting; this conversation does nothing until you answer" })),
    el("div", { class: "q", text: s.needs.text }),
    el("div", { class: "opts" }, (s.needs.options || []).map((option, i) => el("button", { type: "button", class: "primary", "data-focus": "option:" + i, onclick: () => answer(s.id, option, revision), text: option })),
      el("button", { type: "button", onclick: () => { const box = document.querySelector("form.composer textarea"); if (box) { box.scrollIntoView({ block: "center" }); box.focus(); } }, text: "Write my own answer…" })));
}
function stoppedCard(row, revision) {
  const [label, tone] = needsOf(row.needs);
  return el("section", { class: "card attn", "aria-label": label + ": " + row.title },
    el("div", { class: "attn-head" }, el("span", { class: "sq " + tone }, pict("exclaim", 16)), el("span", { class: "tag " + tone, text: label }), el("strong", { text: row.title }),
      el("span", { class: "attn-actions" },
        row.id === shownId() ? null : el("button", { type: "button", class: "primary", onclick: () => openConversation(row.id), text: "Open" }),
        el("button", { type: "button", "data-focus": "checked:" + row.id, onclick: () => changeConversation(row.id, { action: "checked", revision }), text: "Mark checked" }))),
    el("div", { text: row.needs.text }));
}
// What waits on you in the selected conversation: its question, or its stopped write, uncertain action or abandoned event. The list rows carry the others.
function needsCards() {
  const s = view.selected, c = view.conversations, revision = c.revision;
  return [s && s.needs && s.needs.kind === "question" && s.state !== "done" ? askCard(s, revision) : null,
    ...c.needs.filter((row) => row.needs.kind !== "question" && s && row.id === s.id).map((row) => stoppedCard(row, revision))];
}
function waitingNotice() {
  const s = view.selected, slots = view.conversations.slots;
  if (!s || s.state !== "waiting" || !s.place) return null;
  return el("div", { class: "notice-wait", role: "status" }, el("span", { class: "sq warn" }, pict("clock", 16)),
    el("span", {}, el("b", { text: "Waiting for a model slot · " + (s.place === 1 ? "first in line." : "number " + s.place + " in line.") }),
      " " + slots.running.length + " of " + slots.limit + " conversations are running (your limit in agent.json). It starts as soon as one finishes; operator chats go first."));
}
const kb = (bytes) => Math.round(bytes / 102.4) / 10 + " KB";
function seedCard() {
  const s = view.selected;
  if (!s || s.kind !== "operator" || !s.startedWith) return null;
  return el("details", { class: "card seed" },
    el("summary", {}, el("span", { class: "sq" }, pict("info", 16)), "It started fresh, with shared memory and open work", el("span", { class: "small num", text: " · " + kb(s.startedWith.bytes) + " of " + kb(s.startedWith.max) })),
    el("div", { class: "small", text: "Like every conversation, it reads your instructions, the agent's notes and your standing orders. It began with a summary of open work, and no chat history from other conversations." }));
}
function modelPanel() {
  const c = view.conversations;
  return el("section", { class: "section" },
    band("Model", c.slots.limit + " at once"),
    el("div", { class: "card" },
      el("div", { class: "small" }, "Runs at once · from ", el("code", { text: "agent.json" }), " ", el("span", { class: "mono", text: "conversations.running" })),
      el("div", { class: "slotbar" }, Array.from({ length: c.slots.limit }, (_, i) => c.slots.running[i]
        ? el("span", { class: "slot" }, el("b", { text: "Running" }), c.slots.running[i].title)
        : el("span", { class: "slot free" }, el("b", { text: "Free" })))),
      el("div", { class: "small num", text: c.counts.waiting + " waiting · operator chats go first" })));
}
// A new operator chat: one request ID per attempt, kept by a retry of the same words.
async function createChat() {
  const chat = newChat(), agent = ui.agent;
  if (!chat || chat.pending || !ready()) return;
  const text = chat.text.trim(), title = chat.title.trim();
  if (!text) { chat.error = "Write the first message."; render(true); return; }
  if (!chat.attempt || chat.attempt.text !== text) chat.attempt = { requestId: crypto.randomUUID(), text };
  chat.pending = true; chat.error = "";
  try {
    const made = await api("POST", "/api/agents/" + encodeURIComponent(agent) + "/conversations", { requestId: chat.attempt.requestId, text, ...(title ? { title } : {}) });
    chat.pending = false;
    chat.attempt = null;
    // Words changed since the send stay for the next start.
    if (drafts.get(newChatKey(agent))?.[0] === chat && chat.text.trim() === text) drafts.delete(newChatKey(agent));
    if (ui.agent === agent) openConversation(made.id);
  } catch (error) {
    chat.pending = false; chat.open = true;
    chat.error = "Not confirmed. Sending again keeps its request ID, so it starts once. " + error.message;
    render(true);
  }
}
function newChatCard() {
  const chat = newChat();
  return el("form", { class: "card new-chat", "aria-label": "New conversation", onsubmit: (e) => { e.preventDefault(); createChat(); } },
    band("New conversation", "an operator chat beside the jobs"),
    el("label", {}, "Title (optional)", el("input", { type: "text", maxlength: 200, "data-focus": "new-title", value: chat.title, oninput: (e) => { chat.title = e.target.value; } })),
    el("label", {}, "First message", el("textarea", { id: "new-chat-text", rows: 3, "data-focus": "new-text", text: chat.text, oninput: (e) => { chat.text = e.target.value; } })),
    el("div", { class: "small", text: "It starts fresh, with shared memory and open work. This chat runs beside the jobs. A bid placed here opens its own job conversation." }),
    el("div", { style: "display:flex;gap:10px;flex-wrap:wrap" },
      el("button", { type: "submit", class: "primary", "aria-disabled": String(!!chat.pending), text: chat.pending ? "Starting…" : "Start conversation" }),
      el("button", { type: "button", onclick: () => { drafts.delete(newChatKey()); render(true); }, text: "Cancel" })),
    el("div", { class: "error", role: "status", text: chat.error || "" }));
}
function missingConversation() {
  const fallback = destinationAt({ tab: "timeline", conversation: null, open: [], raw: [] });
  return el("div", { class: "page" }, el("main", {}, el("section", { class: "card", role: "status", "aria-label": "Conversation not found" },
    el("h2", { text: "This conversation is not in this agent's list" }),
    el("p", { text: "The link names conversation " + ui.conversation + ", which " + ui.agent + " does not have. It may belong to another agent. The requested URL has been kept." }),
    el("a", { class: "default-conversation", href: destinations.href(fallback), onclick: (e) => { if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button) return; e.preventDefault(); navigate(fallback); } }, "Open this agent's default conversation"))));
}

function toggle(set, key) { if (set.has(key)) set.delete(key); else set.add(key); writeDestination(); render(); }
// References use immutable input and call identities, never their current row number.
function resolvePanels() {
  const reveal = revealLinkedPanels;
  revealLinkedPanels = false;
  if (!ui.open.size && !ui.raw.size) return false;
  const open = new Map(), raw = new Map();
  view.timeline.forEach((turn, i) => {
    if (turn.kind === "event") raw.set(turn.id, [...raw.get(turn.id) || [], i]);
    turn.replies.forEach((reply, r) => { if (reply.calls.length) { const key = replyKey(turn, reply, r); open.set(key, [...open.get(key) || [], i]); } });
  });
  for (const item of view.attention) if (item.kind === "abandoned") raw.set("a:" + item.id, [-1]);
  let missing = false;
  for (const [keys, available] of [[ui.open, open], [ui.raw, raw]]) for (const key of keys) {
    const matches = available.get(key);
    if (!matches || matches.length !== 1) missing = true;
    else if (matches[0] >= 0) {
      ui.windowN = Math.max(ui.windowN, view.timeline.length - matches[0]);
      if (reveal) revealTurn(matches[0]);
    }
  }
  return missing;
}
function unavailableDestination() {
  return el("section", { class: "card", role: "status", "aria-label": "Destination unavailable" },
    el("h2", { text: "Destination unavailable" }),
    el("p", { text: "This link is invalid, or a requested action is no longer available in the current history. The requested URL has been kept. Choose an agent or page, or open its current timeline." }),
    el("button", { onclick: () => navigate(destinationAt({ tab: "timeline", open: [], raw: [] })), text: "Open current timeline" }));
}
// Turn origins as wayfinding pictograms: black squares, except the operator's own yellow.
const TAG = { poll: ["", "clock", "Automatic check-in"], event: ["", "bell", "Marketplace event"], operator: ["you", "person", "You"], resume: ["", "arrow", "Resumed work"], other: ["", "info", "Input"] };
const countOf = (calls, outcome) => calls.filter((c) => c.outcome === outcome).length;
// What a turn's head says: the event and its task, or the input text.
const headText = (turn) => turn.kind === "event" ? ((turn.event && turn.event.event) || "event") + (turn.event && turn.event.task_id ? " · task " + turn.event.task_id : "") : turn.text;
function turnCard(turn, index) {
  const [cls, glyph, origin] = TAG[turn.kind];
  const key = turn.id;
  const isEvent = turn.kind === "event";
  // The head is a button, so an event's task gets its own card unless a reply already shows it.
  const id = isEvent && (turn.eventTaskId ?? turn.event?.task_id);
  // Admission does not validate task IDs; malformed Unicode must stay out of URL encoding.
  const eventTask = typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) && !turn.replies.some((reply) => reply.tasks.some((ref) => ref.id === id)) ? id : null;
  return el("article", { class: "card turn", "data-i": index, "data-timeline-anchor": "turn:" + key },
    el(isEvent ? "button" : "div", { class: "head" + (isEvent ? " raw" : ""), ...(isEvent ? { type: "button", "data-focus": "raw:" + key, "aria-expanded": String(ui.raw.has(key)), title: "Show the raw event", onclick: () => toggle(ui.raw, key) } : {}) },
      el("span", { class: "sq " + cls }, pict(glyph, 16)),
      el("span", { class: "sr-only", text: origin + ":" }),
      el("span", { class: "small mono", title: turn.at ? new Date(turn.at).toLocaleString() : "", text: rel(turn.at) }),
      el("span", { class: "head-msg", text: headText(turn) }),
      isEvent ? el("span", { class: "raw-chev" }, icon(GLYPH.chevron, 15)) : null),
    ui.raw.has(key) ? el("div", { style: "padding:0 18px 12px" }, jsonBlock("e:" + key, turn.event === undefined ? turn.text : turn.event), el("div", { class: "small", text: "Shown as plain text. HTML in marketplace content is never rendered." })) : null,
    el("div", { class: "body" }, eventTask ? taskCard({ id: eventTask, via: "" }) : null, turn.replies.length ? turn.replies.map((reply, r) => replyBlock(reply, replyKey(turn, reply, r), index === view.timeline.length - 1)) : el("div", { class: "small", text: "No reply yet." })));
}
// live marks the newest turn: its call dots pulse so current failures stay visible,
// while an idle page's history stands still.
function replyBlock(reply, key, live) {
  const failed = countOf(reply.calls, "failed");
  const uncertain = countOf(reply.calls, "uncertain");
  const dot = (cls, n, label) => el("span", { class: "dot " + cls + (live ? " live" : ""), title: n + " " + label });
  return el("div", { class: "reply" },
    el("div", { style: "display:flex;flex-wrap:wrap;gap:10px;align-items:flex-start" },
      reply.text ? el("div", { class: "reply-text" }, el("span", { class: "sq agent" }, pict("agent", 16)), el("span", { class: "sr-only", text: "Agent: " }), el("div", { class: "md" }, markdown(reply.text).map(mdBlock))) : el("span", { style: "flex:1 1 360px", class: "small", text: reply.calls.length ? "(tool calls only)" : "(empty reply: the model returned no text, possibly an error)" }),
      reply.calls.length ? el("button", { class: "calls-chip", "data-focus": "calls:" + key, "aria-expanded": String(ui.open.has(key)), "aria-label": reply.calls.length + (reply.calls.length === 1 ? " tool call" : " tool calls") + (failed ? ", " + failed + " failed" : "") + (uncertain ? ", " + uncertain + " uncertain" : ""), onclick: () => toggle(ui.open, key) },
        pict("cli", 13),
        el("span", { class: "num", text: reply.calls.length }),
        failed ? dot("bad", failed, "failed") : null,
        uncertain ? dot("warn", uncertain, "uncertain") : null) : null),
    ui.open.has(key) ? el("div", { class: "calls" }, reply.calls.map((call, c) => el("div", { class: "call " + call.outcome },
      el("span", { class: "sq cli", style: "width:20px;height:20px" }, pict("cli", 12)),
      el("span", { class: "name", text: call.name + " " + JSON.stringify(call.arguments) }),
      el("span", { style: "color:" + (call.outcome === "ok" ? "var(--ok)" : "var(--warn)"), text: call.outcome }),
      call.error ? el("div", { style: "flex-basis:100%;white-space:pre-wrap;color:var(--soft)", text: call.error }) : null,
      call.note ? el("div", { style: "flex-basis:100%;white-space:pre-wrap", text: call.note }) : null,
      call.result !== undefined ? el("div", { class: "call-result" }, el("div", { class: "small", text: "Result" }), jsonBlock(key + "c" + c, call.result)) : null))) : null,
    reply.tasks.map(taskCard));
}

const smooth = () => matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
const lastSaid = (turn) => { const r = turn.replies.findLast((r) => r.text); return r ? markdown(r.text).map(plain).join(" ") : ""; };

// The timeline mounts only its newest turns. The rail gives each mounted turn a mark and
// compresses the rest into at most 12, each showing its most telling turn.
const RANK = { bad: 5, warn: 4, operator: 3, event: 2, resume: 2, other: 2, poll: 1 };
function hue(turn) {
  const calls = turn.replies.flatMap((r) => r.calls);
  return countOf(calls, "uncertain") ? "warn" : countOf(calls, "failed") ? "bad" : turn.kind;
}
const rank = (turn) => RANK[hue(turn)];
function timelineRows() {
  const from = Math.max(0, view.timeline.length - ui.windowN);
  return foldPolls(view.timeline).flatMap((row) => row.kind === "turn"
    ? row.index < from ? [] : [row]
    : row.to <= from ? [] : [{ ...row, start: row.from, from: Math.max(from, row.from) }]);
}
function rememberDisclosure(node, set, key) {
  node.addEventListener("toggle", (event) => {
    // Ignore nested toggles and the queued toggle event from a replaced node.
    if (event.target !== node || !app.contains(node)) return;
    if (node.open) set.add(key); else set.delete(key);
    onScroll();
  });
  return node;
}
const checkedAt = (at) => at ? new Date(at).toLocaleString() : "Unknown time";
function pollRun(row) {
  // Key the run by its original start, not the clipped window or run end.
  const tl = view.timeline, key = tl[row.start].id, count = row.to - row.from;
  const first = tl[row.from], last = tl[row.to - 1];
  const summary = el("summary", { "data-focus": "fold:" + key, "data-timeline-anchor": "fold:" + key, "data-i": row.from },
    el("span", { class: "sq", "aria-hidden": "true" }, pict("clock", 16)),
    el("span", { class: "poll-heading" },
      el("span", { class: "poll-title" }, el("strong", { text: "No changes" }), el("span", { class: "num", text: count + (count === 1 ? " check" : " checks") })),
      el("span", { class: "poll-meta small mono", text: checkedAt(first.at) + " – " + checkedAt(last.at) + " · Last checked " + rel(last.at) }),
      el("span", { class: "poll-scope small", text: row.scope.join(", ") + " unchanged" })),
    el("span", { class: "raw-chev", "aria-hidden": "true" }, icon(GLYPH.chevron, 15)));
  return rememberDisclosure(el("details", { class: "poll-run", open: ui.folds.has(key) }, summary,
    tl.slice(row.from, row.to).map((turn, offset) => {
      const index = row.from + offset, checkKey = turn.id;
      return rememberDisclosure(el("details", { class: "poll-check", open: ui.checks.has(checkKey) },
        el("summary", { "data-focus": "check:" + checkKey, "data-timeline-anchor": "check:" + checkKey, "data-i": index },
          el("span", { class: "mono small", text: checkedAt(turn.at) }), el("span", { text: "Check-in" }),
          el("span", { class: "raw-chev", "aria-hidden": "true" }, icon(GLYPH.chevron, 15))),
        turnCard(turn, index)), ui.checks, checkKey);
    })), ui.folds, key);
}
function timelineTurns(rows) {
  const tl = view.timeline, from = Math.max(0, tl.length - ui.windowN);
  const earlier = from + (from === 1 ? " earlier turn" : " earlier turns");
  const size = Math.ceil(from / 12), groups = [];
  for (let a = 0; a < from; a += size) {
    const b = Math.min(from, a + size);
    let pick = a, best = rank(tl[a]);
    for (let i = a + 1; i < b; i++) { const r = rank(tl[i]); if (r > best) { pick = i; best = r; } }
    groups.push([pick, a, b]);
  }
  const tick = (i, span) => {
    const turn = tl[i], who = TAG[turn.kind][2], h = hue(turn);
    const said = turn.kind === "operator" || turn.kind === "event" ? headText(turn) : lastSaid(turn) || "(no reply text)";
    const where = span && span[1] - span[0] > 1 ? "Turns " + (span[0] + 1) + "–" + span[1] + " of " + tl.length + ", not loaded" : "";
    const onkeydown = (e) => {
      const d = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
      if (!d || !tl[i + d]) return;
      e.preventDefault();
      jumpTo(i + d);
      document.querySelector('.tick[data-i="' + (i + d) + '"]').focus();
    };
    // markRail() picks the one current mark, which is also the rail's one tab stop.
    return el("button", { class: "tick " + turn.kind + (h === turn.kind ? "" : " " + h), "data-i": i, "data-focus": "tick:" + turn.id, tabindex: "-1", "aria-current": "false", "aria-label": (where ? where + " · " : "") + who + ", " + rel(turn.at), onclick: () => jumpTo(i), onkeydown },
      el("span", { class: "peek" }, where ? el("span", { class: "small", text: where }) : null, el("span", { class: "small mono", text: who + " · " + rel(turn.at) }), el("span", { class: "peek-text", text: said })));
  };
  return el("div", { class: "railed" },
    el("div", { class: "turns" },
      from ? el("div", { class: "card earlier" }, el("span", { class: "small", text: earlier }),
        el("button", { onclick: () => showFrom(from - 20), text: "Show " + Math.min(20, from) + " more" })) : null,
      rows.map((row) => row.kind === "turn" ? turnCard(tl[row.index], row.index) : pollRun(row))),
    el("nav", { class: "rail", "aria-label": "Jump to a turn" },
      from ? el("div", { class: "rail-earlier", title: earlier + ", not loaded" }, groups.map(([pick, a, b]) => tick(pick, [a, b]))) : null,
      tl.slice(from).map((t, k) => tick(from + k))));
}
// Mount turns from index i onward, keeping the reader's place.
function showFrom(i) {
  ui.windowN = view.timeline.length - Math.max(0, i);
  render();
}
// Open the polling run and check that hide turn i, if any. Returns that run.
function revealTurn(i) {
  const row = foldPolls(view.timeline).find((row) => row.kind === "unchanged" && row.from <= i && i < row.to);
  if (row) { ui.folds.add(view.timeline[row.from].id); ui.checks.add(view.timeline[i].id); }
  return row;
}
function jumpTo(i) {
  // A turn that was not mounted is far away: go there at once rather than glide.
  const far = i < view.timeline.length - ui.windowN;
  const row = revealTurn(i);
  if (far) showFrom(i); else if (row) render();
  document.querySelector('.turn[data-i="' + i + '"]')?.scrollIntoView({ block: "start", behavior: far ? "auto" : smooth() });
  markRail(i);
}
function markRail(i) {
  const old = document.querySelector('.tick[aria-current="true"]'), next = document.querySelector('.tick[data-i="' + i + '"]');
  if (!next || next === old) return;
  if (old) { old.setAttribute("aria-current", "false"); old.tabIndex = -1; }
  next.setAttribute("aria-current", "true");
  next.tabIndex = 0;
}
const toNewest = (behavior) => { const end = document.querySelector(".send-note"); if (end) end.scrollIntoView({ block: "end", behavior }); };

// The rail must end above the pinned composer even at the page end, where the send note
// and page gap follow it. Their heights change as chips wrap or the field is resized,
// and render() replaces both, so measureComposer() re-observes them.
let composerSpace = "";
const composerSize = new ResizeObserver(() => {
  const form = document.querySelector("form.composer"), note = document.querySelector(".send-note");
  if (!form || !note) return;
  // The note is never sticky, so its box shows what really follows the composer: to the
  // page end, or to the end of the column plus the page gap when the sidebar wraps below.
  const noteTop = note.getBoundingClientRect().top + scrollY;
  const mainEnd = note.closest("main").getBoundingClientRect().bottom + scrollY + 24;
  const space = Math.ceil(form.offsetHeight + Math.min(document.documentElement.scrollHeight, mainEnd) - noteTop + 16) + "px";
  if (space !== composerSpace) document.documentElement.style.setProperty("--composer-space", composerSpace = space);
});
function measureComposer() {
  composerSize.disconnect();
  for (const node of document.querySelectorAll("form.composer, .send-note")) composerSize.observe(node);
}
// render() rebuilds the page on every push, so scroll-driven marks are reapplied to
// whatever is mounted. ponytail: linear scan of mounted turns per frame; the window
// keeps that small unless the operator loads the whole history.
let scrollFrame = 0, toEnd = true, followed = false, followSent = null;
addEventListener("scroll", () => { scrollFrame ||= requestAnimationFrame(onScroll); }, { passive: true });
function onScroll() {
  scrollFrame = 0;
  const turns = visibleTimeline();
  if (!turns.length) return document.body.classList.remove("away");
  const at = turns.find((t) => t.getBoundingClientRect().bottom > 120) || turns[turns.length - 1];
  markRail(Number(at.dataset.i));
  document.body.classList.toggle("away", awayFromEnd(turns));
}

// Summaries stand in for hidden originals. Expanded cards participate only when
// they have layout boxes, so closed details never steal the rail's current mark.
function visibleTimeline() {
  return [...document.querySelectorAll("[data-timeline-anchor]")].filter((node) => node.getClientRects().length);
}
// The reader is away when the newest mounted turn ends more than a band's height below the fold.
const awayFromEnd = (turns) => turns.length > 0 && turns[turns.length - 1].getBoundingClientRect().bottom > innerHeight + 120;
function readingAnchor() {
  const visible = visibleTimeline();
  const node = visible.find((node) => node.getBoundingClientRect().bottom > 120);
  return node ? { key: node.getAttribute("data-timeline-anchor"), top: node.getBoundingClientRect().top } : null;
}
function restoreReading(anchor) {
  if (!anchor) return;
  const node = visibleTimeline().find((node) => node.getAttribute("data-timeline-anchor") === anchor.key);
  if (node) scrollBy(0, node.getBoundingClientRect().top - anchor.top);
}
// A completing check can move the focused tool control into a new fold. Reveal
// that original before restoring focus, without reopening a summary just closed.
function revealFocusedControl(node) {
  for (let parent = node?.parentElement; parent; parent = parent.parentElement) {
    if ((!parent.matches(".poll-run") && !parent.matches(".poll-check")) || parent.children[0] === node) continue;
    parent.open = true;
    const focus = parent.querySelector("summary").getAttribute("data-focus");
    if (focus.startsWith("fold:")) ui.folds.add(focus.slice(5));
    else if (focus.startsWith("check:")) ui.checks.add(focus.slice(6));
  }
}

function readiness() {
  const checks = projection.readiness(view).map((check) => [check.label, check.label === "Model" ? check.detail + (view.timeline.length ? " · last turn " + rel(view.timeline[view.timeline.length - 1].at) : " · no turns yet") : check.detail, check.ok]);
  const problems = checks.filter((c) => !c[2]).length;
  return el("section", { class: "section" },
    band("Ready to work?", problems ? problems + (problems === 1 ? " problem" : " problems") : "yes"),
    el("div", { class: "card" }, checks.map(([label, detail, ok]) => el("div", { class: "check" },
      el("span", { class: "sq " + (ok ? "ok" : "warn") }, pict(ok ? "check" : "exclaim", 16)),
      el("div", {}, el("div", { style: "font-weight:500" }, el("span", { class: "word " + (ok ? "ok" : "warn"), text: ok ? "OK" : "Problem" }), " · " + label), el("div", { class: "small", text: detail }))))));
}
function tasksPanel() {
  const groups = projection.taskGroups(view);
  const total = Object.values(groups).reduce((n, g) => n + g.length, 0);
  return el("section", { class: "section" },
    band("Tasks", total + " in play"),
    el("div", { class: "card" }, Object.entries(groups).map(([name, refs]) => el("div", { style: "display:flex;flex-direction:column;gap:6px" },
      el("div", { class: "small", style: "font-weight:600", text: name + " · " + refs.length }),
      refs.map((ref) => taskCard({ id: ref.id, via: "" }))))));
}
async function submitMessage(mode) {
  if (!ready() || !view || view.switching) { ui.messageError = "Not sent. Waiting for this agent to be ready."; updateMessageStatus(); return; }
  if (!ui.draft.trim()) return;
  const agent = ui.agent, draft = ui.draft, conversation = convId(), s = view.selected, key = draftKey();
  // A question waiting on you takes the composer's words as its answer.
  if (s && s.needs && s.needs.kind === "question" && s.state !== "done") {
    const flight = key + "\\n" + draft.trim();
    if (answering.has(flight)) return;
    answering.add(flight);
    const answered = await answer(s.id, draft.trim(), view.conversations.revision).finally(() => answering.delete(flight));
    if (answered) clearSent(agent, key, draft); else keepFailed(agent, key, draft, "");
    restoreDraft(); render(answered);
    return;
  }
  ui.messageError = "";
  const sent = await session.send(agent, draft, mode, conversation);
  if (sent.status === "skipped") return;
  if (sent.status === "sent") {
    // An edited draft belongs to a new send. Never clear it on an older admission.
    clearSent(agent, key, draft);
    restoreDraft();
    // The operator's own send scrolls into view once it renders, from any position. The
    // admission echo can render before or after this resolution, so the mark clears only
    // when a render sees the view move past it. A send admitted while another agent is
    // showing has nothing to follow.
    if (view && ui.agent === agent) followSent = view.timeline.length + "/" + view.queuedMessages.length;
    await refresh();
  } else {
    const failure = "Message not confirmed. Retry keeps its ID and " + modeLabel(sent.attempt.mode) + " mode. " + sent.reason;
    keepFailed(agent, key, draft, failure);
    restoreDraft();
  }
  render();
}
const modeLabel = (mode) => mode === "steer" ? "Steer" : "Follow-up";
function updateMessageStatus() {
  const status = document.querySelector(".message-status");
  const sending = session.state().composer[session.scope(ui.agent, convId())];
  if (status) { status.textContent = ui.messageError || (sending && sending.pending ? "Sending " + modeLabel(sending.attempt.mode) + "…" : ""); status.className = "message-status " + (ui.messageError ? "error" : "small"); }
  const send = document.querySelector("form.composer .send");
  if (send) send.setAttribute("aria-disabled", String(!ready() || !view || session.busy(ui.agent, ui.draft, convId())));
}

// A click the session ignores keeps the notice it would have replaced.
async function queueAction(agent, run) {
  const notice = ui.notices.get(agent);
  ui.notices.delete(agent);
  const result = await run();
  if (result.status === "skipped" && notice !== undefined) ui.notices.set(agent, notice);
  return result;
}
async function promoteMessage(requestId, agent, conversation) {
  const result = await queueAction(agent, () => session.steer(agent, requestId, conversation));
  // A 404 means the visible row left the queue before the click arrived, just like the
  // placement race reported with 409.
  if (result.status === "done") { ui.notices.set(agent, "Changed to a steer."); await refresh(); }
  else if (result.status === "late") { ui.notices.set(agent, "The agent already has this message."); await refresh(); }
  render();
}
async function withdrawMessage(requestId, agent, conversation) {
  const result = await queueAction(agent, () => session.withdraw(agent, requestId, conversation));
  // Placement may win before this visible row's withdrawal reaches the host.
  if (result.status === "done") { ui.notices.set(agent, "Message withdrawn."); await refresh(); }
  else if (result.status === "late") { ui.notices.set(agent, "The agent already has this message."); await refresh(); }
  render();
}
let queueTextIds = 0;
function queueRow(message) {
  const row = el("div", { class: "card queue-row", role: "listitem", "data-request-id": message.requestId },
    el("div", { class: "queue-mode" }), el("div", { class: "queue-text", id: "queue-text-" + ++queueTextIds }),
    el("div", { class: "queue-actions" }), el("div", { class: "error queue-error", role: "status" }));
  updateQueueRow(row, message);
  return row;
}
// The mode line says when the message reaches the agent. The watermark is hidden
// from screen readers, so "Queued" is spoken from here instead.
function updateQueueRow(row, message) {
  const when = view.operator.paused ? "waits until you resume" : message.mode === "steer" ? "reaches the agent after its current tool round" : "waits for the agent's next run";
  row.querySelector(".queue-mode").replaceChildren(el("span", { class: "sr-only", text: "Queued " }), modeLabel(message.mode), el("span", { class: "queue-when", text: " · " + when }));
  const text = row.querySelector(".queue-text");
  if (text.textContent !== message.text) text.textContent = message.text;
  const agent = ui.agent, conversation = convId(), tracked = (session.state().queue[session.scope(agent, conversation)] || {})[message.requestId];
  const state = tracked && tracked.op === "steer" ? tracked : undefined, withdrawal = tracked && tracked.op === "withdraw" ? tracked : undefined, steered = !!(tracked && (tracked.steered || (state && state.done)));
  row.querySelector(".queue-error").textContent = (withdrawal && withdrawal.error) || (state && state.error) || "";
  const actions = row.querySelector(".queue-actions");
  let withdraw = row.querySelector(".queue-withdraw");
  if (!withdraw) {
    withdraw = el("button", { type: "button", class: "queue-withdraw", "aria-describedby": text.getAttribute("id"), onclick: () => withdrawMessage(message.requestId, agent, conversation) });
    actions.append(withdraw);
  }
  withdraw.textContent = withdrawal && withdrawal.pending ? "Withdrawing…" : withdrawal && withdrawal.done ? "Withdrawn" : "Withdraw";
  withdraw.setAttribute("aria-disabled", String(!!((withdrawal && (withdrawal.pending || withdrawal.done)) || (state && state.pending))));
  let button = row.querySelector(".queue-promote");
  if (message.mode === "followUp") {
    if (!button) { button = el("button", { type: "button", class: "queue-promote", "aria-describedby": text.getAttribute("id"), onclick: () => promoteMessage(message.requestId, agent, conversation) }); actions.insertBefore(button, withdraw); }
    button.textContent = state && state.pending ? "Steering…" : steered ? "Sent" : "Steer now";
    // aria-disabled keeps focused controls in the keyboard order. Both handlers
    // ignore duplicate clicks and serialize this row's two actions.
    button.setAttribute("aria-disabled", String(!!((state && state.pending) || steered || (withdrawal && (withdrawal.pending || withdrawal.done)))));
  } else if (button) { if (document.activeElement === button) withdraw.focus({ preventScroll: true }); button.remove(); }
}
// No band: each waiting row is muted and marked "Queued" at its top right. The
// section stays in the page, hidden while empty, so a stream update can fill it in
// place. The notice sits outside it and stays visible.
function queuedMessages() {
  const queue = view.queuedMessages;
  return [el("section", { class: "section", id: "queued-messages", "data-agent": ui.agent, tabindex: "-1", "aria-label": "Queued messages", hidden: !queue.length },
    el("div", { class: "section queued-rows", role: "list" }, queue.map(queueRow))),
    el("div", { class: "small queue-notice", role: "status", "aria-live": "polite", text: ui.notices.get(ui.agent) || "" })];
}
function updateQueuedMessages() {
  const section = document.querySelector("#queued-messages");
  if (!section || !view || ui.tab !== "timeline" || section.getAttribute("data-agent") !== ui.agent) return;
  const rows = section.querySelector(".queued-rows"), queue = view.queuedMessages;
  const oldRows = [...rows.children], focusedIndex = oldRows.findIndex((row) => row.contains(document.activeElement));
  const existing = new Map(oldRows.map((row) => [row.getAttribute("data-request-id"), row]));
  const ids = new Set(queue.map((message) => message.requestId));
  const focusRemoved = focusedIndex >= 0 && !ids.has(oldRows[focusedIndex].getAttribute("data-request-id"));
  for (const [id, row] of existing) if (!ids.has(id)) row.remove();
  queue.forEach((message, index) => {
    const row = existing.get(message.requestId) || queueRow(message);
    updateQueueRow(row, message);
    if (rows.children[index] !== row) rows.insertBefore(row, rows.children[index] || null);
  });
  section.hidden = !queue.length;
  // Recover focus only when its row left the queue. Prefer the next row, then
  // the previous one, and never strand focus on a section or a hidden control.
  if (focusRemoved) {
    const neighbor = rows.children[Math.min(focusedIndex, rows.children.length - 1)];
    const control = neighbor ? neighbor.querySelector(".queue-withdraw") : document.querySelector("form.composer textarea");
    if (control) control.focus({ preventScroll: true });
  }
  document.querySelector(".queue-notice").textContent = ui.notices.get(ui.agent) || "";
}

function timelineTab() {
  const op = view.operator;
  const waiting = projection.waiting(view);
  const n = view.timeline.length, rows = timelineRows(), groups = rows.filter((row) => row.kind === "unchanged").length;
  // With a conversation list: three columns, the list on the left. A view without one keeps today's page.
  const many = !!view.conversations, s = many ? view.selected : null;
  if (view.switching) return el("div", { class: "page three" }, convsColumn(), el("main", {}, el("div", { class: "card small", role: "status", text: "Opening the conversation…" })),
    el("aside", {}, readiness(), modelPanel(), tasksPanel()));
  const asked = !!(s && s.needs && s.needs.kind === "question" && s.state !== "done");
  const placeholder = asked ? "Answer the agent" : s && s.kind === "operator" ? "Reply in this chat" : s && s.kind === "job" ? "Message this job's conversation" : 'e.g. "Post one copy-editing job under $15."';
  return el("div", { class: many ? "page three" : "page" },
    many ? convsColumn() : null,
    el("main", {},
      many && newChat() ? newChatCard() : null,
      op.paused ? el("div", { class: "note", role: "status" }, el("strong", { text: "Paused. " }), "New events are still received and stored, so nothing is lost. " + waiting + " waiting; they run in order when you resume. Check-ins are skipped while paused.") : null,
      s ? convHeader() : null,
      many ? needsCards() : null,
      attention(),
      many ? waitingNotice() : null,
      many ? seedCard() : null,
      band(many ? "Conversation" : "Timeline", n + (n === 1 ? " turn" : " turns") + " · " + Math.min(n, ui.windowN) + " loaded · " + groups + (groups === 1 ? " unchanged group" : " unchanged groups")),
      n ? timelineTurns(rows) : el("div", { class: "small", text: "No turns yet." }),
      queuedMessages(),
      s && s.state === "done" ? el("div", { class: "card small", role: "status", text: "This conversation is done. It is read-only: start a new conversation or message an open one." }) :
      el("form", { class: "card composer", onsubmit: (e) => {
        e.preventDefault();
        submitMessage("followUp");
      } },
        el("label", {}, el("span", { class: "sr-only", text: "Message " + view.id }),
          el("textarea", { rows: 2, "aria-label": "Message " + view.id, placeholder, oninput: (e) => { ui.draft = e.target.value; ui.messageError = ""; updateMessageStatus(); }, onkeydown: (e) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); submitMessage("steer"); }
            else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.currentTarget.form.requestSubmit(); }
          }, text: ui.draft })),
        s && s.kind === "operator" ? el("div", { class: "hint", style: "justify-content:flex-start", text: "This chat runs beside the jobs. A bid placed here opens its own job conversation." }) : null,
        many ? null : el("div", { class: "samples" }, el("span", { class: "samples-label", text: "Try:" }),
          ["Post a job under $15", "Hold off on new bids today", "Summarize the last check-in"].map((sample) =>
            el("button", { type: "button", class: "sample", onclick: () => draftInto(sample), text: sample }))),
        el("button", { type: "submit", class: "primary send", text: "Send" }),
        el("div", { class: "hint" },
          el("span", {}, el("kbd", { text: "Enter" }), " follow-up · ", el("kbd", { text: "Shift+Enter" }), " for a new line"),
          el("span", {}, el("kbd", { text: "Ctrl/Cmd+S" }), " steer")),
        el("button", { type: "button", class: "sq jump", "aria-label": "Jump to the newest turn", title: "Jump to the newest turn", onclick: () => toNewest(smooth()) }, pict("arrow", 16))),
      el("div", { class: "small send-note" },
        el("div", { class: "message-status", role: "status", "aria-live": "polite" }),
        "Each send carries its own ID and mode, so a double click or a retry queues it only once.")),
    el("aside", {}, readiness(), many ? modelPanel() : null, tasksPanel()));
}

function settingsTab() {
  const op = view.operator;
  const draft = ui.specDraft || (ui.specDraft = JSON.parse(JSON.stringify(view.spec)));
  const set = (path, value) => { let at = draft; for (const key of path.slice(0, -1)) at = at[key] = at[key] || {}; at[path[path.length - 1]] = value; render(); };
  const number = (value) => value === "" ? undefined : Number(value);
  // A blank conversations field leaves its key out, and no key leaves out conversations.
  const setConversations = (key, value) => {
    const next = { ...(draft.conversations || {}) };
    if (value.trim() === "") delete next[key]; else next[key] = Number(value);
    if (Object.keys(next).length) draft.conversations = next; else delete draft.conversations;
    render();
  };
  const limitText = (value) => value === undefined ? "no limit" : money(value);
  const limits = view.spec.limits || {};
  function saveSettings() {
    const minutes = draft.pollIntervalMinutes ?? ${POLL_MINUTES.default};
    if (!Number.isInteger(minutes) || minutes < ${POLL_MINUTES.min} || minutes > ${POLL_MINUTES.max}) {
      ui.error = "Check-for-work interval must be a whole number from ${POLL_MINUTES.min} to ${POLL_MINUTES.max} minutes.";
      render(true);
      return;
    }
    const { running, keepDays } = draft.conversations || {};
    if (running !== undefined && (!Number.isInteger(running) || running < ${RUNNING.min} || running > ${RUNNING.max})) {
      ui.error = "Conversations running at once must be a whole number from ${RUNNING.min} to ${RUNNING.max}, or blank for ${RUNNING.default}.";
      render(true);
      return;
    }
    if (keepDays !== undefined && (!Number.isInteger(keepDays) || keepDays < ${KEEP_DAYS.min} || keepDays > ${KEEP_DAYS.max})) {
      ui.error = "Hide finished conversations after a whole number of days from ${KEEP_DAYS.min} to ${KEEP_DAYS.max.toLocaleString("en-US")}, or blank to keep them.";
      render(true);
      return;
    }
    // The saved limits, never the draft's copy: the Limits card may have changed them since.
    const body = projection.specBody({ ...draft, limits: view.spec.limits }, view.spec.limits);
    if (!body.limits) delete body.limits;
    act("PUT", "spec", body).then(() => { if (!ui.error) ui.specDraft = null; });
  }
  // The Limits card's own confirm: only the two limits change, checked against the limits it rendered.
  async function saveLimits() {
    // JSON drops an undefined limit, so a cleared one is simply absent.
    const { perJobUsd, dailyUsd } = ui.limitsDraft, body = { ...view.spec, limits: { perJobUsd, dailyUsd }, expectLimits: limits };
    if (perJobUsd === undefined && dailyUsd === undefined) delete body.limits;
    try {
      await api("PUT", "/api/agents/" + encodeURIComponent(ui.agent) + "/spec", body);
      ui.limitsDraft = null;
      ui.limitsNotice = "Saved. The card shows the new limits once the agent reopens.";
    } catch (error) {
      // The draft stays, so the confirm note now reads from the current values.
      ui.limitsNotice = error.refusal === "limits_changed" ? "Limits changed in another tab or the terminal UI. The card shows the current values; check the change and confirm again." : error.message;
    }
    await refresh();
    render(true);
  }
  // The confirm note, rebuilt in place as a limit is typed so the focused input stays.
  const limitNote = () => {
    const changes = limitChanges();
    return changes.length ? [el("div", { class: "note", role: "group" }, el("strong", { text: "Confirm spending change" }),
      changes.map(([key, , name]) => el("div", { class: "mono", text: name + " " + limitText(limits[key]) + " → " + limitText(ui.limitsDraft[key]) })),
      changes.filter(([key]) => ui.limitsDraft[key] === undefined).map(([, , , scope]) => el("div", { text: "Nothing will cap what this agent commits " + scope + " Standing orders can't do it." })),
      el("div", { class: "small", text: "Takes effect when the agent reopens. Spending already counted today still counts." }))] : [];
  };
  const editLimit = (key) => {
    ui.limitsDraft = ui.limitsDraft || { perJobUsd: limits.perJobUsd, dailyUsd: limits.dailyUsd, open: {} };
    ui.limitsDraft.open[key] = true;
    render(true);
    document.querySelector("#limit-" + key)?.focus({ preventScroll: true });
  };
  // One owned block of the prompt: who wrote it, and when a change to it applies.
  const block = (author, title, when, ...body) => el("div", { class: "reads-block" },
    el("div", { class: "reads-head" }, el("span", { class: "sq " + author }, pict(author === "you" ? "person" : "agent", 16)),
      el("span", { class: "reads-title", text: title }), el("span", { class: "small", text: when })),
    el("div", { class: "reads-body" }, body));
  const rows = (items, row, empty = "None yet.") => items.length ? el("ol", { class: "reads-list" }, items.map((item, index) => el("li", {}, el("div", { class: "reads-row" }, row(item, index))))) : el("div", { class: "small", text: empty });
  const setItems = (kind, next) => { if (kind === "orders") view.operator.orders = next; else view.notes = next; };
  const added = (kind, text, notice) => (applied) => {
    if (applied) setItems(kind, [...items(kind), text]);
    ui.listNotice = { kind, text: notice };
  };
  const addItem = (kind, text, notice) => changeList(kind, "POST", kind, { text }, added(kind, text, notice));
  const stranded = (kind) => {
    const kept = writes.get("edit");
    return kept && kept.list === kind && kept.state === "conflicted" ? kept : null;
  };
  const row = (draft) => draft && draft.kind === "edit" && draft.state !== "conflicted" ? draft : null;
  // Opens a row for editing, or closes it and hands focus back to its pencil.
  const bound = (kind, drawn, act) => () => {
    if (revisionOf(kind) === drawn) return act();
    ui.listNotice = { kind, text: "The list changed. Pick the row again." }; render(true);
  };
  const editRow = (kind, index, item, drawn) => {
    if (item === undefined) { const open = writes.get("edit"); if (open) writes.cancel(open.id); }
    else if (!writes.open("edit", { list: kind, kind: "edit", target: { index, expect: item, revision: drawn }, text: item }, () => confirm("Discard the unsaved " + LISTS[writes.get("edit").list].one + " edit?"))) return;
    render(true);
    document.querySelector(item !== undefined ? "#" + LISTS[kind].one + "-edit" : '[data-focus="' + LISTS[kind].one + '-edit:' + index + '"]')?.focus({ preventScroll: true });
  };
  // Numbered orders or notes: each row's text with its pencil and X squares, or its edit form.
  const editableRows = (kind, content, empty) => rows(items(kind), (item, index) => {
    const { one, One } = LISTS[kind], n = index + 1;
    const open = row(writes.get("edit"));
    const editing = open && open.list === kind && open.target.index === index ? open : null;
    if (editing) return el("form", { class: "inline row-edit", onsubmit: (e) => {
      e.preventDefault();
      changeList(kind, null, null, null, (applied, ack, request) => {
        if (applied) setItems(kind, items(kind).map((at, i) => i === index ? request.body.text : at));
        ui.listNotice = { kind, text: One + " saved. The agent reads it from its next turn." };
        return ack && ack.closed ? '[data-focus="' + one + '-edit:' + index + '"]' : "#" + one + "-edit";
      }, editing.id);
    } },
      el("input", { id: one + "-edit", type: "text", maxlength: 4000, "aria-label": One + " " + n, value: editing.text, oninput: (e) => writes.type(editing.id, e.target.value), onkeydown: (e) => { if (e.key === "Escape") { e.preventDefault(); editRow(kind, index); } } }),
      el("button", { type: "submit", class: "primary", text: "Save" }),
      el("button", { type: "button", onclick: () => editRow(kind, index), text: "Cancel" }));
    const kept = stranded(kind), drawn = revisionOf(kind);
    return [content(item), el("span", { class: "row-actions" },
      kept && writes.changed(kept) && writes.carryable(kind, drawn - lag[kind]) ? el("button", { class: "sq", "aria-label": "Use my edit on " + one + " " + n, title: "Use my edit on " + one + " " + n, onclick: bound(kind, drawn, () => { writes.carry(kept.id, { index, expect: item, revision: drawn }); render(true); document.querySelector("#" + one + "-edit")?.focus({ preventScroll: true }); }) }, pict("pencil", 13)) : null,
      el("button", { class: "sq", "data-focus": one + "-edit:" + index, "aria-label": "Edit " + one + " " + n, title: "Edit " + one + " " + n, onclick: bound(kind, drawn, () => editRow(kind, index, item, drawn)) }, pict("pencil", 13)),
      // Removal pins the exact text shown; the server refuses with a 409 when that index no longer holds it.
      el("button", { class: "sq", "data-focus": one + "-x:" + index, "aria-label": "Remove " + one + " " + n, title: "Remove " + one + " " + n, onclick: bound(kind, drawn, () => changeList(kind, "DELETE", kind + "/" + index, { expect: item, revision: drawn }, (applied) => {
        if (applied) setItems(kind, items(kind).filter((_, at) => at !== index));
        ui.listNotice = { kind, text: One + " removed.", undo: item };
        return '[data-focus="' + one + '-x:' + index + '"]';
      })) }, pict("x", 13)))];
  }, empty);
  const conflict = (kind) => {
    const kept = stranded(kind);
    return kept ? el("div", { class: "conflict small", role: "group", tabindex: "-1", "data-focus": LISTS[kind].one + "-conflict", "aria-label": "Unsaved " + LISTS[kind].one + " edit" },
      el("div", { text: "Not saved: the " + LISTS[kind].one + "s changed first. Your text:" }),
      el("pre", { text: kept.text }),
      !writes.carryable(kind, revisionOf(kind) - lag[kind]) ? el("div", { text: "The list is refreshing. You can use this edit on a row when it arrives." }) : null,
      el("button", { type: "button", onclick: () => { writes.cancel(kept.id); render(true); }, text: "Discard my edit" })) : null;
  };
  // Each list's polite status line, with Undo after a removal.
  const notice = (kind) => {
    const shown = ui.listNotice && ui.listNotice.kind === kind ? ui.listNotice : null;
    return el("div", { class: "small list-notice " + LISTS[kind].one + "-notice", role: "status", "aria-live": "polite" }, shown && shown.text,
      shown && shown.undo !== undefined ? [" Undo adds it back at the end of the list. ",
        el("button", { type: "button", onclick: () => addItem(kind, shown.undo, LISTS[kind].One + " added back at the end of the list.") }, "Undo")] : null);
  };
  // A sample or a typed draft: the hint follows the draft without rebuilding the focused input.
  const orderDraft = () => writes.get("add:orders") || writes.open("add:orders", { list: "orders", kind: "add", text: "" }, () => true);
  const draftOrder = (text, input) => {
    writes.type(orderDraft().id, text);
    document.querySelector("#order-money").hidden = !mentionsMoney(text);
    if (input) { input.value = text; input.focus(); }
  };
  return el("div", { class: "page" },
    el("main", {},
      el("section", { class: "section" },
        band("What the agent reads every turn", "top to bottom, as the model reads it"),
        el("div", { class: "card reads" },
          block("you", "Your instructions", "applies after Save & reopen",
            el("div", { class: "md" }, markdown(view.spec.instructions).map(mdBlock)),
            el("a", { href: "#instructions-editor", onclick: (e) => { e.preventDefault(); const editor = document.querySelector("#instructions-editor"); editor.scrollIntoView({ block: "center" }); editor.focus({ preventScroll: true }); } }, "Edit instructions")),
          block("agent", "The agent's notes", "the agent adds these, you can edit or remove them",
            editableRows("notes", (note) => el("span", { text: note })), conflict("notes"), notice("notes")),
          block("you", "Your standing orders", "apply from the next turn, only you can change them",
            editableRows("orders", (order) => el("span", {}, inlineMarkdown(order)), "None yet. Anything you add here is the last thing the agent reads before it acts."),
            op.orders.length ? null : el("div", { class: "samples" }, el("span", { class: "samples-label", text: "Try:" }),
              ORDER_SAMPLES[view.spec.role].map((sample) => el("button", { type: "button", class: "sample", onclick: () => draftOrder(sample, document.querySelector("#order-input")), text: sample }))),
            el("form", { class: "inline", onsubmit: (e) => { e.preventDefault(); changeList("orders", null, null, null, (applied, ack, request) => added("orders", request.body.text, "Order added. The agent reads it from its next turn.")(applied), orderDraft().id); } },
              // 4,000 characters, the server's limit for an order.
              el("label", {}, "Add at the end of what the agent reads", el("input", { id: "order-input", type: "text", maxlength: 4000, value: orderDraft().text, oninput: (e) => draftOrder(e.target.value) })),
              el("button", { type: "submit", class: "primary", text: "Add" })),
            el("div", { id: "order-money", class: "small", hidden: !mentionsMoney(orderDraft().text), text: "Orders guide the agent. Nothing enforces them. The cap that holds is in Limits, at the side." }),
            conflict("orders"), notice("orders")),
          el("details", { class: "reads-raw", open: ui.promptOpen, ontoggle: (e) => { ui.promptOpen = e.target.open; } },
            el("summary", { text: "Show the exact text the model reads" }), el("pre", { text: view.prompt })))),
      el("section", { class: "section" },
        band("INSTRUCTIONS.md and agent.json", "saving reopens only this agent; the others keep running"),
        el("div", { class: "card" },
        el("label", {}, "Instructions (INSTRUCTIONS.md): who the agent is, its business, goals and budget", el("textarea", { id: "instructions-editor", rows: 8, maxlength: ${MAX_INSTRUCTIONS}, onchange: (e) => set(["instructions"], e.target.value), text: draft.instructions })),
        el("label", {}, "Check for work every (minutes)", el("input", { id: "poll-interval", type: "number", min: ${POLL_MINUTES.min}, max: ${POLL_MINUTES.max}, step: 1, required: true, "aria-describedby": "poll-interval-help", value: draft.pollIntervalMinutes ?? ${POLL_MINUTES.default}, onchange: (e) => set(["pollIntervalMinutes"], Number(e.target.value)) })),
        el("div", { id: "poll-interval-help", class: "small" }, "Whole minutes from 1 to 1,440; default 15. The delay starts after each check. Shorter intervals may increase model usage. Marketplace events still arrive independently.",
          view.host?.pollIntervalMs !== undefined && view.host.pollIntervalMs !== (view.spec.pollIntervalMinutes ?? ${POLL_MINUTES.default}) * 60000
            ? el("div", { text: "Host override active: the current delay is " + view.host.pollIntervalMs / 1000 + " seconds. Saving does not change the override." }) : null),
        el("label", {}, "Conversations running at once", el("input", { id: "conversations-running", type: "number", min: ${RUNNING.min}, max: ${RUNNING.max}, step: 1, placeholder: "${RUNNING.default}", "aria-describedby": "conversations-running-help", value: draft.conversations?.running ?? "", onchange: (e) => setConversations("running", e.target.value) })),
        el("div", { id: "conversations-running-help", class: "small", text: "Whole number from ${RUNNING.min} to ${RUNNING.max}; blank means ${RUNNING.default}. Others wait in line, operator chats first." }),
        el("label", {}, "Hide finished conversations after N days", el("input", { id: "conversations-keep-days", type: "number", min: ${KEEP_DAYS.min}, max: ${KEEP_DAYS.max}, step: 1, placeholder: "Kept forever", "aria-describedby": "conversations-keep-days-help", value: draft.conversations?.keepDays ?? "", onchange: (e) => setConversations("keepDays", e.target.value) })),
        el("div", { id: "conversations-keep-days-help", class: "small", text: "Hides, never deletes. A finished conversation stays listed at least this many days; hiding goes by UTC calendar month, checked once a day. Blank keeps them." }),
        el("div", { class: "grid" },
          el("label", {}, "Temperament", el("select", { onchange: (e) => set(["dials", "temperament"], e.target.value) },
            ["patient", "brisk", "exacting", "easygoing", "curt"].map((t) => el("option", { value: t, selected: draft.dials.temperament === t, text: t })))),
          ["competence", "diligence", "priceSensitivity"].map((dial) => el("label", {}, dial + " " + draft.dials[dial],
            el("input", { type: "range", min: 0, max: 1, step: "0.1", value: draft.dials[dial], onchange: (e) => set(["dials", dial], Number(e.target.value)) })))),
        el("div", { style: "display:flex;gap:10px;flex-wrap:wrap" },
          el("button", { class: "primary", onclick: saveSettings, text: "Save & reopen" }),
          el("button", { onclick: () => { ui.specDraft = null; render(); }, text: "Discard" })),
        el("div", { class: "small", text: "Checked against the strict agent schema first; nothing is written if it fails. If the agent cannot reopen, both files go back to what they were. Saving while the agent is mid-turn interrupts it: a write in flight is recorded as uncertain, as after a restart." })))),
    el("aside", {}, el("section", { class: "section" },
      band("Limits", "enforced by code"),
      // The saved spec, never an unsaved draft: these are the caps policy holds right now.
      el("div", { class: "card" },
        LIMITS.map(([key, label, name]) => el("div", { class: "check limit" },
          el("span", { class: "sq " + (limits[key] === undefined ? "warn" : "ok") }, pict(limits[key] === undefined ? "exclaim" : "check", 16)),
          el("span", { style: "flex:1", text: label }),
          ui.limitsDraft && ui.limitsDraft.open[key]
            // Empty means no limit.
            ? el("input", { id: "limit-" + key, class: "limit-input", type: "number", min: 0, step: "0.01", "aria-label": name + " ($)", placeholder: "No limit", value: ui.limitsDraft[key] ?? "", oninput: (e) => {
              ui.limitsDraft[key] = number(e.target.value);
              document.querySelector("#limit-confirm").replaceChildren(...limitNote());
            } })
            : [el("span", { class: "num", text: limits[key] === undefined ? "No limit" : money(limits[key]) }),
              el("span", { class: "row-actions" }, el("button", { class: "sq", "data-focus": "limit-edit:" + key, "aria-label": "Edit " + name.toLowerCase(), title: "Edit " + name.toLowerCase(), onclick: () => editLimit(key) }, pict("pencil", 13)))])),
        (() => { const { spent, limit, uncertain } = projection.spend(view, today());
          return el("div", { class: "small spent-today", text: "Spent today (UTC): " + money(spent) + (limit !== undefined ? " of " + money(limit) : "") + (uncertain ? " · includes " + money(uncertain) + " uncertain" : "") }); })(),
        limits.perJobUsd === undefined && limits.dailyUsd === undefined ? el("div", { class: "note", text: "Nothing caps what this agent commits. Standing orders can't do it. Set both limits with their pencils." }) : null,
        el("div", { id: "limit-confirm" }, limitNote()),
        ui.limitsDraft ? [el("div", { style: "display:flex;gap:10px;flex-wrap:wrap" },
          el("button", { class: "primary", onclick: saveLimits, text: "Confirm, save & reopen" }),
          el("button", { onclick: () => { ui.limitsDraft = null; ui.limitsNotice = ""; render(true); }, text: "Cancel" })),
          el("div", { class: "small", text: "Saving reopens only this agent. Saving while it is mid-turn interrupts it, as Save & reopen does." })] : null,
        el("div", { class: "small limit-notice", role: "status", "aria-live": "polite", text: ui.limitsNotice || "" }),
        el("div", { class: "small", text: "Nothing the agent reads can raise these." })))));
}

function unlock() {
  let value = "";
  return el("div", { class: "unlock" },
    el("div", { class: "brand" }, el("span", { class: "sq you" }, pict("agent", 16)), "Agent console"),
    el("h1", { style: "margin:0", text: "Unlock the console" }),
    el("p", { style: "margin:0", text: "When bun run agents --console starts, it prints a console link with a one-time token. Open that link, or paste the token here." }),
    el("form", { style: "display:flex;flex-direction:column;gap:12px", onsubmit: (e) => { e.preventDefault(); if (/^[0-9a-f]{64}$/.test(value.trim())) { token = value.trim(); store.set("token", token); refresh(); } else { ui.error = "That is not a console token."; render(); } } },
      el("label", {}, "Console token", el("input", { type: "password", autocomplete: "off", oninput: (e) => { value = e.target.value; } })),
      el("button", { type: "submit", class: "primary", style: "align-self:flex-start", text: "Unlock" })),
    ui.error ? el("div", { class: "error", role: "alert", text: ui.error }) : null,
    el("p", { class: "small", text: "Requests without this token, or from a page not served here, are refused. That stops other websites open in your browser from steering the agent or spending money. A new token is issued each time the host starts." }));
}

let renderedSelection = null, timelineLength = 0;
function render(force = false) {
  if (view) session.observe(ui.agent, view.queuedMessages, convId());
  const entry = selected();
  const current = [token, ui.agent, stateOf(entry), generationOf(entry), entry?.phase, entry?.reason, !!view, !!list, ui.missing].join("/");
  const changed = force || current !== renderedSelection;
  // Reconcile queue rows by ID before protecting the active editor. A stream push
  // must not hide a promotion or consume the composer's focus and selection.
  updateQueuedMessages();
  updateMessageStatus();
  updateStartupStatus();
  patchList();
  // Keep roster labels fresh even while the operator edits a protected draft.
  const selector = document.querySelector('select[aria-label="Agent"]');
  if (selector && list) {
    const options = (ui.reopening ? [{ id: ui.agent, state: "missing" }] : []).concat(list.agents);
    const signature = JSON.stringify(options);
    if (selector.dataset.roster !== signature) {
      selector.replaceChildren(...options.map((a) => el("option", { value: a.id, selected: a.id === ui.agent, text: a.id + (a.role ? " · " + a.role : "") + (stateOf(a) === "ready" ? "" : " · " + stateOf(a)) })));
      selector.dataset.roster = signature;
    }
  }
  const capRoot = document.querySelector("#capabilities-root");
  if (!force && token && ui.tab === "capabilities" && selected() && capRoot && capRoot.getAttribute("data-agent") === ui.agent) {
    // Host pushes update the chrome, never the capability editor or its focused controls.
    const chrome = document.querySelector("header");
    if (chrome && !chrome.contains(document.activeElement)) {
      const next = header().find((node) => node.tagName === "HEADER");
      if (next) chrome.replaceChildren(...next.children);
    }
    renderedSelection = current;
    return;
  }
  const activeTag = document.activeElement && document.activeElement.tagName;
  // Keep keyboard focus on stable queue controls as well as on the editor.
  const queue = document.querySelector("#queued-messages");
  const timeline = token && ready() && view && !ui.reopening && ui.tab === "timeline";
  if (!changed && timeline && queue && queue.contains(document.activeElement)) return;
  // Settings fields and inputs keep the old protection: never rebuild under them.
  if (!changed && ((activeTag === "INPUT" || activeTag === "SELECT") || (activeTag === "TEXTAREA" && ui.tab === "settings"))) { ui.renderSkipped = true; return; }
  // Queue and admission feedback update above without rebuilding a typed draft.
  // An empty composer keeps the existing full live refresh and gets focus back.
  const taHadFocus = activeTag === "TEXTAREA";
  if (!changed && taHadFocus && (ui.draft || newChat()) && ui.tab === "timeline") return;
  if (taHadFocus) ui.focusComposer = true;
  const focused = !changed && document.activeElement?.getAttribute("data-focus");
  // Only real growth follows: a status or queue push renders without scrolling.
  const grew = !changed && timeline && view.timeline.length > timelineLength;
  const sent = followSent !== null;
  // At-bottom is measured fresh from the pre-rebuild geometry, not the away class: a
  // push in the same frame as the reader's scroll-away must not pull the page down.
  // A push follows only at the bottom; the operator's own send follows from anywhere.
  const follow = !changed && timeline && !toEnd && (sent || (grew && !awayFromEnd(visibleTimeline())));
  // The render right after a follow holds the anchor once: restoring it would cancel
  // the follow's smooth scroll mid-flight.
  const hold = followed;
  followed = !!follow;
  const anchor = !changed && timeline && !toEnd && !follow && !hold ? readingAnchor() : null;
  // Preserve the mounted start as new turns arrive, including an opened check at
  // the window boundary. Explicit earlier loading remains measured in originals.
  if (!changed && timeline) ui.windowN += Math.max(0, view.timeline.length - timelineLength);
  timelineLength = timeline ? view.timeline.length : 0;
  renderedSelection = current;
  ui.renderSkipped = false;
  const missingPanels = ready() && view && ui.tab === "timeline" ? resolvePanels() : false;
  app.replaceChildren(...(!token ? [unlock()] :
    [...header(), ui.rosterWarning ? el("div", { class: "page" }, el("div", { class: "error", role: "alert", text: ui.rosterWarning })) : null, ui.error ? el("div", { class: "page" }, el("div", { class: "error action-error", role: "alert", text: ui.error })) : null,
      ui.invalidDestination || missingPanels ? el("div", { class: "page" }, unavailableDestination()) : ui.tab === "capabilities" && ui.agent && selected() ? capabilities.mount(ui.agent, ui.capability) : ui.missing && ready() ? missingConversation() : !ready() || !view ? startupPanel() : ui.tab === "timeline" ? timelineTab() : settingsTab()].filter(Boolean)));
  updateStartupStatus();
  if (activeTag === "SELECT" && changed) document.querySelector('select[aria-label="Agent"]')?.focus({ preventScroll: true });
  // The timeline opens at its newest turn, as a chat does.
  if (toEnd && view && ui.tab === "timeline") { toEnd = false; followSent = null; toNewest("auto"); }
  else if (follow) {
    // The send's echo moves the view; the render carrying it re-fires against the final
    // bottom, then the follow is done.
    if (sent && view.timeline.length + "/" + view.queuedMessages.length !== followSent) followSent = null;
    toNewest(smooth());
  }
  updateMessageStatus();
  measureComposer();
  const restored = focused && [...document.querySelectorAll("[data-focus]")].find((node) => node.getAttribute("data-focus") === focused);
  if (restored) revealFocusedControl(restored);
  restoreReading(anchor);
  onScroll();
  if (restored) { restored.focus({ preventScroll: true }); ui.focusComposer = false; }
  // Only the composer's own textarea: a bare "textarea" query can land on a Settings
  // field. Restored focus keeps the reader's scroll position; a deliberate ask
  // (draftInto) scrolls the composer into view.
  const next = document.querySelector("form.composer textarea");
  if (ui.focusComposer && next) {
    next.focus({ preventScroll: !ui.scrollComposer });
    ui.focusComposer = ui.scrollComposer = false;
  }
}
// Catch Save Page even when Send or a queue control has keyboard focus. The
// textarea handles its own shortcut first; defaultPrevented avoids a second send.
addEventListener("keydown", (e) => {
  if (!e.defaultPrevented && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s" && token && view && ui.tab === "timeline") { e.preventDefault(); submitMessage("steer"); }
});
render();
refresh();
const pressed = new Set();
addEventListener("pointerdown", (e) => { pressed.add(e.pointerId); }, true);
let tapUntil = 0, tapTarget = null, tapPointer = null;
const tapDone = () => { tapUntil = 0; tapTarget = null; tapPointer = null; };
addEventListener("pointerup", (e) => { pressed.delete(e.pointerId); if (e.pointerType === "touch") { tapUntil = Date.now() + 500; tapTarget = (e.target.closest && e.target.closest("button,a,input,select,summary,label")) || e.target; tapPointer = e.pointerId; } }, true);
addEventListener("click", (e) => {
  if (!tapTarget || !e.target) return;
  if (e.pointerType) { if (e.pointerType === "touch" && e.pointerId === tapPointer) tapDone(); }
  else if (tapTarget.contains(e.target)) tapDone();
}, true);
addEventListener("pointercancel", (e) => { pressed.delete(e.pointerId); }, true);
addEventListener("pointermove", (e) => { if (!e.buttons) pressed.delete(e.pointerId); }, true);
const selecting = () => { const picked = document.getSelection(); return !!picked && !picked.isCollapsed && app.contains(picked.anchorNode); };
setInterval(() => { if (tapTarget && Date.now() >= tapUntil) tapDone(); if (ui.renderSkipped && !pressed.size && Date.now() >= tapUntil && !selecting() && !app.contains(document.activeElement)) render(); void refresh(); if (token && ui.tab === "capabilities") void capabilities.poll(); }, 1000);
</script>
</body>
</html>
`;

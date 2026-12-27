// The web console's rules and actions for `bun run explore web`. Each rule of our own names the
// promise it checks.
import { always, next, now } from "@antithesishq/bombadil";
import { actions, extract, registerCustomAction, weighted } from "@antithesishq/bombadil/browser";
import { back, clicks, forward, inputs, reload, scroll, waitOnce } from "@antithesishq/bombadil/browser/defaults/actions";

export { noConsoleErrors, noHttpErrorCodes, noUncaughtExceptions, noUnhandledPromiseRejections } from "@antithesishq/bombadil/browser/defaults";

const seen = extract(({ document, window }) => {
  const sent = [...document.querySelectorAll(".turn .head-msg, .queue-row .queue-text")]
    .map((node) => (node.textContent ?? "").trim()).filter((text) => /^once-[a-z0-9]+$/.test(text));
  return {
    token: /token=[0-9a-f]/i.test(window.location.href),
    path: window.location.pathname,
    tab: new URLSearchParams(window.location.search).get("tab") ?? "timeline",
    nav: document.querySelector('nav a[aria-current="page"]')?.textContent?.toLowerCase() ?? null,
    agent: document.querySelector<HTMLSelectElement>('select[aria-label="Agent"]')?.value ?? null,
    copies: sent.filter((text, index) => sent.indexOf(text) !== index),
  };
});

// A state can be read in the middle of a draw, so one wrong state passes when the next is right.
// A time window is no use here: within 2 s the run makes dozens of clicks, and one of them hides a fault.
const settles = (right: () => boolean) => always(now(() => !right()).implies(next(right)));

// README.md "Links and browser history": navigation links contain no token; src/console-page.ts removes it from the address.
export const tokenLeavesTheAddress = settles(() => !seen.current.token);
// README.md "Links and browser history": the address bar follows the selected agent and page.
export const addressNamesTheAgent = settles(() => {
  const { path, agent } = seen.current;
  const named = /^\/agents\/([^/]+)$/.exec(path)?.[1];
  return !named || !agent || decodeURIComponent(named) === agent;
});
export const addressNamesThePage = settles(() => !seen.current.nav || seen.current.nav === seen.current.tab);
// README.md "Messages" and src/core/operator.ts: one send, under one request ID, adds the message once.
export const oneSendAddsOneMessage = always(() => seen.current.copies.length === 0);
// The run never opens the Capabilities page (see `stays` below). This fails if that filter is lost.
export const staysOffCapabilities = always(() => seen.current.tab !== "capabilities");

const sendOnce = registerCustomAction("sendOnce", async (document, window) => {
  const box = document.querySelector<HTMLTextAreaElement>("form.composer textarea");
  if (!box?.form) return;
  box.value = "once-" + Math.floor(Math.random() * 1e12).toString(36);
  box.dispatchEvent(new window.Event("input", { bubbles: true }));
  box.form.requestSubmit();
});
const switchAgent = registerCustomAction("switchAgent", async (document, window) => {
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Agent"]');
  const other = select && [...select.options].find((option) => option.value !== select.value);
  if (!select || !other) return;
  select.value = other.value;
  select.dispatchEvent(new window.Event("change", { bubbles: true }));
});

// No link that leaves this console, and none to the Capabilities page (tab=capabilities):
// a connection test there can start a local program or call a remote server.
const stays = clicks.filter((action) => {
  if (typeof action === "string" || !("Click" in action)) return true;
  const { href } = action.Click.fingerprint;
  return href === null || (href.startsWith("/") && !href.startsWith("//") && !href.includes("tab=capabilities"));
});

export const explore = weighted([
  [40, stays],
  [12, actions(() => [sendOnce()])],
  [8, actions(() => [switchAgent()])],
  [10, inputs],
  [6, scroll],
  [4, back],
  [2, forward],
  [3, reload],
  [2, waitOnce],
]);

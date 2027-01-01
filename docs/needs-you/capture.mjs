// Captures the "Needs you" note of a held refund after the operator answers a question: the console at 1440 and
// 390 px, and the terminal UI in tmux. A real agent on a temporary store, a scripted model, a fake CLI, made-up data.
// Usage: PLAYWRIGHT=<playwright/index.mjs> node capture.mjs <built checkout> <before|after> <output dir> [two-held]
// `two-held` holds two refunds and captures only the terminal, at 80x24: as it opens, then after Tab and G.
// `panel` does the same with a question answered while paused, then opens the agent panel (i, i), writes (m), and
// reads on with Escape, Tab and j until the second hash shows.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, label, out] = process.argv.slice(2, 5).map((arg, n) => (n === 1 ? arg : resolve(arg)));
const two = process.argv[5] === "two-held";
const panel = process.argv[5] === "panel";
const [taskA, taskB] = ["aaaa1111-1111-4111-8111-111111111111", "bbbb2222-2222-4222-8222-222222222222"];
const load = (path) => import(pathToFileURL(join(checkout, path)).href);
const { openMarketplaceAgent } = await load("dist/src/core/agent.js");
const { parseAgentSpec } = await load("dist/src/core/spec.js");
const { startConsole } = await load("dist/src/console.js");
const { createModels } = await load("node_modules/@earendil-works/pi-ai/dist/models.js");
const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await load("node_modules/@earendil-works/pi-ai/dist/providers/faux.js");
const { firefox } = await import(process.env.PLAYWRIGHT || "playwright");

const task = "11111111-1111-4111-8111-111111111111";
const hash = "0x" + "cd".repeat(32);
const token = "a".repeat(64);
const example = (name) => readFileSync(join(checkout, "examples/brisk-poster", name), "utf8");
const spec = { ...parseAgentSpec({ ...JSON.parse(example("agent.json")), instructions: example("INSTRUCTIONS.md") }), model: "faux:test" };
const faux = fauxProvider({ models: [{ id: "test" }] });
const models = createModels();
models.setProvider(faux.provider);
const dir = mkdtempSync(join(tmpdir(), "needs-you-"));
const agent = await openMarketplaceAgent({
  storePath: join(dir, "state.sqlite"), spec, models, recoverEveryMs: 60_000,
  runtime: { env: "staging", configPath: join(dir, "config.json") },
  command: async (_runtime, args) => {
    if (args[0] === "me") return { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } };
    if (args[0] === "platform") return { outcome: "ok", data: { config: { submission_fee: "3.00" } } };
    if (args[0] === "escrow") return { outcome: "uncertain", error: "server: receipt not seen", sentTx: args.at(-1) === taskA ? "0x" + "ab".repeat(32) : hash, sentStep: "execute" };
    return { outcome: "failed", error: "not part of this capture" };
  },
});
const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "demo", spec, agent }] });
const origin = "http://127.0.0.1:" + server.port;
const socket = "needs-you-" + process.pid;
const tmux = (...args) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...args], { encoding: "utf8" });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
let browser;
try {
  const first = two ? fauxToolCall("escrow_refund", { task_id: "22222222-2222-4222-8222-222222222222", attempt: 1 }) : fauxToolCall("ask_operator", { question: "The edit job is cancelled. Take the deposit back now?", options: "Yes | Wait" });
  const refunds = panel ? [first, fauxToolCall("escrow_refund", { task_id: taskA, attempt: 1 }), fauxToolCall("escrow_refund", { task_id: taskB, attempt: 1 })] : [first, fauxToolCall("escrow_refund", { task_id: task, attempt: 1 })];
  faux.setResponses([
    fauxAssistantMessage(refunds, { stopReason: "toolUse" }),
    fauxAssistantMessage("I asked you, and I started the refund."),
    fauxAssistantMessage("Thanks. I will check the refund later."),
  ]);
  const { id } = await agent.conversations.create({ requestId: "refund", text: "Get the deposit of the cancelled edit job back.", title: "Refund the cancelled edit job" });
  await agent.waitForIdle();
  if (panel) await agent.operator.setPaused(true);
  if (!two) await agent.conversations.answer(id, { requestId: "answer", text: "Yes" });
  await agent.waitForIdle();

  mkdirSync(out, { recursive: true });
  browser = await firefox.launch();
  for (const [device, width, height] of two || panel ? [] : [["desktop", 1440, 1000], ["phone", 390, 844]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    await page.goto(origin + "/agents/demo?c=" + id + "#token=" + token);
    await page.waitForFunction(() => document.body.innerText.includes("uncertain and never retried") || document.body.innerText.includes("This call may have sent"));
    await sleep(500);
    // The timeline follows its newest turn. The note's card is above it.
    await page.evaluate(() => [...document.querySelectorAll("div")].findLast((node) => !node.children.length && /^(A write in this|escrow_refund: )/.test(node.textContent)).scrollIntoView({ block: "center" }));
    await sleep(300);
    await page.screenshot({ path: join(out, "web-" + device + "-" + label + ".png") });
    await page.close();
  }

  const size = two || panel ? ["80", "24"] : ["140", "36"];
  tmux("new-session", "-d", "-s", "tui", "-x", size[0], "-y", size[1], "-c", checkout, "-e", "COLORTERM=truecolor", "node scripts/tui.mjs '" + origin + "/#token=" + token + "'");
  let shown = "";
  for (let n = 0; n < 120 && !/uncertain and never|This call may/.test(shown); n++) { await sleep(500); shown = tmux("capture-pane", "-p", "-t", "tui"); }
  await sleep(1500);
  const page = await browser.newPage({ viewport: { width: 1200, height: 700 } });
  const shoot = async (name) => {
    await page.setContent(html(tmux("capture-pane", "-e", "-p", "-t", "tui")));
    await page.locator("pre").screenshot({ path: join(out, name) });
  };
  if (panel) {
    const press = async (key) => { tmux("send-keys", "-t", "tui", key); await sleep(700); };
    for (const key of ["i", "i", "m"]) await press(key);
    await shoot("tui-80x24-panel-" + label + ".png");
    await press("Escape");
    await press("Tab");
    const second = () => tmux("capture-pane", "-p", "-t", "tui").includes("cdcdcdcdcdcdcdcdcdcd");
    for (let n = 0; n < 60 && !second(); n++) await press("j");
    await shoot("tui-80x24-panel-read-" + label + ".png");
  } else await shoot((two ? "tui-80x24-" : "tui-") + label + ".png");
  if (two) {
    tmux("send-keys", "-t", "tui", "Tab");
    await sleep(500);
    tmux("send-keys", "-t", "tui", "G");
    await sleep(1500);
    await shoot("tui-80x24-end-" + label + ".png");
  }
  console.log(label, (await agent.conversations.list()).find((row) => row.id === id).needs.text);
} finally {
  try { tmux("kill-server"); } catch { /* it never started */ }
  await browser?.close();
  await server.close();
  await agent.close();
}

// The pane's text with its colors, bold and reverse video, as one <pre>.
function html(ansi) {
  const escape = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const basic = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];
  const indexed = (n) => n < 16 ? basic[n] : n > 231 ? `rgb(${Array(3).fill((n - 232) * 10 + 8)})` : `rgb(${[36, 6, 1].map((step) => { const v = Math.floor((n - 16) / step) % 6; return v ? v * 40 + 55 : 0; })})`;
  let fg, bg, bold = false, reverse = false;
  const body = ansi.split(/(\x1b\[[0-9;:]*m)/).map((part) => {
    if (!part.startsWith("\x1b[")) {
      const [color, back] = reverse ? [bg ?? "#111111", fg ?? "#dddddd"] : [fg, bg];
      return `<span style="${color ? "color:" + color + ";" : ""}${back ? "background:" + back + ";" : ""}${bold ? "font-weight:bold" : ""}">${escape(part)}</span>`;
    }
    const codes = part.slice(2, -1).split(/[;:]/).map(Number);
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 38 || code === 48) {
        const color = codes[i + 1] === 2 ? `rgb(${codes.slice(i + 2, i + 5)})` : indexed(codes[i + 2]);
        i += codes[i + 1] === 2 ? 4 : 2;
        if (code === 38) fg = color; else bg = color;
      } else if (code === 0) { fg = bg = undefined; bold = reverse = false; }
      else if (code === 1) bold = true;
      else if (code === 22) bold = false;
      else if (code === 7) reverse = true;
      else if (code === 27) reverse = false;
      else if (code === 39) fg = undefined;
      else if (code === 49) bg = undefined;
      else if (code >= 30 && code <= 37) fg = basic[code - 30];
      else if (code >= 90 && code <= 97) fg = basic[code - 82];
      else if (code >= 40 && code <= 47) bg = basic[code - 40];
      else if (code >= 100 && code <= 107) bg = basic[code - 92];
    }
    return "";
  }).join("");
  return `<pre style="display:inline-block;margin:0;padding:12px;background:#111111;color:#dddddd;font:13px/1.25 'DejaVu Sans Mono',monospace">${body}</pre>`;
}

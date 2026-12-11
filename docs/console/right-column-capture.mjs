// Takes the starter#262 screenshots (docs/console/right-column-*.png) on the seeded store from test/seed-conversations.ts.
// The seeded timeline is short, so the script clones its turns in the page until it is taller than the window, then scrolls to the bottom.
// "before" serves src/console-page.ts at BEFORE_REF (default: the commit this change branched from).
//
//   PLAYWRIGHT=/scratch/pw/node_modules/playwright node --experimental-transform-types docs/console/right-column-capture.mjs
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(spec, ctx, next) {
    if (spec.endsWith(".js") && spec.startsWith(".") && ctx.parentURL?.startsWith("file:")) {
      const url = new URL(spec.slice(0, -3) + ".ts", ctx.parentURL);
      if (existsSync(fileURLToPath(url))) return next(url.href, ctx);
    }
    return next(spec, ctx);
  },
});
if (!process.env.PLAYWRIGHT) throw new Error("set PLAYWRIGHT to the playwright package folder");
const { firefox } = await import(pathToFileURL(join(process.env.PLAYWRIGHT, "index.mjs")).href);
const root = fileURLToPath(new URL("../../", import.meta.url));
const { seedConversations } = await import(pathToFileURL(join(root, "test/seed-conversations.ts")).href);
const { startConsole } = await import(pathToFileURL(join(root, "src/console.ts")).href);
const beforeRef = process.env.BEFORE_REF ?? "127e8d4";
const beforeFile = join(root, "src/console-page-before.capture.ts");
writeFileSync(beforeFile, execFileSync("git", ["show", `${beforeRef}:src/console-page.ts`], { cwd: root }));
let BEFORE;
try { ({ PAGE: BEFORE } = await import(pathToFileURL(beforeFile).href)); } finally { rmSync(beforeFile, { force: true }); }

const dir = mkdtempSync(join(tmpdir(), "right-column-capture-"));
const seed = await seedConversations({ dir });
const token = randomBytes(32).toString("hex");
const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "northline", spec: seed.spec, agent: seed.agent, host: seed.host }] });
const browser = await firefox.launch();
const { ids } = seed;

async function shoot(label, width, height, before, o = {}) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  if (before) await page.route((url) => url.pathname.startsWith("/agents/"), (route) => route.fulfill({ contentType: "text/html", body: BEFORE }));
  await page.goto(`http://127.0.0.1:${server.port}/agents/northline?c=${ids.crm}#token=${token}`);
  await page.waitForSelector("form.composer");
  await page.waitForTimeout(500);
  // Clone turns until the timeline column itself (main), not the conversation list, is three windows tall.
  await page.evaluate((h) => {
    const main = document.querySelector("main"), turns = document.querySelector(".turns") || main, turn = document.querySelector("article.turn");
    while (turn && main.getBoundingClientRect().height < h * 3) turns.appendChild(turn.cloneNode(true));
  }, height);
  if (o.settings) {
    await page.click('nav a:has-text("Settings")');
    await page.waitForSelector(".spent-today");
  }
  if (o.freeze) {
    await page.click('button[aria-label="Freeze spending"]');
    await page.waitForSelector('.frozen[role="alert"]');
  }
  // Scroll into the middle of the timeline, where the sticky composer is still in view.
  if (o.settings) await page.evaluate(() => window.scrollTo(0, 0));
  else await page.evaluate((top) => window.scrollTo(0, top ? 0 : document.querySelector("main").offsetTop + document.querySelector("main").getBoundingClientRect().height / 2), o.top);
  await page.waitForTimeout(300);
  const box = await page.evaluate(() => { const a = document.querySelector("aside"), c = document.querySelector("form.composer") || a, r = a.getBoundingClientRect(), k = c.getBoundingClientRect(); return { aside: [Math.round(r.top), Math.round(r.bottom)], composer: [Math.round(k.top), Math.round(k.bottom)], scrollY: Math.round(scrollY) }; });
  const file = join(root, "docs/console", `right-column-${before ? "before" : "after"}-${label}.png`);
  await page.screenshot({ path: file });
  console.log(before ? "before" : "after", label, JSON.stringify(box), file);
  await context.close();
}

try {
  for (const before of [true, false]) {
    await shoot("1440x900", 1440, 900, before);
    await shoot("1100w", 1100, 900, before);
  }
  await shoot("top-1440x900", 1440, 900, false, { top: true });
  await shoot("settings-1440x900", 1440, 900, false, { settings: true });
  await shoot("frozen-top-1440x900", 1440, 900, false, { top: true, freeze: true });
} finally {
  await browser.close();
  await server.close();
  await seed.close();
  rmSync(dir, { recursive: true, force: true });
}

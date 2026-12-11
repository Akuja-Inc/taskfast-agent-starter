// Takes the slice 7 console screenshots (docs/console/newconv-*.png) on the seeded store from
// test/seed-conversations.ts: real SQLite and Pi stores, the faux provider, a CLI stub and stub host facts.
// No TaskFast server is read and nothing is created on one.
//
// Run from the repository root, with Playwright and its Firefox installed in a scratch folder outside the checkout
// (`npm i playwright && npx playwright install firefox` there; Chromium screenshots hang on some hosts):
//   PLAYWRIGHT=/scratch/pw/node_modules/playwright node --experimental-transform-types docs/console/newconv-capture.mjs
// Set PLAYWRIGHT_BROWSERS_PATH as well if the install used one.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The sources import each other as ./x.js; run the .ts beside it.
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
// The page as it was before the conversation list (slice 5 head), served in place of today's for the "before" shot.
const beforeRef = process.env.BEFORE_REF ?? "47f1e13";
const beforeFile = join(root, "src/console-page-before.capture.ts");
writeFileSync(beforeFile, execFileSync("git", ["show", `${beforeRef}:src/console-page.ts`], { cwd: root }));
let BEFORE;
try { ({ PAGE: BEFORE } = await import(pathToFileURL(beforeFile).href)); } finally { rmSync(beforeFile, { force: true }); }

const dir = mkdtempSync(join(tmpdir(), "newconv-capture-"));
const seed = await seedConversations({ dir });
const token = randomBytes(32).toString("hex");
const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "northline", spec: seed.spec, agent: seed.agent, host: seed.host }] });
const browser = await firefox.launch();
const out = (name) => join(root, "docs/console", name);
const { ids } = seed;

async function shoot(name, c, o = {}) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  await context.addInitScript((theme) => { try { localStorage.setItem("tf-theme", theme); } catch {} }, o.dark ? "dark" : "light");
  const page = await context.newPage();
  if (o.before) await page.route((url) => url.pathname.startsWith("/agents/"), (route) => route.fulfill({ contentType: "text/html", body: BEFORE }));
  await page.goto(`http://127.0.0.1:${server.port}/agents/northline${c === undefined ? "" : `?c=${c}`}#token=${token}`);
  await page.waitForSelector(o.before ? "form.composer" : ".convhead h1");
  if (!o.before) await page.waitForSelector(".convs .row");
  if (o.then) await o.then(page);
  await page.waitForTimeout(700);
  await page.screenshot({ path: out(name), fullPage: true });
  console.log("wrote", out(name));
  await context.close();
}

try {
  await shoot("newconv-list.png", ids.crm);
  await shoot("newconv-list-dark.png", ids.crm, { dark: true });
  await shoot("newconv-search.png", ids.crm, {
    then: async (page) => {
      await page.fill('input[type="search"]', "CRM");
      await page.click('button.chip:has-text("Assigned")');
      await page.waitForFunction(() => document.querySelectorAll('.convs .row[data-focus^="conv:active:"]').length === 1);
    },
  });
  await shoot("newconv-new-chat.png", ids.chat);
  await shoot("newconv-job.png", ids.grant);
  await shoot("newconv-needs-you.png", ids.menu);
  // Before: the page at BEFORE_REF on the same seed. It shows only the earlier conversation (the root).
  await shoot("newconv-before.png", undefined, { before: true });
  const pause = await seed.backlog();
  await shoot("newconv-cap-queue.png", pause);
} finally {
  await browser.close();
  await server.close();
  await seed.close();
  rmSync(dir, { recursive: true, force: true });
}

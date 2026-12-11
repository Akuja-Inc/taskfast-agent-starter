import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
const dir = mkdtempSync(join(tmpdir(), "newconv-background-"));
const seed = await seedConversations({ dir });
const token = randomBytes(32).toString("hex");
const server = await startConsole({ port: 0, token, env: "staging", agents: () => [{ id: "northline", spec: seed.spec, agent: seed.agent, host: seed.host }] });
const browser = await firefox.launch();
const target = join(root, "docs/console/newconv-background.png");
try {
  const background = (await seed.agent.conversations.list()).find((row) => row.kind === "background");
  if (!background) throw new Error("the seed has no Background conversation");
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  await context.addInitScript(() => { try { localStorage.setItem("tf-theme", "light"); } catch {} });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.port}/agents/northline?c=${background.id}#token=${token}`);
  await page.waitForSelector(".convhead h1");
  await page.waitForSelector(".convs .row");
  await page.waitForTimeout(700);
  await page.screenshot({ path: target, fullPage: true });
  console.log("wrote", target);
} finally {
  await browser.close();
  await server.close();
  await seed.close();
  rmSync(dir, { recursive: true, force: true });
}

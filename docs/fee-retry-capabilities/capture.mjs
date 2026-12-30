// Captures the console skill page of a built checkout, desktop and phone, with stub data.
// Usage: node capture.mjs <built checkout> <before|after> <output dir>
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, label, out] = process.argv.slice(2);
const { PAGE } = await import(pathToFileURL(resolve(checkout, "dist/src/console-page.js")).href);
const chromium = process.env.TASKFAST_BROWSER || "google-chrome";

const skill = { name: "taskfast-agent", description: "TaskFast marketplace guidance.", enabled: true, files: [{ path: "SKILL.md", text: "---\nname: taskfast-agent\ndescription: TaskFast marketplace guidance.\n---\nStub skill text for this capture.\n" }] };
const view = { agentDir: "/fixture/agents/alpha", revision: "rev-1", activeRevision: "rev-1", skills: [skill], servers: [], credentials: [], presets: [], activeSkills: [skill], activeServers: [], credentialChanges: [], pending: false, apply: { state: "idle" } };
const roster = { env: "local", agents: [{ id: "alpha", state: "stopped", reason: "held", generation: 1 }] };

const server = createServer((req, res) => {
  if (req.url === "/") { res.setHeader("content-type", "text/html"); res.end(PAGE); return; }
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/agents") { res.end(JSON.stringify(roster)); return; }
  if (req.url === "/api/agents/alpha/capabilities") { res.end(JSON.stringify(view)); return; }
  res.writeHead(404); res.end("{}");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));

const profile = mkdtempSync(join(tmpdir(), "capture-"));
const child = spawn(chromium, ["--headless", "--no-sandbox", "--disable-dev-shm-usage", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank"], { stdio: ["ignore", "ignore", "pipe"] });
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const LIMIT = 15_000;
// Every wait on Chromium is bounded, so a hung or dead browser fails the run.
function bounded(promise, what) {
  let timer;
  const limit = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(what + ": no reply within " + LIMIT + " ms")), LIMIT); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

try {
  const endpoint = await new Promise((done, fail) => {
    let log = "";
    const timer = setTimeout(() => fail(new Error("Chromium did not start: " + log)), 30_000);
    child.stderr.on("data", (chunk) => {
      log += chunk;
      const match = /DevTools listening on ws:\/\/([^/]+)\//.exec(log);
      if (match) { clearTimeout(timer); done("http://" + match[1]); }
    });
    child.on("error", fail);
  });

  for (const [device, width, height, mobile] of [["desktop", 1440, 1000, false], ["phone", 390, 844, true]]) {
    const target = await (await fetch(endpoint + "/json/new?about:blank", { method: "PUT", signal: AbortSignal.timeout(LIMIT) })).json();
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const waiting = new Map();
    let nextId = 0;
    const lost = () => new Error("Chromium DevTools disconnected");
    await bounded(new Promise((done, fail) => {
      socket.onopen = done;
      socket.onerror = () => fail(lost());
      socket.onclose = () => {
        fail(lost());
        for (const pending of waiting.values()) pending.fail(lost());
        waiting.clear();
      };
    }), "DevTools socket open");
    socket.onmessage = (event) => {
      const packet = JSON.parse(event.data);
      waiting.get(packet.id)?.done(packet);
      waiting.delete(packet.id);
    };
    const protocol = async (method, params = {}) => {
      if (socket.readyState !== WebSocket.OPEN) throw new Error(method + ": " + lost().message);
      const id = ++nextId;
      const reply = new Promise((done, fail) => { waiting.set(id, { done, fail }); });
      socket.send(JSON.stringify({ id, method, params }));
      const packet = await bounded(reply, method);
      if (packet.error) throw new Error(method + ": " + JSON.stringify(packet.error));
      return packet.result;
    };
    const evaluate = async (expression) => (await protocol("Runtime.evaluate", { expression, returnByValue: true })).result.value;
    const until = async (expression) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (await evaluate(expression)) return;
        await sleep(50);
      }
      throw new Error("Never true: " + expression + "\n" + await evaluate("document.body.innerText"));
    };
    const click = (find) => evaluate(`(${find}).click()`);

    await protocol("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile });
    // Each page needs its own token link: a new tab has no session storage.
    await protocol("Page.navigate", { url: "http://127.0.0.1:" + server.address().port + "/#token=" + "a".repeat(64) });
    await until("[...document.querySelectorAll('button,a')].some(node => node.textContent === 'Capabilities')");
    await click("[...document.querySelectorAll('button,a')].find(node => node.textContent === 'Capabilities')");
    await until(`document.querySelector('[aria-label="Inspect skill taskfast-agent"]') !== null`);
    await click(`document.querySelector('[aria-label="Inspect skill taskfast-agent"]')`);
    await until("document.body.innerText.includes('Not available to the agent')");
    await sleep(500);
    const note = await evaluate("document.body.innerText.split('Not available to the agent: ')[1].split('.')[0]");
    console.log(label, device, "unavailable:", note);
    if (note.includes("signed fee recovery") !== (label === "before")) throw new Error("Wrong revision for " + label);
    const image = await protocol("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, "skill-" + device + "-" + label + ".png"), Buffer.from(image.data, "base64"));
    socket.close();
  }
} finally {
  child.kill();
  server.closeAllConnections();
  server.close();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
}

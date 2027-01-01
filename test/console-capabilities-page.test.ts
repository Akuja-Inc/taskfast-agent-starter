import { afterEach, describe, expect, it } from "vitest";
import { CapabilityError } from "../src/capabilities.js";
import { readCapabilityFolder } from "../src/console-capabilities-page.js";
import type { CapabilityPreset, CapabilityServer, CapabilityView } from "../src/capability-types.js";
import type { AgentRosterEntry } from "../src/console-lifecycle.js";
import { stubAgent, stubCapabilities, type CapabilityCall } from "./agent-stub.js";
import { browser as openBrowser, browserPath } from "./browser.js";
import { realConsoleWith, token } from "./console-real-host.js";

const text = "---\nname: research\ndescription: Read source material.\n---\n<img src=https://invalid.test/x onerror=alert(1)>\n";
const file = (path = "research/SKILL.md", content = text, size = Buffer.byteLength(content)) => ({
  name: path.split("/").at(-1)!, webkitRelativePath: path, size,
  arrayBuffer: async () => Uint8Array.from(Buffer.from(content)).buffer,
});

describe("skill directory validation", () => {
  it("preserves paths and inert source bytes", async () => {
    const result = await readCapabilityFolder([file(), file("research/reference/notes.txt", "plain text")]);
    expect(result).toEqual({ name: "research", description: "Read source material.", files: [{ path: "SKILL.md", text }, { path: "reference/notes.txt", text: "plain text" }] });
  });
  it.each([
    ["research/../SKILL.md", text, /unsafe/],
    ["research/.env", "credential", /unsafe/],
    ["research/a\\b.md", text, /unsafe/],
    ["research/a/b/c/d.md", text, /deeply nested/],
    ["research/run.sh", "exit 0", /only .md and .txt/],
    ["research/notes.txt", "notes", /SKILL.md: required/],
    ["other/SKILL.md", text, /name must match/],
    ["research/SKILL.md", "not metadata", /metadata/],
    ["research/SKILL.md", "---\nname: research\n---", /description/],
    ["SKILL.md", text, /browser did not supply a folder path/],
  ])("rejects %s with a file-specific reason", async (path, content, error) => {
    await expect(readCapabilityFolder([file(String(path), String(content))])).rejects.toThrow(error);
  });
  it("rejects duplicate paths, mixed folders, size limits and invalid UTF-8", async () => {
    await expect(readCapabilityFolder([file(), file()])).rejects.toThrow("duplicate path");
    await expect(readCapabilityFolder([file(), file("other/notes.txt")])).rejects.toThrow("one skill folder");
    await expect(readCapabilityFolder([file("research/SKILL.md", text, 256 * 1024 + 1)])).rejects.toThrow("256 KiB");
    await expect(readCapabilityFolder(Array.from({ length: 65 }, () => file()))).rejects.toThrow("1–64");
    await expect(readCapabilityFolder([{ ...file(), arrayBuffer: async () => new Uint8Array([255]).buffer }])).rejects.toThrow("UTF-8");
  });
});

// Optional real-browser coverage without a browser-test dependency in the host package.
// TASKFAST_BROWSER=/path/to/chromium bun run vitest run test/console-capabilities-page.test.ts
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function browser(url: string, ready = "document.querySelector('nav') !== null") {
  // The console may rewrite "/" to the stored agent's URL, so wait for ready rather than for url.
  const page = await openBrowser("about:blank", cleanup);
  await page.protocol("Page.navigate", { url });
  await page.until(ready);
  return page;
}

const stopped = (id: string): AgentRosterEntry => ({ id, state: "stopped", reason: "held", generation: 1 });
const commands = (...sent: [agent: string, action: string, status?: number][]) => sent.map(([agent, action, status = 200]) => ({ method: "POST", url: "/api/agents/" + agent + "/capabilities/" + action, status }));

const capabilityRead = (agent: string) => "/api/agents/" + agent + "/capabilities";
const sent = (calls: CapabilityCall[]) => calls.map(({ agent, action, body }) => [agent, action, body]);

async function capabilityConsole(views: Record<string, CapabilityView>, act?: Parameters<typeof stubCapabilities>[1], path = "/") {
  const { calls, capabilities } = stubCapabilities(views, act);
  const reads = new Set([path, "/api/agents", capabilityRead(Object.keys(views)[0]!)]);
  const host = await realConsoleWith({ roster: () => Object.keys(views).map(stopped), capabilities, reads });
  cleanup.push(host.close);
  return { host, calls, reads, page: await browser(host.url + path + "#token=" + token) };
}

it.skipIf(!browserPath)("authenticates a token link opened in an already-open Chromium tab", async () => {
  let reads = 0;
  const host = await realConsoleWith({ roster: () => { reads++; return []; }, reads: new Set(["/", "/api/agents"]) });
  cleanup.push(host.close);
  const page = await browser(host.url + "/", "document.querySelector('input[type=password]') !== null");
  expect(reads).toBe(0);
  await page.protocol('Page.navigate', { url: host.url + '/#token=' + token });
  await page.until("sessionStorage.getItem('token') === " + JSON.stringify(token) + " && location.hash === '' && document.querySelector('nav') !== null");
  await expect.poll(() => reads).toBeGreaterThan(0);
}, 30_000);

const initial = (id: string): CapabilityView => ({ agentDir: "/fixture/agents/" + id, revision: "rev-1", activeRevision: "rev-1", skills: [], servers: [], credentials: [], presets: [], activeSkills: [], activeServers: [], credentialChanges: [], pending: false, apply: { state: "idle" } });

it.skipIf(!browserPath)("exercises real browser consent, read approvals, apply status, stale edits and agent isolation", async () => {
  const views: Record<string, CapabilityView> = { alpha: initial("alpha"), beta: initial("beta") };
  let rejectSave = false, holdTest = false;
  let releaseTest: (() => void) | undefined;
  const { host, page, reads, calls: requests } = await capabilityConsole(views, async ({ action, body }, view) => {
    if (action === "server" && rejectSave) throw new CapabilityError("Configuration changed; review the current revision", 409);
    if (action === "test") view.test = { testId: "test-alpha", name: String(body.name), tools: [
      { name: "search", description: "<img src=x> Read source records.", inputSchema: { type: "object", properties: { q: { type: "string" } } }, hash: "read-hash", blocked: false, annotations: { readOnlyHint: true } },
      { name: "delete", description: "Delete a record.", inputSchema: { type: "object" }, hash: "write-hash", blocked: true },
    ] };
    if (action === "test" && holdTest) await new Promise<void>((resolve) => { releaseTest = resolve; });
    if (action === "stage-skill") { view.skills = [{ name: "research", description: "Read source material.", enabled: body.enabled === true, files: [{ path: "SKILL.md", text }] }]; view.pending = true; view.revision = "rev-import"; }
    if (action === "server") { view.pending = true; view.revision = "rev-2"; }
    if (action === "apply") view.apply = { state: "waiting", requestId: String(body.requestId) };
    if (action === "cancel") view.apply = { state: "cancelled", requestId: String(body.requestId) };
  });
  // All controls are operated through the shipped page, not a success-shaped fixture.
  await page.evaluate(`window.click = text => { const node = [...document.querySelectorAll('button,a')].find(node => node.textContent === text); if (!node) throw Error('Missing: '+text); node.click(); }; window.input = (label,value) => { const input = [...document.querySelectorAll('label')].find(node => node.firstChild.textContent === label)?.querySelector('input'); if (!input) throw Error('Missing field: '+label); input.value = value; input.dispatchEvent(new Event('input',{bubbles:true})); }; click('Capabilities');`);
  await page.until("document.body.innerText.includes('No skills installed')");
  expect(await page.evaluate("document.body.innerText.includes('Capabilities · alpha')")).toBe(true);
  await page.evaluate("click('Add MCP server'); input('Server name','sources'); input('Remote URL','https://sources.invalid/mcp'); click('Add credential binding'); input('HTTP header','Authorization'); input('Private binding name','SOURCE_TOKEN'); input('New credential value','synthetic-private-value'); click('Continue to test and review tools');");
  expect(await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Test connection').disabled")).toBe(true);
  expect(requests.filter((entry) => entry.action === "test")).toHaveLength(0);
  expect(await page.evaluate("document.body.innerText.includes('synthetic-private-value')")).toBe(false);
  expect(await page.evaluate("[...Object.values(sessionStorage),...Object.values(localStorage)].some(value=>value.includes('synthetic-private-value'))")).toBe(false);
  await page.evaluate("document.querySelector('.cap-check input').click(); click('Test connection');");
  await page.until("document.body.innerText.includes('Test passed; not active')");
  expect(await page.evaluate("document.querySelector('img') === null")).toBe(true);
  expect(await page.evaluate("[...document.querySelectorAll('fieldset .cap-check input')].every(input=>!input.checked)")).toBe(true);
  expect(await page.evaluate("document.body.innerText.includes('Unavailable: known write or unsafe tool')")).toBe(true);
  await page.evaluate("document.querySelector('fieldset .cap-check input').click(); click('Continue to review and save');");
  expect(await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Save and enable after apply').disabled")).toBe(false);
  await page.evaluate("click('Save and enable after apply');");
  await page.until("document.body.innerText.includes('Pending changes. The active configuration')");
  const saved = requests.find((entry) => entry.action === "server")!;
  expect(saved.agent).toBe("alpha");
  expect(saved.body).toMatchObject({ revision: "rev-1", testId: "test-alpha", approved: [{ name: "search", hash: "read-hash", read: true }], secrets: { SOURCE_TOKEN: "synthetic-private-value" } });
  await page.evaluate("click('Review changes');");
  expect(await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Apply when idle').disabled")).toBe(true);
  await page.evaluate("document.querySelector('.cap-detail .cap-check input').click(); click('Apply when idle');");
  await page.until("document.body.innerText.includes('Waiting for idle.')");
  expect(requests.find((entry) => entry.action === "apply")!.body.revision).toBe("rev-2");
  await page.evaluate("click('Cancel waiting apply');");
  await page.until("document.body.innerText.includes('Apply cancelled.')");
  // An apply poll must not rebuild a focused connection form or its selection.
  await page.evaluate("click('Back to capabilities'); click('Add MCP server'); input('Server name','unsaved'); input('Remote URL','https://changed.invalid'); window.focused = [...document.querySelectorAll('input')].find(n=>n.value==='unsaved'); focused.focus(); focused.setSelectionRange(1,4);");
  views.alpha!.apply = { state: "failed", requestId: "other", error: "Reopen refused. Actual active revision retained." };
  await page.until("document.body.innerText.includes('Apply failed.')");
  expect(await page.evaluate("document.activeElement===focused && focused.selectionStart===1 && focused.selectionEnd===4")).toBe(true);
  // Switching agents discards credentials and tests only after explicit navigation confirmation.
  reads.add(capabilityRead("beta"));
  await page.evaluate("window.confirm=()=>true; const selector=document.querySelector('select[aria-label=Agent]'); selector.value='beta'; selector.dispatchEvent(new Event('change',{bubbles:true}));");
  await page.until("document.body.innerText.includes('Capabilities · beta')");
  expect(await page.evaluate("document.body.innerText.includes('unsaved')")).toBe(false);
  await page.evaluate("click('Add MCP server'); input('Server name','beta-server'); input('Remote URL','https://beta.invalid'); click('Continue to test and review tools'); click('Continue to review and save');");
  expect(await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Save and enable after apply').disabled")).toBe(true);
  reads.delete(capabilityRead("alpha"));
  // A stale rejection must keep nonsecret fields, never claim that the save worked.
  rejectSave = true;
  await page.evaluate("click('Save disabled');");
  await page.until("document.body.innerText.includes('Configuration changed.')");
  expect(await page.evaluate("document.body.innerText.includes('Review and save')")).toBe(true);
  expect(requests.at(-1)?.agent).toBe("beta");
  // A late discovery result must not populate a different agent or a new editor session.
  rejectSave = false; holdTest = true;
  await page.evaluate("{ const send = window.fetch; window.fetch = async (...args) => { const response = await send(...args); if (String(args[0]).endsWith('/beta/capabilities/test')) { const read = response.json.bind(response); response.json = async () => { const data = await read(); window.lateReplyRead = true; return data; }; } return response; }; }");
  await page.evaluate("click('Back to capabilities'); click('Add MCP server'); input('Server name','beta-late'); input('Remote URL','https://beta.invalid/mcp'); click('Continue to test and review tools'); document.querySelector('.cap-check input').click(); click('Test connection');");
  await page.until("document.body.innerText.includes('Testing connection and discovering tools')");
  reads.add(capabilityRead("alpha"));
  await page.evaluate("{ const selector=document.querySelector('select[aria-label=Agent]'); selector.value='alpha'; selector.dispatchEvent(new Event('change',{bubbles:true})); }");
  await page.until("document.body.innerText.includes('Capabilities · alpha')");
  expect(requests.filter((entry) => entry.action === "test").at(-1)?.agent).toBe("beta");
  releaseTest!();
  await page.until("window.lateReplyRead === true");
  reads.delete(capabilityRead("beta"));
  expect(await page.evaluate("document.body.innerText.includes('Test passed; not active')")).toBe(false);
  await page.evaluate("click('Import folder'); const transfer=new DataTransfer(); const file=new File([" + JSON.stringify(text) + "],'SKILL.md',{type:'text/plain'}); Object.defineProperty(file,'webkitRelativePath',{value:'research/SKILL.md'}); transfer.items.add(file); const picker=document.querySelector('input[type=file]'); picker.files=transfer.files; picker.dispatchEvent(new Event('change',{bubbles:true}));");
  await page.until("document.body.innerText.includes('Folder validated locally.')");
  expect(await page.evaluate("document.querySelector('img')===null")).toBe(true);
  await page.evaluate("{ const transfer=new DataTransfer();const bad=new File(['not metadata'],'SKILL.md');Object.defineProperty(bad,'webkitRelativePath',{value:'research/SKILL.md'});transfer.items.add(bad);const picker=document.querySelector('input[type=file]');picker.files=transfer.files;picker.dispatchEvent(new Event('change',{bubbles:true})); }");
  await page.until("document.body.innerText.includes('must start with --- metadata')");
  expect(await page.evaluate("[...document.querySelectorAll('button')].some(node=>node.textContent==='Stage imported skill')")).toBe(false);
  await page.evaluate("{ const transfer=new DataTransfer();const corrected=new File([" + JSON.stringify(text) + "],'SKILL.md');Object.defineProperty(corrected,'webkitRelativePath',{value:'research/SKILL.md'});transfer.items.add(corrected);const picker=document.querySelector('input[type=file]');picker.files=transfer.files;picker.dispatchEvent(new Event('change',{bubbles:true})); }");
  await page.until("document.body.innerText.includes('Folder validated locally.')");
  await page.evaluate("click('Stage imported skill');");
  await page.until("document.querySelector('[data-cap-name=research]')!==null");
  expect(requests.filter((entry) => entry.action === "stage-skill").at(-1)).toMatchObject({ agent: "alpha", body: { files: [{ path: "research/SKILL.md", text }], replace: false, enabled: true } });
  await page.protocol("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  expect(await page.evaluate("document.documentElement.scrollWidth<=window.innerWidth")).toBe(true);
  expect(await page.evaluate("getComputedStyle(document.querySelector('.cap-columns')).gridTemplateColumns.split(' ').length")).toBe(1);
  await page.evaluate("click('Inspect');");
  expect(await page.evaluate("document.querySelector('.cap-detail')!==null && document.querySelector('dialog')===null")).toBe(true);
  await page.evaluate("click('Back to capabilities'); click('Add MCP server'); input('Server name','local-sources'); const type=document.querySelector('.cap-detail select'); type.value='local'; type.dispatchEvent(new Event('change',{bubbles:true})); input('Installed executable (absolute path)','/usr/bin/fixture-reader'); click('Add argument'); input('Argument 1','--source'); click('Add argument'); input('Argument 2','notes with spaces'); input('Working directory (relative to this agent folder)','references'); click('Continue to test and review tools');");
  expect(await page.evaluate("document.body.innerText.includes('/usr/bin/fixture-reader') && document.body.innerText.includes('notes with spaces') && document.body.innerText.includes('/fixture/agents/alpha/references')")).toBe(true);
  expect(await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Test connection').disabled")).toBe(true);
  expect(await page.evaluate("document.documentElement.scrollWidth<=window.innerWidth")).toBe(true);
  // Real revisions are SHA-256 tokens, not the short fixture labels above.
  views.alpha!.activeRevision = "a".repeat(64); views.alpha!.revision = "b".repeat(64);
  await page.until("document.querySelector('.cap-pending').textContent.includes('a'.repeat(64))");
  expect(await page.evaluate("document.documentElement.scrollWidth<=window.innerWidth")).toBe(true);
  const sources = { name: "sources", config: { url: "https://sources.invalid/mcp", headers: { Authorization: "SOURCE_TOKEN" } }, secrets: { SOURCE_TOKEN: "synthetic-private-value" } };
  expect(sent(requests)).toEqual([
    ["alpha", "test", { revision: "rev-1", ...sources, consent: true }],
    ["alpha", "server", { revision: "rev-1", ...sources, enabled: true, testId: "test-alpha", approved: [{ name: "search", hash: "read-hash", read: true }] }],
    ["alpha", "apply", { revision: "rev-2", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) }],
    ["alpha", "cancel", { revision: "rev-2", requestId: requests[2]!.body.requestId }],
    ["beta", "server", { revision: "rev-1", name: "beta-server", config: { url: "https://beta.invalid", headers: {} }, secrets: {}, enabled: false, approved: [] }],
    ["beta", "test", { revision: "rev-1", name: "beta-late", config: { url: "https://beta.invalid/mcp", headers: {} }, secrets: {}, consent: true }],
    ["alpha", "stage-skill", { revision: "rev-2", files: [{ path: "research/SKILL.md", text }], replace: false, enabled: true }],
  ]);
  expect(requests.filter((entry) => entry.body.revision !== entry.shown)).toEqual([]);
  await host.expectRequests(...commands(["alpha", "test"], ["alpha", "server"], ["alpha", "apply"], ["alpha", "cancel"], ["beta", "server", 409], ["beta", "test"], ["alpha", "stage-skill"]));
}, 60_000);

it.skipIf(!browserPath)("previews exact CLI bundles, reviews item and credential deltas, discards individual changes and disables without testing", async () => {
  const taskfast = { name: "taskfast-agent", description: "TaskFast marketplace guidance.", enabled: true, files: [{ path: "SKILL.md", text: "---\nname: taskfast-agent\ndescription: TaskFast marketplace guidance.\n---\nNew CLI text <img src=https://invalid.test/image>" }], provenance: { source: "taskfast-cli", version: "0.23.0", files: { "SKILL.md": "new-file-hash" } } };
  const ownerCopy = { ...structuredClone(taskfast), enabled: false, files: [{ path: "SKILL.md", text: "Owner-edited CLI instructions" }], modifiedFiles: ["SKILL.md"], provenance: { ...taskfast.provenance, version: "0.22.0" } };
  const removedSkill = { name: "research", description: "Read source material.", enabled: true, files: [{ path: "SKILL.md", text }] };
  const oldServer = { name: "catalog", config: { url: "https://catalog.invalid/mcp", headers: { Authorization: "OLD_TOKEN" } }, enabled: true, credentials: ["OLD_TOKEN"], approved: [{ name: "read", hash: "old-read-hash" }, { name: "gone", hash: "removed-tool-hash" }] };
  const nextServer = { ...structuredClone(oldServer), config: { url: "https://catalog.invalid/mcp", headers: { Authorization: "ROTATE_TOKEN" } }, credentials: ["ROTATE_TOKEN"], approved: [{ name: "read", hash: "new-read-hash" }, { name: "new", hash: "added-tool-hash" }] };
  const views: Record<string, CapabilityView> = { alpha: initial("alpha"), beta: { ...initial("beta"), pending: true, activeSkills: [ownerCopy, removedSkill], skills: [structuredClone(ownerCopy)], activeServers: [oldServer], servers: [nextServer], credentials: ["NEW_TOKEN", "ROTATE_TOKEN"], credentialChanges: [{ name: "NEW_TOKEN", change: "added" }, { name: "ROTATE_TOKEN", change: "replaced" }, { name: "OLD_TOKEN", change: "removed" }], connections: [{ name: "catalog", state: "connected" }] } };
  let serial = 0, rejectImport = false;
  const { host, page, reads, calls: requests } = await capabilityConsole(views, ({ agent: id, action, body }, view) => {
    if (action === "preview-taskfast") view.skillPreview = { previewId: "preview-" + id + "-" + serial, skill: structuredClone(taskfast) };
    else if (action === "taskfast-skill") {
      view.skills = [...view.skills.filter((skill) => skill.name !== "taskfast-agent"), { ...structuredClone(view.skillPreview!.skill), enabled: body.enabled === true }];
      view.pending = true; view.revision = "staged-" + ++serial;
    } else if (action === "discard-item") {
      const name = String(body.name);
      if (body.kind === "server" && view.credentialChanges.some((item) => item.name === "OLD_TOKEN" && item.change === "removed")) throw new CapabilityError("catalog: restore credential OLD_TOKEN before discarding this connection change");
      if (body.kind === "skill") view.skills = [...view.skills.filter((skill) => skill.name !== name), ...view.activeSkills.filter((skill) => skill.name === name).map((skill) => structuredClone(skill))];
      if (body.kind === "server") view.servers = view.activeServers.map((entry) => structuredClone(entry));
      if (body.kind === "credential") { view.credentialChanges = view.credentialChanges.filter((item) => item.name !== name); if (name === "OLD_TOKEN") view.credentials.push(name); }
      view.revision = "discarded-" + ++serial;
      view.pending = id === "beta" || !!view.skills.length;
    } else if (action === "server") {
      view.servers = view.servers.map((entry) => entry.name === body.name ? { ...entry, enabled: false, approved: [] } : entry);
      view.revision = "disabled-" + ++serial;
    } else if (action === "stage-skill" && rejectImport) throw new CapabilityError("research/reference/notes.txt: destination path is unsafe");
    else throw new Error("unexpected capability command " + action);
  });
  await page.evaluate(`window.confirm=()=>true; window.click = text => { const node = [...document.querySelectorAll('button,a')].find(node=>node.textContent===text); if(!node)throw Error('Missing: '+text); node.click(); }; window.byLabel = name => { const node=[...document.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')===name); if(!node)throw Error('Missing label: '+name); node.click(); }; window.switchAgent=id=>{const selector=document.querySelector('select[aria-label=Agent]');selector.value=id;selector.dispatchEvent(new Event('change',{bubbles:true}));}; click('Capabilities');`);
  await page.until("document.body.innerText.includes('No skills installed')");
  await page.evaluate("click('Add TaskFast skill');");
  await page.until("document.body.innerText.includes('Preview ready.')");
  expect(views.alpha!.pending).toBe(false);
  expect(requests.filter((entry) => entry.action === "taskfast-skill")).toHaveLength(0);
  expect(await page.evaluate("document.body.innerText.includes('0.23.0') && document.querySelector('img')===null")).toBe(true);
  const firstPreview = views.alpha!.skillPreview!.previewId;
  await page.evaluate("click('Add and enable after apply');");
  await page.until("document.querySelector('[data-cap-name=taskfast-agent]')!==null");
  expect(requests.find((entry) => entry.action === "taskfast-skill")!.body).toEqual({ revision: "rev-1", previewId: firstPreview, replace: false, enabled: true });
  await page.evaluate("click('Review changes'); byLabel('Discard skill change taskfast-agent');");
  await page.until("document.body.innerText.includes('No skills before or after apply.')");
  expect(requests.at(-1)).toMatchObject({ agent: "alpha", action: "discard-item", body: { kind: "skill", name: "taskfast-agent", revision: "staged-1" } });
  await page.evaluate("click('Back to capabilities'); click('Add TaskFast skill');");
  await page.until("document.body.innerText.includes('Preview ready.')");
  await page.evaluate("click('Add disabled');");
  await page.until("document.querySelector('[data-cap-name=taskfast-agent]')!==null");
  expect(requests.filter((entry) => entry.action === "taskfast-skill").at(-1)!.body).toEqual({ revision: "discarded-2", previewId: "preview-alpha-2", replace: false, enabled: false });
  reads.add(capabilityRead("beta"));
  await page.evaluate("switchAgent('beta');");
  await page.until("document.body.innerText.includes('Capabilities · beta') && document.querySelector('[data-cap-name=catalog]')!==null");
  reads.delete(capabilityRead("alpha"));
  expect(await page.evaluate("document.querySelector('.cap-health').textContent")).toBe("Connection: Connected");
  views.beta!.connections = [{ name: "catalog", state: "disconnected" }];
  await page.until("document.querySelector('.cap-health').textContent==='Connection: Disconnected'");
  expect(await page.evaluate("document.querySelector('[data-cap-name=catalog]').innerText.includes('2 approved tools') && document.querySelector('[data-cap-name=catalog]').innerText.includes('No result in this host session')")).toBe(true);
  await page.evaluate("click('Review TaskFast replacement');");
  await page.until("document.body.innerText.includes('Preview ready.')");
  expect(await page.evaluate("document.body.innerText.includes('Owner edits detected: SKILL.md') && document.body.innerText.includes('0.22.0') && document.body.innerText.includes('0.23.0')")).toBe(true);
  expect(await page.evaluate("[...document.querySelectorAll('button')].find(node=>node.textContent==='Stage explicit replacement').disabled")).toBe(true);
  expect(await page.evaluate("[...document.querySelectorAll('.cap-check')].find(node=>node.innerText.includes('Enable after apply')).querySelector('input').checked")).toBe(false);
  await page.evaluate("document.querySelector('.cap-check input').click(); click('Stage explicit replacement');");
  await page.until("document.querySelector('[data-cap-name=taskfast-agent]')!==null");
  expect(requests.filter((entry) => entry.action === "taskfast-skill").at(-1)).toMatchObject({ agent: "beta", body: { previewId: "preview-beta-3", replace: true, enabled: false, revision: "rev-1" } });
  await page.evaluate("click('Review changes');");
  expect(await page.evaluate("document.querySelector('[data-review-name=research]').innerText.includes('Removed')")).toBe(true);
  expect(await page.evaluate("document.querySelector('[data-review-name=catalog]').innerText.includes('old-read-hash') && document.querySelector('[data-review-name=catalog]').innerText.includes('new-read-hash') && document.querySelector('[data-review-name=catalog]').innerText.includes('removed-tool-hash') && document.querySelector('[data-review-name=catalog]').innerText.includes('added-tool-hash')")).toBe(true);
  expect(await page.evaluate("document.querySelector('[data-review-name=NEW_TOKEN]').innerText.includes('Added') && document.querySelector('[data-review-name=ROTATE_TOKEN]').innerText.includes('Replaced') && document.querySelector('[data-review-name=OLD_TOKEN]').innerText.includes('Removed')")).toBe(true);
  await page.evaluate("byLabel('Discard server change catalog');");
  await page.until("document.body.innerText.includes('restore credential OLD_TOKEN before discarding')");
  expect(views.beta!.servers[0]!.config).toEqual(nextServer.config);
  await page.evaluate("byLabel('Edit credential NEW_TOKEN');");
  expect(await page.evaluate("document.body.innerText.includes('replace or use it, add a named credential binding on a server')")).toBe(true);
  await page.evaluate("click('Back to capabilities'); click('Review changes'); byLabel('Discard credential change OLD_TOKEN');");
  await page.until("document.querySelector('[data-review-name=OLD_TOKEN]')===null");
  await page.evaluate("byLabel('Discard server change catalog');");
  await page.until("document.querySelector('[data-review-name=catalog]').innerText.includes('old-read-hash') && !document.querySelector('[data-review-name=catalog]').innerText.includes('new-read-hash')");
  await page.evaluate("byLabel('Discard skill change research');");
  await page.until("document.querySelector('[data-review-name=research]').innerText.includes('Enabled → After apply: Enabled')");
  await page.evaluate("byLabel('Edit server catalog'); click('Stage disable without editing');");
  await page.until("document.querySelector('[data-cap-name=catalog]')!==null");
  const disabled = requests.filter((entry) => entry.action === "server").at(-1)!;
  expect(disabled.body).toMatchObject({ name: "catalog", enabled: false, approved: [], secrets: {} });
  expect(disabled.body).not.toHaveProperty("testId");
  expect(requests.filter((entry) => entry.action === "test")).toHaveLength(0);
  rejectImport = true;
  await page.evaluate("click('Import folder'); const upload=new DataTransfer();const imported=new File([" + JSON.stringify(text) + "],'SKILL.md');Object.defineProperty(imported,'webkitRelativePath',{value:'research/SKILL.md'});upload.items.add(imported);const picker=document.querySelector('input[type=file]');picker.files=upload.files;picker.dispatchEvent(new Event('change',{bubbles:true}));");
  await page.until("document.body.innerText.includes('Folder validated locally.')");
  // This name already exists after discarding its removal, so replacement must be explicit.
  await page.evaluate("document.querySelector('.cap-check input').click(); click('Stage explicit replacement');");
  await page.until("document.body.innerText.includes('research/reference/notes.txt: destination path is unsafe')");
  expect(await page.evaluate("document.querySelector('input[type=file]').getAttribute('aria-invalid')==='true' && document.querySelector('input[type=file]').getAttribute('aria-describedby')==='capability-field-error'")).toBe(true);
  const research = { files: [{ path: "research/SKILL.md", text }], replace: true, enabled: true };
  expect(sent(requests)).toEqual([
    ["alpha", "preview-taskfast", { revision: "rev-1" }],
    ["alpha", "taskfast-skill", { revision: "rev-1", previewId: "preview-alpha-0", replace: false, enabled: true }],
    ["alpha", "discard-item", { revision: "staged-1", kind: "skill", name: "taskfast-agent" }],
    ["alpha", "preview-taskfast", { revision: "discarded-2" }],
    ["alpha", "taskfast-skill", { revision: "discarded-2", previewId: "preview-alpha-2", replace: false, enabled: false }],
    ["beta", "preview-taskfast", { revision: "rev-1" }],
    ["beta", "taskfast-skill", { revision: "rev-1", previewId: "preview-beta-3", replace: true, enabled: false }],
    ["beta", "discard-item", { revision: "staged-4", kind: "server", name: "catalog" }],
    ["beta", "discard-item", { revision: "staged-4", kind: "credential", name: "OLD_TOKEN" }],
    ["beta", "discard-item", { revision: "discarded-5", kind: "server", name: "catalog" }],
    ["beta", "discard-item", { revision: "discarded-6", kind: "skill", name: "research" }],
    ["beta", "server", { revision: "discarded-7", name: "catalog", config: oldServer.config, secrets: {}, enabled: false, approved: [] }],
    ["beta", "stage-skill", { revision: "disabled-8", ...research }],
  ]);
  expect(requests.filter((entry) => entry.body.revision !== entry.shown)).toEqual([]);
  await host.expectRequests(...commands(
    ["alpha", "preview-taskfast"], ["alpha", "taskfast-skill"], ["alpha", "discard-item"], ["alpha", "preview-taskfast"], ["alpha", "taskfast-skill"],
    ["beta", "preview-taskfast"], ["beta", "taskfast-skill"], ["beta", "discard-item", 400], ["beta", "discard-item"], ["beta", "discard-item"], ["beta", "discard-item"], ["beta", "server"], ["beta", "stage-skill", 400],
  ));
}, 60_000);

it.skipIf(!browserPath)("keeps an open Capabilities tab from offering changes while the roster is invalid, and restores its draft after a valid roster", async () => {
  const view: CapabilityView = { ...initial("alpha"), pending: true };
  let valid = true;
  const { calls: writes, capabilities } = stubCapabilities({ alpha: view });
  const spec = { role: "poster" as const, model: "faux:test", instructions: "You are Demo.", dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: "patient" as const } };
  const reads = new Set(["/", "/api/agents", "/api/agents/alpha", "/api/agents/alpha/stream", "/api/agents/alpha/conversations?section=active", capabilityRead("alpha")]);
  const host = await realConsoleWith({ roster: () => [valid ? { id: "alpha", state: "ready", generation: 1 } : { id: "alpha", state: "ready" } as AgentRosterEntry], capabilities, reads }, { id: "alpha", spec, agent: stubAgent() });
  cleanup.push(host.close);
  const page = await browser(host.url + "/#token=" + token);
  const click = "window.click=text=>{const node=[...document.querySelectorAll('button,a')].find(node=>node.textContent===text);if(!node)throw Error('Missing: '+text);node.click();};";
  await page.evaluate(click + "click('Capabilities');");
  await page.until("document.body.innerText.includes('Discard pending changes')");
  await page.evaluate("click('Add MCP server');");
  await page.until("document.querySelector('input:not([type=checkbox])') !== null");
  await page.evaluate("const input=document.querySelector('input:not([type=checkbox])'); input.value='draft-server'; input.dispatchEvent(new Event('input',{bubbles:true}));");
  valid = false;
  await page.until("document.body.innerText.includes('Invalid agent')");
  expect(await page.evaluate("[...document.querySelectorAll('button')].some(node=>node.textContent==='Discard pending changes' || node.textContent==='Add and enable after apply')")).toBe(false);
  expect(await page.evaluate("document.querySelector('#capabilities-root') === null")).toBe(true);
  expect(writes).toEqual([]);
  valid = true;
  await page.until("document.querySelector('#capabilities-root') !== null");
  expect(await page.evaluate("[...document.querySelectorAll('input')].some(node=>node.value==='draft-server')")).toBe(true);
  expect(writes).toEqual([]);
}, 40_000);

it.skipIf(!browserPath)("keeps stopped-agent removals reviewable after reload and restores individual saved items without claiming activation", async () => {
  const savedSkill = { name: "research", description: "Read source material.", enabled: true, files: [{ path: "SKILL.md", text }] };
  const savedServer = { name: "archive", config: { url: "https://archive.invalid/mcp" }, enabled: true, credentials: [], approved: [{ name: "lookup", hash: "saved-lookup-hash" }] };
  const view: CapabilityView = { ...initial("stopped"), activeRevision: null, savedSkills: [savedSkill], savedServers: [savedServer], skills: [structuredClone(savedSkill)], servers: [structuredClone(savedServer)] };
  let revision = 1;
  const { host, page, reads, calls: requests } = await capabilityConsole({ stopped: view }, ({ action, body }) => {
    if (action === "skill" && body.operation === "remove") view.skills = [];
    else if (action === "remove-server") view.servers = [];
    else if (action === "discard-item" && body.kind === "skill") view.skills = structuredClone(view.savedSkills!);
    else if (action === "discard-item" && body.kind === "server") view.servers = structuredClone(view.savedServers!);
    else throw new Error("unexpected capability command " + action);
    view.revision = "rev-" + ++revision;
    view.pending = !view.skills.length || !view.servers.length;
  });
  const helpers = `window.confirm=()=>true;window.click=text=>{const node=[...document.querySelectorAll('button,a')].find(node=>node.textContent===text);if(!node)throw Error('Missing: '+text);node.click();};window.byLabel=name=>{const node=[...document.querySelectorAll('button')].find(node=>node.getAttribute('aria-label')===name);if(!node)throw Error('Missing label: '+name);node.click();};`;
  await page.evaluate(helpers + "click('Capabilities');");
  await page.until("document.querySelector('[data-cap-name=research]')!==null");
  expect(await page.evaluate("document.querySelector('[data-cap-name=research]').innerText.includes('Active now: Not loaded') && document.querySelector('[data-cap-name=research]').innerText.includes('Saved on disk: Enabled')")).toBe(true);
  await page.evaluate("click('Inspect'); click('Stage removal');");
  await page.until("document.body.innerText.includes('Skill research: Saved on disk → Removed after apply')");
  await page.evaluate("click('Manage'); click('Stage server removal');");
  await page.until("document.body.innerText.includes('Server archive: Saved on disk → Removed after apply')");
  expect(view.activeSkills).toEqual([]); expect(view.activeServers).toEqual([]); expect(view.activeRevision).toBeNull();
  // Wait for the new document, not the old nav that can survive briefly after Page.reload returns.
  await page.evaluate("window.capabilityReloadMarker=true");
  reads.add("/agents/stopped?tab=capabilities");
  await page.protocol("Page.reload", {});
  await page.until("window.capabilityReloadMarker!==true && document.querySelector('nav')!==null");
  await page.evaluate(helpers + "click('Capabilities');");
  await page.until("document.body.innerText.includes('Pending removal')");
  await page.evaluate("click('Review changes');");
  expect(await page.evaluate("document.querySelector('[data-review-name=research]').innerText.includes('Active now: Not loaded') && document.querySelector('[data-review-name=research]').innerText.includes('Saved on disk: Enabled → After apply: Removed')")).toBe(true);
  expect(await page.evaluate("document.querySelector('[data-review-name=archive]').innerText.includes('Saved hash: saved-lookup-hash') && document.querySelector('[data-review-name=archive]').innerText.includes('Runtime-active hash: none')")).toBe(true);
  await page.evaluate("byLabel('Edit skill research');");
  expect(await page.evaluate("document.body.innerText.includes('Removal staged.') && document.querySelector('.cap-preview').textContent.includes('name: research')")).toBe(true);
  await page.evaluate("click('Back to capabilities');click('Review changes');byLabel('Edit server archive');");
  expect(await page.evaluate("[...document.querySelectorAll('input')].some(node=>node.value==='https://archive.invalid/mcp') && document.body.innerText.includes('Connection: Not active')")).toBe(true);
  await page.evaluate("click('Back to capabilities');click('Review changes');byLabel('Discard skill change research');");
  await page.until("document.querySelector('[data-review-name=research]').innerText.includes('Saved on disk: Enabled → After apply: Enabled')");
  expect(await page.evaluate("document.querySelector('[aria-label=\"Discard skill change research\"]')===null && document.querySelector('[aria-label=\"Discard server change archive\"]')!==null")).toBe(true);
  await page.evaluate("click('Back to capabilities');click('Timeline');click('Capabilities');click('Review changes');byLabel('Discard server change archive');");
  await page.until("document.body.innerText.includes('No pending changes.')");
  expect(requests.filter((entry) => entry.action === "discard-item").map((entry) => entry.body)).toEqual([{ revision: "rev-3", kind: "skill", name: "research" }, { revision: "rev-4", kind: "server", name: "archive" }]);
  expect(await page.evaluate("document.querySelector('[data-review-name=archive]').innerText.includes('Active now: Not loaded') && document.querySelector('[data-review-name=archive]').innerText.includes('Saved hash: saved-lookup-hash') && document.querySelector('[data-review-name=archive]').innerText.includes('After apply hash: saved-lookup-hash')")).toBe(true);
  expect(view.activeRevision).toBeNull();
  expect(sent(requests)).toEqual([
    ["stopped", "skill", { revision: "rev-1", name: "research", operation: "remove" }],
    ["stopped", "remove-server", { revision: "rev-2", name: "archive" }],
    ["stopped", "discard-item", { revision: "rev-3", kind: "skill", name: "research" }],
    ["stopped", "discard-item", { revision: "rev-4", kind: "server", name: "archive" }],
  ]);
  expect(requests.filter((entry) => entry.body.revision !== entry.shown)).toEqual([]);
  await host.expectRequests(...commands(["stopped", "skill"], ["stopped", "remove-server"], ["stopped", "discard-item"], ["stopped", "discard-item"]));
}, 60_000);

const imagePreset: CapabilityPreset = { name: "images", config: { command: "/kit/scripts/image-mcp.mjs", args: [], cwd: ".", env: { CLOUDFLARE_ACCOUNT_ID: "CLOUDFLARE_ACCOUNT_ID", CLOUDFLARE_API_TOKEN: "CLOUDFLARE_API_TOKEN" } } };
const customImages: CapabilityServer = { name: "images", config: { url: "https://custom.invalid/mcp" }, enabled: true, approved: [], credentials: [] };
const presetConsole = async (view: CapabilityView, path?: string) => (await capabilityConsole({ alpha: view }, undefined, path)).page;
const openCapabilities = (page: Awaited<ReturnType<typeof presetConsole>>) => page.evaluate("[...document.querySelectorAll('button,a')].find(n=>n.textContent==='Capabilities')?.click()");
const hasPresetButton = "[...document.querySelectorAll('button')].some(n=>n.textContent==='Add image generation (Cloudflare Workers AI)')";

it.skipIf(!browserPath)("hides the image preset while a saved server named images has a staged removal", async () => {
  const page = await presetConsole({ ...initial("alpha"), presets: [imagePreset], servers: [], savedServers: [customImages], activeServers: [customImages], pending: true });
  await openCapabilities(page);
  await page.until("document.body.innerText.includes('MCP servers')");
  expect(await page.evaluate(hasPresetButton)).toBe(false);
}, 30_000);

it.skipIf(!browserPath)("keeps the old address of a removed server named images unavailable", async () => {
  const page = await presetConsole({ ...initial("alpha"), presets: [imagePreset] }, "/agents/alpha?tab=capabilities&screen=server&item=images");
  await page.until("document.body.innerText.includes('Destination unavailable')");
  expect(await page.evaluate(hasPresetButton)).toBe(false);
}, 30_000);

it.skipIf(!browserPath)("opens the image preset prefilled with empty masked values and the name note", async () => {
  const view: CapabilityView = initial("alpha");
  const { page, reads } = await capabilityConsole({ alpha: view });
  await openCapabilities(page);
  await page.until("document.body.innerText.includes('No skills installed')");
  await page.screenshot("overview-before");
  view.presets = [imagePreset];
  reads.add("/agents/alpha?tab=capabilities");
  await page.reload();
  await page.evaluate("[...document.querySelectorAll('button,a')].find(n=>n.textContent==='Capabilities')?.click()");
  await page.until("[...document.querySelectorAll('button')].some(n=>n.textContent==='Add image generation (Cloudflare Workers AI)')");
  await page.screenshot("overview-after");
  await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Add image generation (Cloudflare Workers AI)').click()");
  const field = (label: string) => `[...document.querySelectorAll('label')].find(n=>n.firstChild.textContent===${JSON.stringify(label)}).querySelector('input').value`;
  expect(await page.evaluate(field("Server name"))).toBe("images");
  expect(await page.evaluate(field("Installed executable (absolute path)"))).toBe("/kit/scripts/image-mcp.mjs");
  expect(await page.evaluate("[...document.querySelectorAll('label')].filter(n=>n.firstChild.textContent==='Private binding name').map(n=>n.querySelector('input').value).join()")).toBe("CLOUDFLARE_ACCOUNT_ID,CLOUDFLARE_API_TOKEN")
  expect(await page.evaluate("[...document.querySelectorAll('input[type=password]')].length")).toBe(2);
  expect(await page.evaluate("[...document.querySelectorAll('input[type=password]')].every(n=>n.value==='')")).toBe(true);
  await page.screenshot("preset-editor");
  expect(await page.path()).toBe("/agents/alpha?tab=capabilities&screen=preset&item=images");
  await page.evaluate("history.back()");
  await page.until("document.body.innerText.includes('No skills installed')");
  await page.evaluate("history.forward()");
  await page.until("document.body.innerText.includes('Keep the name')");
  expect(await page.evaluate(field("Server name"))).toBe("images");
  expect(await page.evaluate(field("Installed executable (absolute path)"))).toBe("/kit/scripts/image-mcp.mjs");
  expect(await page.evaluate("[...document.querySelectorAll('input[type=password]')].length")).toBe(2);
  expect(await page.evaluate("document.body.innerText.includes('Keep the name `images` so skills can find this tool.')")).toBe(true);
}, 30_000);

it.skipIf(!browserPath)("draws the capability controls when the host response has no presets field", async () => {
  const { presets: _omitted, ...older } = initial("alpha");
  const page = await presetConsole(older as CapabilityView);
  await openCapabilities(page);
  await page.until("document.body.innerText.includes('No skills installed')");
  expect(await page.evaluate("[...document.querySelectorAll('button')].some(n=>n.textContent==='Add MCP server')")).toBe(true);
  expect(await page.evaluate(hasPresetButton)).toBe(false);
}, 30_000);

it.skipIf(!browserPath)("restarts a preset link at step 0 of the same preset, prefilled", async () => {
  const page = await presetConsole({ ...initial("alpha"), presets: [imagePreset] }, "/agents/alpha?tab=capabilities&screen=preset&item=images&step=1");
  await page.until("document.body.innerText.includes('Destination unavailable')");
  await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Start new connection').click()");
  await page.until("document.body.innerText.includes('Keep the name')");
  const field = (label: string) => `[...document.querySelectorAll('label')].find(n=>n.firstChild.textContent===${JSON.stringify(label)}).querySelector('input').value`;
  expect(await page.evaluate(field("Server name"))).toBe("images");
  expect(await page.evaluate(field("Installed executable (absolute path)"))).toBe("/kit/scripts/image-mcp.mjs");
  expect(await page.path()).toBe("/agents/alpha?tab=capabilities&screen=preset&item=images");
}, 30_000);

it.skipIf(!browserPath)("restarts a generic server link at step 0 with a blank form", async () => {
  const page = await presetConsole({ ...initial("alpha"), presets: [imagePreset] }, "/agents/alpha?tab=capabilities&screen=server&step=1");
  await page.until("document.body.innerText.includes('Destination unavailable')");
  await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Start new connection').click()");
  await page.until("[...document.querySelectorAll('label')].some(n=>n.firstChild.textContent==='Server name')");
  expect(await page.evaluate("[...document.querySelectorAll('label')].find(n=>n.firstChild.textContent==='Server name').querySelector('input').value")).toBe("");
  expect(await page.evaluate("document.body.innerText.includes('Keep the name')")).toBe(false);
}, 30_000);

// A 1x1 PNG, so the canvas path decodes real bytes.
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
it.skipIf(!browserPath)("AGENTS.md owner approves an MCP tool: the Generate test image button follows the approval checkbox at once, sends the approval, and draws one preview", async () => {
  const view: CapabilityView = { ...initial("alpha"), presets: [imagePreset] };
  let failHeld: Promise<void> | undefined;
  const { host, page, calls: posts } = await capabilityConsole({ alpha: view }, async ({ action }) => {
    if (action === "generate-test" && failHeld) { const held = failHeld; failHeld = undefined; await held; throw new CapabilityError("Test image failed; verify credentials and Cloudflare usage limits"); }
    const tools = [{ name: "generate_image", description: "Generate one image.", inputSchema: { type: "object" }, hash: "image-hash", blocked: false }];
    view.test = { testId: "test-image", name: "images", tools, ...(action === "generate-test" ? { preview: { mimeType: "image/png", data: PNG_1X1 } } : {}) };
  });
  const generate = "[...document.querySelectorAll('button')].find(n=>n.textContent==='Generate test image')";
  await openCapabilities(page);
  await page.until("[...document.querySelectorAll('button')].some(n=>n.textContent==='Add image generation (Cloudflare Workers AI)')");
  await page.evaluate("[...document.querySelectorAll('button')].find(n=>n.textContent==='Add image generation (Cloudflare Workers AI)').click()");
  await page.evaluate("[...document.querySelectorAll('input[type=password]')].forEach((n,i)=>{ n.value='sentinel-value-'+i; n.dispatchEvent(new Event('input',{bubbles:true})); }); [...document.querySelectorAll('button')].find(n=>n.textContent==='Continue to test and review tools').click();");
  await page.evaluate("document.querySelector('.cap-check input').click(); [...document.querySelectorAll('button')].find(n=>n.textContent==='Test connection').click();");
  await page.until("document.body.innerText.includes('Test passed; not active')");
  expect(posts.map((post) => post.action)).toEqual(["test"]);
  // Not approved yet: the button is there but cannot be used.
  expect(await page.evaluate(generate + ".disabled")).toBe(true);
  await page.evaluate("document.querySelector('fieldset .cap-check input').click()");
  expect(await page.evaluate(generate + ".disabled")).toBe(false);
  await page.evaluate("document.querySelector('fieldset .cap-check input').click()");
  expect(await page.evaluate(generate + ".disabled")).toBe(true);
  // This host's headless Chromium stalls on any canvas, so the page's decode and draw calls are stubbed; the test checks what the page asks them to do.
  await page.evaluate("window.createImageBitmap = async () => ({ width: 40, height: 20 }); HTMLCanvasElement.prototype.getContext = () => ({ drawImage: (...args) => { window.drawn = args.slice(1); } });");
  // A failure that lands after the owner withdrew approval must leave the button disabled.
  let release!: () => void; failHeld = new Promise<void>((resolve) => { release = resolve; });
  await page.evaluate("document.querySelector('fieldset .cap-check input').click(); " + generate + ".click()");
  await page.until("window.__held = " + "document.body.innerText.includes('Generating one test image')");
  await page.evaluate("document.querySelector('fieldset .cap-check input').click()");
  release();
  await page.until("document.body.innerText.includes('Test image failed')");
  expect(await page.evaluate(generate + ".disabled")).toBe(true);
  await page.evaluate("document.querySelector('fieldset .cap-check input').click(); " + generate + ".click()");
  await page.until("document.body.innerText.includes('Test image generated')");
  await page.until("window.drawn !== undefined");
  expect(await page.evaluate("JSON.stringify([...document.querySelectorAll('canvas')].map(n=>[n.width,n.height,n.getAttribute('role')])) + JSON.stringify(window.drawn) + document.querySelectorAll('img').length")).toBe('[[40,20,"img"]][0,0,40,20]0');
  // Layout order: the preview sits below the button, and the two boxes do not share any area.
  expect(await page.evaluate("(() => { const b = " + generate + ".getBoundingClientRect(), c = document.querySelector('canvas').getBoundingClientRect(); return c.top >= b.bottom || c.bottom <= b.top || c.left >= b.right || c.right <= b.left ? (c.top >= b.bottom ? 'below' : 'beside') : 'overlap'; })()")).toBe("below");
  expect(posts.map((post) => post.action)).toEqual(["test", "generate-test", "generate-test"]);
  expect(posts[2]!.body).toMatchObject({ consent: true, testId: "test-image", approved: { name: "generate_image", hash: "image-hash", read: true } });
  expect(await page.evaluate("document.body.innerText.includes('sentinel-value')")).toBe(false);
  const images = { revision: "rev-1", name: "images", config: imagePreset.config, secrets: { CLOUDFLARE_ACCOUNT_ID: "sentinel-value-0", CLOUDFLARE_API_TOKEN: "sentinel-value-1" }, consent: true };
  const generated = { ...images, testId: "test-image", approved: { name: "generate_image", hash: "image-hash", read: true } };
  expect(sent(posts)).toEqual([["alpha", "test", images], ["alpha", "generate-test", generated], ["alpha", "generate-test", generated]]);
  expect(posts.filter((entry) => entry.body.revision !== entry.shown)).toEqual([]);
  await host.expectRequests(...commands(["alpha", "test"], ["alpha", "generate-test", 400], ["alpha", "generate-test"]));
}, 60_000);

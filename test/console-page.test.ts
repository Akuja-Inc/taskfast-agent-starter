import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { LIVE, PAGE } from "../src/console-page.js";
import { roster as rosterOf } from "./roster.js";
import { payoutGroupingCases, payoutGroupingLayouts, payoutPostedFixture, payoutTask } from "./payout-posted-fixture.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { view, type ConsoleView } from "../src/console.js";
import type { consoleProjection } from "../src/console-projection.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "../src/core/agent.js";
import type { CliResult } from "../src/core/cli.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { heading as terminalHeading, listing, projection as terminalProjection, screen, type Pages } from "../src/tui/screen.js";
import { cleanThenCheck, strictCli } from "./agent-kit.js";
import { example } from "./example.js";
import { stubAgent, stubConversations } from "./agent-stub.js";
import { realConsoleWith, token as realToken } from "./console-real-host.js";

// The page script expects a browser. A tiny fake DOM is enough to boot it and inspect
// the timeline it renders; every node implements only what el() and icon() call.
class FakeNode {
  tagName: string;
  attributes: Record<string, string> = {};
  children: unknown[] = [];
  listeners: Record<string, ((event: unknown) => void)[]> = {};
  parentElement: FakeNode | null = null;
  disabled = false;
  value = '';
  selectionStart = 0;
  selectionEnd = 0;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList = {
    names: new Set<string>(),
    add(...names: string[]) { for (const name of names) this.names.add(name); },
    remove(...names: string[]) { for (const name of names) this.names.delete(name); },
    toggle(name: string, force?: boolean) { const on = force ?? !this.names.has(name); if (on) this.names.add(name); else this.names.delete(name); return on; },
    contains(name: string) { return this.names.has(name); },
  };
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  setAttribute(key: string, value: string) { this.attributes[key] = value; if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value; }
  get open() { return this.hasAttribute('open'); }
  set open(value: boolean) { if (value) this.attributes.open = ''; else delete this.attributes.open; }
  rect = { top: 150, bottom: 250 };
  getBoundingClientRect() { return this.rect; }
  getClientRects() {
    let child: FakeNode = this;
    for (let parent = this.parentElement; parent; child = parent, parent = parent.parentElement) {
      if (parent.tagName === 'DETAILS' && !parent.open && child.tagName !== 'SUMMARY') return [];
    }
    return [this.rect];
  }
  getAttribute(key: string) { return key in this.attributes ? this.attributes[key] : null; }
  hasAttribute(key: string) { return key in this.attributes; }
  get hidden() { return this.hasAttribute('hidden'); }
  set hidden(value: boolean) { if (value) this.attributes.hidden = ''; else delete this.attributes.hidden; }
  addEventListener(type: string, fn: (event: unknown) => void) { (this.listeners[type] ??= []).push(fn); }
  append(...kids: unknown[]) { for (const kid of kids) { if (kid instanceof FakeNode) { kid.remove(); kid.parentElement = this; } this.children.push(kid); } }
  replaceChildren(...kids: unknown[]) { for (const kid of [...this.children]) if (kid instanceof FakeNode) kid.remove(); this.children = []; this.append(...kids); }
  appendChild(kid: FakeNode) { this.append(kid); return kid; }
  remove() { if (this.parentElement) this.parentElement.children = this.parentElement.children.filter((child) => child !== this); this.parentElement = null; }
  insertBefore(node: FakeNode, before: unknown) { node.remove(); node.parentElement = this; const index = this.children.indexOf(before); this.children.splice(index < 0 ? this.children.length : index, 0, node); }
  contains(node: unknown): boolean { return node === this || this.children.some((child) => child instanceof FakeNode && child.contains(node)); }
  matches(selector: string): boolean {
    const attrs = [...selector.matchAll(/\[([\w-]+)(?:="?([^"\]]*)"?)?\]/g)];
    const base = selector.replace(/\[[^\]]*\]/g, '');
    const tag = /^[a-z]+/i.exec(base)?.[0];
    const id = /#([\w-]+)/.exec(base)?.[1];
    const classes = [...base.matchAll(/\.([\w-]+)/g)].map((match) => match[1]);
    return (!tag || this.tagName === tag.toUpperCase()) && (!id || this.getAttribute('id') === id) && classes.every((cls) => (this.getAttribute('class') || '').split(' ').includes(cls)) && attrs.every(([, name, value]) => value === undefined ? this.hasAttribute(name) : this.getAttribute(name) === value);
  }
  querySelectorAll(selector: string): FakeNode[] {
    if (selector.includes(', ')) return selector.split(', ').flatMap((part) => this.querySelectorAll(part));
    const parts = selector.match(/(?:\[[^\]]*\]|[^\s])+/g) || [], last = parts.pop()!;
    return this.children.flatMap((child) => child instanceof FakeNode ? nodes(child) : []).filter((node) => node.matches(last) && (!parts.length || !!node.parentElement?.closest(parts.join(' '))));
  }
  querySelector(selector: string): FakeNode | null { return this.querySelectorAll(selector)[0] || null; }
  closest(selector: string): FakeNode | null { return this.matches(selector) ? this : this.parentElement?.closest(selector) || null; }
  focusCalls: ({ preventScroll?: boolean } | null)[] = [];
  onFocus?: () => void;
  focus(options?: { preventScroll?: boolean }) { this.focusCalls.push(options ?? null); this.onFocus?.(); }
  scrollViews: ({ block?: string; behavior?: string } | undefined)[] = [];
  scrollIntoView(options?: { block?: string; behavior?: string }) { this.scrollViews.push(options); }
  cloneNode() {
    const copy = new FakeNode(this.tagName);
    copy.attributes = { ...this.attributes };
    copy.children = this.children.map((kid) => (kid instanceof FakeNode ? kid.cloneNode() : kid));
    return copy;
  }
  set textContent(value: string) { this.children = [value]; }
  get textContent(): string { return this.children.map((child) => child instanceof FakeNode ? child.textContent : String(child)).join(''); }
}

let real: Awaited<ReturnType<typeof realConsoleWith>>;
let forwarded: Promise<{ method: string; url: string; status: number; reply: string }>[] = [];
beforeAll(async () => {
  const agent = stubAgent({ conversations: stubConversations({ create: async () => ({ id: 30 }) as never, archive: async () => "done", answer: async () => "done", clear: async () => "done" }) });
  Object.assign(agent.operator, { steer: async () => "steered", withdraw: async () => "withdrawn" });
  const agents = ["shop", "slow"].map((id) => ({ id, spec: parseAgentSpec(example("brisk-poster")), saveSpec: async () => {}, agent }));
  real = await realConsoleWith({ startup: () => true, roster: () => agents.map(({ id }) => ({ id, role: "poster" as const, state: "ready" as const, generation: 7 })) }, ...agents);
});
const acceptedByConsole = async () => {
  const replies = await Promise.all(forwarded.splice(0));
  await real.expectRequests(...replies.map(({ method, url, status }) => ({ method, url, status })));
  const refused = replies.filter(({ status }) => status >= 400).map(({ method, url, status, reply }) => [method, url, status, reply].join(" "));
  expect(refused, "the real console refuses " + refused.join("; ")).toEqual([]);
};
afterEach(acceptedByConsole);
afterAll(() => real.close());
const forward = async (previous: Promise<unknown> | undefined, url: string, init: RequestInit) => {
  await previous;
  const response = await fetch(real.url + url, { method: init.method, headers: { ...init.headers as Record<string, string>, authorization: "Bearer " + realToken }, body: init.body });
  return { method: init.method!, url, status: response.status, reply: response.headers.get("x-console-refusal") + " " + await response.text() + " <- " + init.body };
};

// Boot the page's inline script against the fake DOM and hand back its render functions.
const bootPage = (reply: (path?: unknown, init?: unknown) => Promise<unknown> = () => new Promise<never>(() => {}), url = "/", saved: Record<string, string> = {}) => {
  const script = PAGE.match(/<script>\n("use strict";[\s\S]*?)<\/script>/)![1];
  const app = new FakeNode("div");
  const values = new Map(Object.entries(saved));
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); }, removeItem: (key: string) => { values.delete(key); } };
  const location = Object.assign(new URL(url, "http://127.0.0.1"), { reload: vi.fn() });
  const events = new Map<string, (event: unknown) => void>();
  const polls: (() => void)[] = [];
  const entries: { url: string; state: unknown }[] = [{ url: location.href, state: null }];
  let position = 0;
  const history = {
    replaceState(state: unknown, _unused: string, url: string) { location.href = new URL(url, location).href; entries[position] = { url: location.href, state }; },
    pushState(state: unknown, _unused: string, url: string) { location.href = new URL(url, location).href; entries.splice(++position, entries.length, { url: location.href, state }); },
    go(delta: number) { const next = position + delta; if (next < 0 || next >= entries.length) return; position = next; location.href = entries[position].url; events.get("popstate")?.({ state: entries[position].state }); },
    back() { this.go(-1); }, forward() { this.go(1); }, get length() { return entries.length; },
  };
  let discard = true;
  const fakeDocument = {
    getElementById: () => app,
    createElement: (tag: string) => { const node = new FakeNode(tag); node.onFocus = () => { fakeDocument.activeElement = node; }; return node; },
    createElementNS: () => new FakeNode("svg"),
    activeElement: null as FakeNode | null,
    elementFromPoint: () => null,
    selected: null as FakeNode | null,
    getSelection() { return { isCollapsed: fakeDocument.selected === null, anchorNode: fakeDocument.selected }; },
    scrollMoves: [] as number[],
    body: new FakeNode("body"),
    documentElement: { dataset: {} as Record<string, string>, style: { setProperty() {} }, scrollHeight: 0 },
    querySelector: (selector: string) => app.querySelector(selector),
    querySelectorAll: (selector: string) => app.querySelectorAll(selector),
  };
  const boot = new Function(
    "document", "Node", "sessionStorage", "localStorage", "location", "history",
    "addEventListener", "ResizeObserver", "fetch", "matchMedia", "setInterval", "confirm", "innerHeight", "scrollY", "scrollBy",
    `${script}\nlet live, muted = false; const real = follow; follow = (path, token, onView, poll) => { live = { onView, poll }; return muted ? () => {} : real(path, token, onView, poll); };\nreturn { header, turnCard, replyBlock, lastSaid, timelineTab, showFrom, jumpTo, onScroll, render, refresh, selectAgent, selectTab, destination, navigate, openConversation, capabilities, location, history, setDiscard(value) { confirm = () => value; }, acceptView(next) { live.onView(next); }, streamUp(up) { if (!up) live.poll(); }, startupAction, ui, document, app, unlock, submitMessage, promoteMessage, withdrawMessage, viaLabel, projection, setRoster(entries) { token = 'test'; list = { env: 'local', agents: entries }; if (!ui.agent) ui.agent = entries[0]?.id; syncSelection(); render(); }, setView(next) { token = 'test'; ui.agent = 'shop'; list = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] }; const draw = render, read = session.list.follow; render = session.list.follow = () => {}; muted = true; session.view.show(selected(), undefined, false); muted = false; live.onView(next); render = draw; session.list.follow = read; }, setEnv(env) { list = { ...list, env }; } };`,
  );
  return Object.assign(boot(
    fakeDocument, FakeNode, storage, storage,
    location, history,
    (name: string, listener: (event: unknown) => void) => { events.set(name, listener); }, class { observe() {} disconnect() {} },
    (path: string, init: RequestInit) => { if (init?.method && init.method !== "GET") forwarded.push(forward(forwarded.at(-1), path, init)); return reply(path, init); }, () => ({ matches: false }), (tick: () => void) => polls.push(tick), () => discard, 800, 0, (_x: number, y: number) => { fakeDocument.scrollMoves.push(y); },
  ) as { showFrom: (i: number) => void; jumpTo: (i: number) => void; onScroll: () => void; location: typeof location; history: typeof history; selectTab: (tab: string) => void; setDiscard: (value: boolean) => void; acceptView: (view: unknown) => void; streamUp: (up: boolean) => void; refresh: () => Promise<void>; selectAgent: (id: string) => void; openConversation: (id: number) => void; startupAction: (action: string) => Promise<void>; setRoster: (entries: unknown[]) => void; header: () => FakeNode[]; turnCard: (turn: unknown, index: number) => FakeNode; replyBlock: (reply: unknown, key: string, live: boolean) => FakeNode; lastSaid: (turn: unknown) => string; timelineTab: () => FakeNode; render: () => void; document: typeof fakeDocument; app: FakeNode; unlock: () => FakeNode; submitMessage: (mode: string) => Promise<void>; promoteMessage: (id: string, agent: string) => Promise<void>; withdrawMessage: (id: string, agent: string) => Promise<void>; setView: (view: unknown) => void; setEnv: (env: string) => void; ui: { raw: Set<string>; open: Set<string>; folds: Set<string>; checks: Set<string>; draft: string; tab: string; agent: string; capability: { screen: string; item: string; step: number }; specDraft: unknown; windowN: number; focusComposer: boolean; error: string }; viaLabel: (via: string | undefined) => string; projection: ReturnType<typeof consoleProjection> }, { events, values, tick: () => polls[0]() });
};

async function withdrawDuringSend(reply: () => Promise<Response>) {
  const sends: { requestId: string; steer?: true }[] = [];
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const page = bootPage((_path, init) => {
    const request = init as RequestInit;
    if (request.method === 'POST') { sends.push(JSON.parse(String(request.body))); return held.then(reply); }
    if (request.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
  });
  page.setView(demoView()); page.render();
  const textarea = page.app.querySelector('form.composer textarea')!; page.document.activeElement = textarea;
  textarea.value = page.ui.draft = 'Held message';
  const sending = page.submitMessage('steer');
  await Promise.resolve();
  expect(sends).toHaveLength(1);
  page.setView({ ...demoView(), queuedMessages: [{ requestId: sends[0].requestId, text: 'Held message', mode: 'steer' }] }); page.render();
  return { page, sends, sending, release, withdraw: () => page.withdrawMessage(sends[0].requestId, 'shop') };
}

it("withdraws a message whose send reply is still in flight without throwing", async () => {
  const { release, sending, withdraw } = await withdrawDuringSend(() => Promise.resolve(new Response(null, { status: 204 })));
  await withdraw();
  release();
  await sending;
});

it("reloads automatically on a valid token hashchange without installing it in the old document", () => {
  const page = bootPage();
  expect(page.events.has('hashchange')).toBe(true);
  page.location.hash = '#token=' + 'b'.repeat(64);
  page.events.get('hashchange')!({});
  expect(page.location.reload).toHaveBeenCalledTimes(1);
  expect(page.values.has('token')).toBe(false);
  expect(page.location.hash).toBe('#token=' + 'b'.repeat(64));
});

it.each(['', '#timeline', '#token=bad', '#token=' + 'a'.repeat(63), '#token=' + 'a'.repeat(65), '#token=' + 'A'.repeat(64), '#token=' + 'g'.repeat(64), '#token=' + 'a'.repeat(64) + '&extra=1'])("ignores an unrelated or malformed hashchange: %s", (hash) => {
  const page = bootPage();
  page.location.hash = hash;
  page.events.get('hashchange')?.({});
  expect(page.location.reload).not.toHaveBeenCalled();
});

it("accepts a startup token, strips its fragment and authenticates the roster request", async () => {
  const token = 'a'.repeat(64);
  const fetch = vi.fn(async () => new Response(JSON.stringify({ env: 'local', agents: [] })));
  const page = bootPage(fetch, '/#token=' + token);
  await settle();
  expect(page.values.get('token')).toBe(token);
  expect(page.location.hash).toBe('');
  expect(fetch).toHaveBeenCalledWith('/api/agents', expect.objectContaining({ headers: { authorization: 'Bearer ' + token } }));
  expect(page.app.querySelector('input[type="password"]')).toBeNull();
  expect(page.location.reload).not.toHaveBeenCalled();
});

const nodes = (root: FakeNode): FakeNode[] => [root, ...root.children.flatMap((child) => child instanceof FakeNode ? nodes(child) : [])];
const demoView = () => ({
  operator: { paused: true, frozen: false, messages: [], orders: [] }, queuedMessages: [],
  events: {}, attention: [], timeline: [], actions: {}, spend: {}, notes: [],
  spec: { role: 'poster', model: 'faux:test', instructions: 'You are Demo.', dials: { competence: 0.9, diligence: 0.9, priceSensitivity: 0.5, temperament: 'patient' }, limits: { dailyUsd: 50 } },
});

it("restores destination through token extraction and authentication without leaking it into navigation links", () => {
  const page = bootPage(undefined, '/agents/shop?tab=settings#token=' + 'a'.repeat(64));
  expect(page.location.hash).toBe('');
  expect(page.location.pathname + page.location.search).toBe('/agents/shop?tab=settings');
  expect(page.ui.agent).toBe('shop');
  expect(page.ui.tab).toBe('settings');
  expect(page.history.length).toBe(1);
  const links = page.header().flatMap((node) => node ? nodes(node) : []).filter((node) => node.tagName === 'A');
  expect(links.every((link) => !link.getAttribute('href')?.includes('token'))).toBe(true);
});

// gh#115: addresses saved since #109 name this page "briefing". They still open it.
it("opens Settings from an address saved under the page's old name and rewrites the address bar", () => {
  const page = bootPage(undefined, '/agents/shop?tab=briefing&open=stable-turn%3Acall-1');
  expect(page.ui.tab).toBe('settings');
  expect(page.ui.open.has('stable-turn:call-1')).toBe(true);
  expect(page.location.search).toBe('?tab=settings&open=stable-turn%3Acall-1');
  expect(page.history.length).toBe(1);
  const locked = bootPage(undefined, '/agents/shop?tab=briefing');
  expect(locked.app.textContent).toContain('Unlock the console');
  expect(locked.location.search).toBe('?tab=settings');
});

it("tracks every panel toggle, page and agent switch in browser history", () => {
  const page = bootPage(); page.setView(demoView()); page.render();
  const roster = [{ id: 'shop', state: 'ready' }, { id: 'other', state: 'starting' }];
  page.setRoster(roster);
  const turn = { id: 'stable-turn', kind: 'event', at: 123, text: 'Event', event: { event: 'task.ready' }, replies: [{ text: 'Reading', calls: [{ id: 'call-1', name: 'task_get', arguments: {}, outcome: 'pending' }], tasks: [] }] };
  const click = (root: FakeNode, cls: string) => nodes(root).find((node) => node.getAttribute('class')?.split(' ').includes(cls))!.listeners.click[0]({});
  page.acceptView({ ...demoView(), timeline: [turn] });
  click(page.app, 'calls-chip');
  expect(page.location.search).toBe('?open=stable-turn%3Acall-1');
  click(page.app, 'raw');
  expect(page.ui.raw.has('stable-turn')).toBe(true);
  expect(page.history.length).toBe(3);
  page.selectTab('settings');
  expect(page.location.search).toContain('tab=settings');
  page.selectAgent('other');
  expect(page.location.pathname).toBe('/agents/other');
  page.history.back();
  expect(page.location.pathname).toBe('/agents/shop');
  expect(page.ui.open.has('stable-turn:call-1')).toBe(true);
  page.history.back();
  expect(page.ui.tab).toBe('timeline');
  page.history.back();
  expect(page.ui.raw.size).toBe(0);
  expect(page.ui.open.size).toBe(1);
  page.history.back();
  expect(page.ui.open.size).toBe(0);
  page.history.forward();
  expect(page.ui.open.has('stable-turn:call-1')).toBe(true);
});

it("cancels configuration navigation and history traversal without changing URL, draft or screen", () => {
  const page = bootPage(); page.setView(demoView()); page.render();
  page.selectTab('settings');
  const url = page.location.href;
  page.ui.specDraft = { ...demoView().spec, instructions: 'Unsaved instructions' };
  page.setDiscard(false);
  page.selectAgent('other');
  expect(page.location.href).toBe(url);
  expect(page.ui.agent).toBe('shop');
  page.history.back();
  expect(page.location.href).toBe(url);
  expect(page.ui.tab).toBe('settings');
  expect(page.ui.specDraft).toMatchObject({ instructions: 'Unsaved instructions' });
  page.setDiscard(true);
  page.history.back();
  expect(page.ui.tab).toBe('timeline');
  expect(page.ui.specDraft).toBeNull();
});

it("still guards unsaved Settings edits when the agent stops before navigation", () => {
  const page = bootPage(); page.setView(demoView()); page.render(); page.selectTab('settings');
  page.ui.specDraft = { ...demoView().spec, instructions: 'Keep these unsaved edits' };
  const url = page.location.href;
  page.setRoster([{ id: 'shop', state: 'stopped', generation: 1 }, { id: 'other', state: 'starting', generation: 1 }]);
  page.setDiscard(false); page.selectAgent('other');
  expect(page.ui.agent).toBe('shop');
  expect(page.ui.specDraft).toMatchObject({ instructions: 'Keep these unsaved edits' });
  expect(page.location.href).toBe(url);
});

it("restores every panel and mounts older referenced turns without trusting visible row positions", () => {
  const page = bootPage(undefined, '/agents/shop?open=old%3Acall&raw=old', { token: 'test' });
  const timeline = Array.from({ length: 30 }, (_, i) => ({ id: i ? 'turn-' + i : 'old', kind: 'event', at: i, text: 'Event ' + i, event: { event: 'event-' + i }, replies: [{ text: 'Reply', calls: [{ id: i ? 'call-' + i : 'call', name: 'me', arguments: {}, outcome: 'ok' }], tasks: [] }] }));
  page.setRoster([{ id: 'shop', state: 'ready' }]);
  page.acceptView({ ...demoView(), timeline });
  expect(page.ui.windowN).toBe(30);
  expect(page.app.textContent).toContain('event-0');
  expect(page.app.querySelector('.calls')).not.toBeNull();
  const url = page.location.href;
  page.acceptView({ ...demoView(), timeline: timeline.slice(1) });
  expect(page.app.textContent).toContain('Destination unavailable');
  expect(page.app.querySelector('.calls')).toBeNull();
  expect(page.location.href).toBe(url);
});

it("retains a linked action while its agent starts and resolves it when ready", () => {
  const page = bootPage(undefined, '/agents/shop?open=stable%3Acall', { token: 'test' });
  page.setRoster([{ id: 'shop', state: 'starting', phase: 'opening', generation: 1 }]);
  expect(page.app.textContent).toContain('Starting agent');
  expect(page.location.search).toBe('?open=stable%3Acall');
  page.setRoster([{ id: 'shop', state: 'ready', generation: 1 }]);
  page.acceptView({ ...demoView(), timeline: [{ id: 'stable', kind: 'poll', at: 1, text: 'Check', replies: [{ text: 'Read', calls: [{ id: 'call', name: 'me', arguments: {}, outcome: 'ok' }], tasks: [] }] }] });
  expect(page.app.querySelector('.calls')).not.toBeNull();
  expect(page.location.search).toBe('?open=stable%3Acall');
});

it("refuses ambiguous linked panels instead of opening a different action", () => {
  const page = bootPage(undefined, '/agents/shop?open=same%3Acall', { token: 'test' });
  const turn = { id: 'same', kind: 'poll', at: 1, text: 'Check', replies: [{ text: 'Read', calls: [{ id: 'call', name: 'me', arguments: {}, outcome: 'ok' }], tasks: [] }] };
  page.setRoster([{ id: 'shop', state: 'ready' }]);
  page.acceptView({ ...demoView(), timeline: [turn, structuredClone(turn)] });
  expect(page.app.textContent).toContain('Destination unavailable');
  expect(page.app.querySelector('.calls')).toBeNull();
  expect(page.location.search).toBe('?open=same%3Acall');
});

it("keeps malformed destinations explicit and never selects a different page", () => {
  const page = bootPage(undefined, '/agents/shop?tab=invalid', { token: 'test' });
  page.setRoster([{ id: 'shop', state: 'ready' }]); page.acceptView(demoView());
  expect(page.app.textContent).toContain('Destination unavailable');
  expect(page.location.search).toBe('?tab=invalid');
  page.selectTab('timeline');
  expect(page.location.pathname + page.location.search).toBe('/agents/shop');
});

const pollingHistory = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: 'poll-' + i, kind: 'poll', complete: true, at: 1_750_000_000_000 + i * 900_000, text: 'Check your marketplace work',
  replies: [{ text: '', tasks: [], calls: [{ id: 'read-' + i, name: 'task_list', arguments: { kind: 'open' }, outcome: 'ok', comparable: true, result: '{"tasks":[],"note":"<script>unsafe</script>"}' }] }, { text: 'No action <img src=x>.', tasks: [], calls: [] }],
}));
const openDetails = (details: FakeNode, open = true) => { details.open = open; details.listeners.toggle[0]({ target: details }); };

it("reveals a linked tool panel inside a folded check without forcing a user-closed group open on live refresh", () => {
  const page = bootPage(undefined, '/agents/shop?open=folded-2%3Aread-2', { token: 'test' });
  const timeline = pollingHistory(4).map((turn, i) => ({ ...turn, id: 'folded-' + i }));
  page.setRoster([{ id: 'shop', state: 'ready' }]);
  page.acceptView({ ...demoView(), timeline });
  const turn = page.app.querySelector('.turn[data-i="2"]')!;
  expect(turn.closest('.poll-run')!.open).toBe(true);
  expect(turn.closest('.poll-check')!.open).toBe(true);
  expect(turn.querySelector('.calls')!.getClientRects()).toHaveLength(1);
  openDetails(turn.closest('.poll-run')!, false);
  page.acceptView({ ...demoView(), timeline: structuredClone(timeline) });
  expect(page.app.querySelector('.poll-run')!.open).toBe(false);
  expect(page.location.search).toBe('?open=folded-2%3Aread-2');
});

it("folds checks into a native disclosure with original counts, checked scope and safe results", () => {
  const page = bootPage();
  const timeline = pollingHistory(4), original = structuredClone(timeline);
  page.setView({ ...demoView(), timeline }); page.render();
  const group = page.app.querySelector('details.poll-run')!;
  expect(group).not.toBeNull();
  expect(group.open).toBe(false);
  expect(group.querySelector('summary')!.textContent).toContain('No changes3 checks');
  expect(group.querySelector('summary')!.textContent).toContain('Task lists');
  expect(group.querySelector('summary')!.textContent).toContain('Last checked');
  expect(page.app.textContent).toContain('4 turns · 4 loaded · 1 unchanged group');
  expect(page.app.querySelectorAll('.tick')).toHaveLength(4);
  openDetails(group);
  const check = group.querySelector('details.poll-check')!; openDetails(check);
  const calls = check.querySelector('.calls-chip')!; calls.focus(); calls.listeners.click[0]({});
  expect(page.app.textContent).toContain('No action <img src=x>.');
  expect(page.app.textContent).toContain('"note": "<script>unsafe</script>"');
  expect(page.document.activeElement?.getAttribute('data-focus')).toBe(calls.getAttribute('data-focus'));
  expect(page.document.activeElement).not.toBe(calls);
  expect(page.document.activeElement?.focusCalls.at(-1)).toEqual({ preventScroll: true });
  expect(page.app.querySelector('img')).toBeNull(); expect(page.app.querySelector('script')).toBeNull();
  expect(timeline).toEqual(original);
});

it("clips folds to mounted originals, uses singular checks and preserves group state when loading earlier", () => {
  const page = bootPage(); page.setView({ ...demoView(), timeline: pollingHistory(20) }); page.render();
  const group = page.app.querySelector('details.poll-run')!;
  expect(group.querySelector('summary')!.textContent).toContain('12 checks');
  expect(group.querySelectorAll('.poll-check')).toHaveLength(12);
  expect(page.app.textContent).toContain('20 turns · 12 loaded · 1 unchanged group');
  openDetails(group); page.showFrom(0);
  expect(page.app.querySelector('details.poll-run')!.open).toBe(true);
  expect(page.app.querySelector('details.poll-run summary')!.textContent).toContain('19 checks');
  page.setView({ ...demoView(), timeline: pollingHistory(2) }); page.render();
  expect(page.app.querySelector('details.poll-run summary')!.textContent).toContain('1 check');
  expect(page.app.querySelector('details.poll-run summary')!.textContent).not.toContain('1 checks');
});

it("keeps disclosures and focus through growth, and rail jumps reveal the original turn", () => {
  const page = bootPage(); page.setView({ ...demoView(), timeline: pollingHistory(20) }); page.render();
  const group = page.app.querySelector('details.poll-run')!; openDetails(group);
  const check = group.querySelector('.poll-check')!; openDetails(check);
  const summary = check.querySelector('summary')!; summary.focus();
  const key = summary.getAttribute('data-focus');
  page.setView({ ...demoView(), timeline: pollingHistory(21) }); page.render();
  expect(page.document.activeElement?.getAttribute('data-focus')).toBe(key);
  expect(page.document.activeElement).not.toBe(summary);
  expect(page.app.querySelector('details.poll-run')!.open).toBe(true);
  expect(page.app.querySelector('.poll-check')!.open).toBe(true);
  expect(page.app.querySelector('details.poll-run summary')!.textContent).toContain('13 checks');
  page.jumpTo(2);
  const revealed = page.app.querySelector('.turn[data-i="2"]')!;
  expect(revealed.getClientRects()).toHaveLength(1);
  expect(revealed.closest('.poll-check')!.open).toBe(true);
});

it("refreshes a focused fold summary and keeps its scroll anchor when loading older originals", () => {
  const page = bootPage(); page.setView({ ...demoView(), timeline: pollingHistory(20) }); page.render();
  const summary = page.app.querySelector('details.poll-run summary')!; summary.focus();
  summary.rect = { top: 110, bottom: 200 };
  page.showFrom(0);
  expect(page.document.scrollMoves.at(-1)).toBe(40);
  expect(page.document.activeElement?.getAttribute('data-focus')).toBe(summary.getAttribute('data-focus'));
  expect(page.document.activeElement?.textContent).toContain('19 checks');
  page.setView({ ...demoView(), timeline: pollingHistory(21) }); page.render();
  expect(page.document.activeElement?.textContent).toContain('20 checks');
});

// Event turns never fold, so every card stays a visible scroll anchor.
const eventTurns = (count: number) => Array.from({ length: count }, (_, i) => ({
  id: 'event-' + i, kind: 'event', at: 1_750_000_000_000 + i * 60_000, text: 'Event ' + i,
  event: { event: 'event-' + i }, replies: [{ text: 'Reply ' + i, calls: [], tasks: [] }],
}));
const sendNote = (page: ReturnType<typeof bootPage>) => page.app.querySelector('.send-note')!;

it("follows a pushed turn while the reader is at the bottom, and ignores status-only pushes", () => {
  const page = bootPage();
  page.setView({ ...demoView(), timeline: eventTurns(2) }); page.render();
  expect(sendNote(page).scrollViews).toEqual([{ block: 'end', behavior: 'auto' }]);
  page.setView({ ...demoView(), timeline: eventTurns(3) }); page.render();
  expect(sendNote(page).scrollViews).toEqual([{ block: 'end', behavior: 'smooth' }]);
  // A queue or status push adds no turn and must not move the page.
  page.setView({ ...demoView(), timeline: eventTurns(3), queuedMessages: [{ requestId: 'q1', text: 'Queued', mode: 'followUp' }] }); page.render();
  expect(sendNote(page).scrollViews).toEqual([]);
});

it("holds the reading anchor when a turn arrives while the reader is scrolled up", () => {
  const page = bootPage();
  page.setView({ ...demoView(), timeline: eventTurns(3) }); page.render();
  const newest = page.app.querySelector('.turn[data-i="2"]')!;
  newest.rect = { top: 900, bottom: 1000 };
  page.onScroll();
  expect(page.document.body.classList.contains('away')).toBe(true);
  const moves = page.document.scrollMoves.length;
  page.setView({ ...demoView(), timeline: eventTurns(4) }); page.render();
  expect(sendNote(page).scrollViews).toEqual([]);
  expect(page.document.scrollMoves.length).toBeGreaterThan(moves);
});

it("scrolls an admitted send into view from any position while focus restores without scrolling", async () => {
  const roster = rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 });
  const page = bootPage((path, init) => {
    if ((init as RequestInit | undefined)?.method === 'POST') return Promise.resolve(new Response(null, { status: 204 }));
    if (path === '/api/agents') return Promise.resolve(new Response(JSON.stringify(roster)));
    return new Promise<never>(() => {});
  });
  page.setView({ ...demoView(), timeline: eventTurns(3) }); page.render();
  const textarea = page.app.querySelector('form.composer textarea')!;
  textarea.focus(); textarea.value = 'Hello'; page.ui.draft = 'Hello';
  const newest = page.app.querySelector('.turn[data-i="2"]')!;
  newest.rect = { top: 900, bottom: 1000 };
  page.onScroll();
  expect(page.document.body.classList.contains('away')).toBe(true);
  await page.submitMessage('followUp');
  expect(sendNote(page).scrollViews).toEqual([{ block: 'end', behavior: 'smooth' }]);
  const restored = page.app.querySelector('form.composer textarea')!;
  expect(restored).not.toBe(textarea);
  expect(restored.focusCalls.at(-1)).toEqual({ preventScroll: true });
  expect(page.ui.draft).toBe('');
});

it("opens a linked panel at that panel, not at the bottom", () => {
  const page = bootPage(undefined, '/agents/shop?open=stable%3Acall', { token: 'test' });
  page.setRoster([{ id: 'shop', state: 'ready', generation: 0 }]);
  page.acceptView({ ...demoView(), timeline: [{ id: 'stable', kind: 'event', at: 1, text: 'Event', event: { event: 'task.ready' }, replies: [{ text: 'Reading', calls: [{ id: 'call', name: 'me', arguments: {}, outcome: 'ok' }], tasks: [] }] }] });
  expect(page.app.querySelector('.calls')).not.toBeNull();
  expect(sendNote(page).scrollViews).toEqual([]);
});

it("marks closed groups and visible check-ins in the rail, never hidden original cards", () => {
  const page = bootPage(); page.setView({ ...demoView(), timeline: pollingHistory(20) }); page.render();
  expect(page.app.querySelector('.tick[aria-current="true"]')!.getAttribute('data-i')).toBe('8');
  const group = page.app.querySelector('.poll-run')!; openDetails(group);
  const summaries = group.querySelectorAll('summary');
  summaries[0].rect = { top: -60, bottom: -10 };
  summaries[1].rect = { top: 10, bottom: 80 };
  // Turn 8's original card still has the default visible-looking geometry, but its
  // native details parent is closed. The next check-in, not that card, is current.
  page.onScroll();
  expect(page.app.querySelector('.tick[aria-current="true"]')!.getAttribute('data-i')).toBe('9');
  openDetails(group, false); summaries[0].rect = { top: 150, bottom: 250 }; page.onScroll();
  expect(page.app.querySelector('.tick[aria-current="true"]')!.getAttribute('data-i')).toBe('8');
});

it("keeps disclosure and tool focus identities when transcript indices shift, but not when the baseline disappears", () => {
  const page = bootPage(), timeline = pollingHistory(4);
  page.setView({ ...demoView(), timeline: [{ id: 'start', kind: 'operator', at: 10, text: 'Start', replies: [] }, ...timeline] }); page.render();
  const group = page.app.querySelector('.poll-run')!; openDetails(group);
  const check = group.querySelector('.poll-check')!; openDetails(check);
  const calls = check.querySelector('.calls-chip')!; calls.focus(); calls.listeners.click[0]({});
  const key = page.document.activeElement?.getAttribute('data-focus');
  page.setView({ ...demoView(), timeline }); page.render();
  expect(page.app.querySelector('.poll-run')!.open).toBe(true);
  expect(page.app.querySelector('.poll-check')!.open).toBe(true);
  expect(page.document.activeElement?.getAttribute('data-focus')).toBe(key);
  expect(page.document.activeElement?.getAttribute('aria-expanded')).toBe('true');
  expect(page.app.querySelector('.poll-check .turn')!.getAttribute('data-i')).toBe('1');
  page.setView({ ...demoView(), timeline: timeline.slice(1) }); page.render();
  expect(page.app.querySelector('.poll-run')!.open).toBe(false);
  expect(page.app.querySelector('.poll-check')!.open).toBe(false);
});

it("keeps a focused original visible when completion moves it into a fold", () => {
  const page = bootPage(), timeline = pollingHistory(4);
  timeline[3].complete = false;
  page.setView({ ...demoView(), timeline }); page.render();
  const calls = page.app.querySelector('.turn[data-i="3"] .calls-chip')!;
  calls.focus(); calls.listeners.click[0]({});
  const key = page.document.activeElement?.getAttribute('data-focus');
  page.setView({ ...demoView(), timeline: pollingHistory(4) }); page.render();
  expect(page.app.querySelector('.poll-run')!.open).toBe(true);
  expect(page.app.querySelector('.turn[data-i="3"]')!.closest('.poll-check')!.open).toBe(true);
  expect(page.document.activeElement?.getAttribute('data-focus')).toBe(key);
  expect(page.document.activeElement?.getClientRects()).toHaveLength(1);
});

it("preserves rail focus on Enter activation and live refresh", () => {
  const page = bootPage(); page.setView({ ...demoView(), timeline: pollingHistory(4) }); page.render();
  const tick = page.app.querySelector('.tick[data-i="2"]')!;
  tick.focus(); tick.listeners.click[0]({});
  expect(page.document.activeElement).not.toBe(tick);
  expect(page.document.activeElement?.getAttribute('class')).toContain('tick');
  expect(page.document.activeElement?.getAttribute('data-i')).toBe('2');
  page.setView({ ...demoView(), timeline: pollingHistory(5) }); page.render();
  expect(page.document.activeElement?.getAttribute('class')).toContain('tick');
  expect(page.document.activeElement?.getAttribute('data-i')).toBe('2');
});

it("clears fold and check state on generation changes and agent selection", () => {
  const page = bootPage(); page.setView({ ...demoView(), timeline: pollingHistory(3) }); page.render();
  const group = page.app.querySelector('details.poll-run')!; openDetails(group); openDetails(group.querySelector('.poll-check')!);
  expect(page.ui.folds.size).toBe(1); expect(page.ui.checks.size).toBe(1);
  page.setRoster([{ id: 'shop', state: 'ready', generation: 1 }, { id: 'other', state: 'starting', generation: 1 }]);
  expect(page.ui.folds.size).toBe(0); expect(page.ui.checks.size).toBe(0);
  page.ui.folds.add('old'); page.ui.checks.add('old'); page.selectAgent('other');
  expect(page.ui.folds.size).toBe(0); expect(page.ui.checks.size).toBe(0);
});

it("renders starting and stopped agents without fetching details or admitting a draft", async () => {
  const paths: string[] = [];
  const page = bootPage((path) => { paths.push(String(path)); return new Promise<never>(() => {}); });
  page.setRoster([{ id: 'slow', generation: 1, state: 'starting', phase: 'opening' }]);
  expect(page.app.textContent).toContain('Starting agent');
  expect(page.app.textContent).toContain('agents/slow/');
  expect(page.app.children[0]).toBeInstanceOf(FakeNode);
  expect((page.app.children[0] as FakeNode).getAttribute('class')).toBe('banner local');
  page.ui.draft = 'Retain this';
  await page.submitMessage('steer');
  expect(paths).toEqual([]);
  page.document.activeElement = page.app.querySelector('textarea');
  page.setRoster([{ id: 'slow', generation: 1, state: 'stopped', reason: '<img src=x> refused' }]);
  expect(page.app.textContent).toContain('Agent stopped');
  expect(page.app.textContent).toContain('<img src=x> refused');
  expect(page.app.querySelector('img')).toBeNull();
  expect(page.ui.draft).toBe('Retain this');
  expect(page.app.querySelector('.send')?.getAttribute('aria-disabled')).toBe('true');
});

it("acknowledges retry and cancel immediately and pins each request to its generation", async () => {
  for (const action of ['retry', 'cancel']) {
    const requests: { path: string; body: unknown }[] = [];
    let finish!: (response: Response) => void;
    const page = bootPage((path, init) => {
      if ((init as RequestInit).method === 'POST') {
        requests.push({ path: String(path), body: JSON.parse(String((init as RequestInit).body)) });
        return new Promise<Response>((resolve) => { finish = resolve; });
      }
      return new Promise<never>(() => {});
    });
    page.setRoster([{ id: 'slow', generation: 7, ...(action === 'retry' ? { state: 'stopped', reason: 'Cannot connect' } : { state: 'starting', phase: 'opening' }) }]);
    const button = page.app.querySelector('.startup-action')!;
    page.document.activeElement = button;
    const pending = page.startupAction(action);
    await page.startupAction(action);
    expect(requests).toEqual([{ path: '/api/agents/slow/startup/' + action, body: { generation: 7 } }]);
    expect(page.app.querySelector('.startup-action')).toBe(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.disabled).toBe(false);
    expect(page.app.querySelector('.startup-feedback')!.textContent).toContain('Requesting');
    finish(new Response(JSON.stringify({ error: 'stale generation' }), { status: 409 }));
    await pending;
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(page.app.querySelector('.startup-feedback')!.textContent).toContain('stale generation');
  }
});

it("switches away from a ready view immediately and keeps drafts separate by folder", () => {
  const page = bootPage();
  page.setView(demoView()); page.render(); page.ui.draft = 'Shop draft';
  page.setRoster([{ id: 'shop', state: 'ready', generation: 0 }, { id: 'slow', state: 'starting', phase: 'opening', generation: 2 }]);
  const selector = nodes(page.app).find((node) => node.getAttribute('aria-label') === 'Agent')!;
  page.document.activeElement = selector;
  page.selectAgent('slow');
  expect(page.app.textContent).not.toContain('Budget');
  expect(page.app.textContent).toContain('agents/slow/');
  expect(page.ui.draft).toBe('');
  page.ui.draft = 'Slow draft';
  page.selectAgent('shop');
  expect(page.ui.draft).toBe('Shop draft');
  page.selectAgent('slow');
  expect(page.ui.draft).toBe('Slow draft');
});

it("clears an admitted draft in its original folder after switching away", async () => {
  const roster = [{ id: 'shop', state: 'ready', generation: 0 }, { id: 'slow', state: 'starting', phase: 'opening', generation: 1 }];
  let finish!: (response: Response) => void;
  const page = bootPage((path, init) => {
    if ((init as RequestInit)?.method === 'POST') return new Promise<Response>((resolve) => { finish = resolve; });
    if (path === '/api/agents') return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: roster })));
    return new Promise<never>(() => {});
  });
  page.setView(demoView()); page.setRoster(roster); page.ui.draft = 'Send this once';
  const pending = page.submitMessage('followUp');
  page.selectAgent('slow'); page.ui.draft = 'Keep this other draft';
  finish(new Response(null, { status: 204 }));
  await pending;
  expect(page.ui.draft).toBe('Keep this other draft');
  page.selectAgent('shop');
  expect(page.ui.draft).toBe('');
});

// A host with agents "shop" (conversations 1, the root and default, and 23) and "slow", whose POSTs the test settles by hand.
function draftHost(asks = false, initial = 1, link = "/agents/shop", starting = false) {
  const at = new Date().toISOString();
  const row = (id: number, over = {}) => ({ id, kind: "job", title: "Job " + id, state: "idle", createdAt: at, activityAt: at, ...over });
  const rows: Record<number, unknown> = { 1: row(1), 9: row(9), 23: asks ? row(23, { state: "needs-you", needs: { kind: "question", text: "Which one?", at } }) : row(23) };
  const conversations = { revision: 12, default: initial, counts: { needs: 0, active: 2, doneToday: 0, running: 0, waiting: 0 }, byState: {}, needs: [], slots: { limit: 3, running: [] }, line: { total: 0, rows: [] } };
  const view = (id: number) => ({ ...demoView(), operator: { ...demoView().operator, paused: false, orderRevision: 0 }, notesRevision: 0, id: "shop", selected: rows[id], conversations });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const roster = { env: "local", agents: [{ id: "shop", role: "worker", generation: 0, ...(starting ? { state: "starting", phase: "opening" } : { state: "ready" }) }, { id: "slow", role: "worker", state: "starting", phase: "opening", generation: 1 }] };
  const posts: { path: string; body: Record<string, unknown>; finish: (response: Response) => void }[] = [], unexpected: string[] = [];
  type Destination = { conversation: number | null };
  let fault = 0, held: Promise<void> | undefined, reply99: (() => Response) | undefined;
  const answer99 = (reply: () => Response) => { reply99 = reply; };
  const setFault = (status: number) => { fault = status; };
  const hold99 = () => { let release!: () => void; held = new Promise((resolve) => { release = resolve; }); return () => release(); };
  const page = bootPage((path, options) => {
    const url = String(path), init = options as RequestInit | undefined;
    if (init?.method === "POST") return new Promise<Response>((finish) => { posts.push({ path: url, body: JSON.parse(String(init.body)), finish }); });
    if (url === "/api/agents") return Promise.resolve(json(roster));
    if (url.includes("/stream")) return Promise.resolve(new Response(null, { status: 503 }));
    const shown = /^\/api\/agents\/(?:shop|slow)(?:\?c=(\d+))?$/.exec(url);
    if (shown?.[1] === "99" && reply99) return Promise.resolve(reply99());
    if (shown?.[1] === "99" && fault) return Promise.resolve(json({ error: "offline" }, fault));
    if (shown?.[1] === "99" && held) return held.then(() => json({ error: "no conversation 99" }, 404));
    if (shown) return Promise.resolve(rows[Number(shown[1] ?? 1)] ? json(view(Number(shown[1] ?? 1))) : json({ error: "no conversation " + shown[1] }, 404));
    if (/^\/api\/agents\/(shop|slow)\/conversations\?/.test(url)) return Promise.resolve(json({ rows: [], counts: {}, byState: {} }));
    unexpected.push(url);
    return Promise.resolve(json({ error: "unexpected request" }, 500));
  }, link, { token: "a".repeat(64) }) as ReturnType<typeof bootPage> & { destination: () => Destination; navigate: (next: Destination) => boolean };
  // A browser drops focus from a removed node; the fake DOM does not, so the page would skip the redraw under it.
  const blur = () => { if (!page.app.contains(page.document.activeElement)) page.document.activeElement = null; };
  const ready = async () => { blur(); await settle(); blur(); await page.refresh(); await settle(); };
  const open = async (id: number | null) => { page.navigate({ ...page.destination(), conversation: id }); await ready(); };
  const agent = async (id: string) => { page.selectAgent(id); await ready(); };
  const box = () => page.app.querySelector("form.composer textarea")!.textContent;
  const setDefault = (id: number) => { conversations.default = id; };
  const setRevision = (revision: number) => { conversations.revision = revision; };
  // The shop agent starts (no view, the startup composer) or becomes ready.
  const shop = async (state: "starting" | "ready") => { roster.agents[0] = { id: "shop", role: "worker", state, generation: roster.agents[0].generation + 1, ...(state === "starting" ? { phase: "opening" } : {}) }; await ready(); };
  const slowReady = async () => { roster.agents[1] = { id: "slow", role: "worker", state: "ready", generation: 2 }; await ready(); };
  return { slowReady, page, posts, unexpected, open, agent, box, ready, setDefault, setRevision, shop, rows, setFault, hold99, answer99 };
}

it("gh#308: a message sent from a chosen conversation does not come back as a draft after an agent switch", async () => {
  const h = draftHost(); await h.ready(); await h.open(23);
  h.page.ui.draft = "Send this once";
  const pending = h.page.submitMessage("followUp");
  await h.agent("slow"); h.page.ui.draft = "Keep this other draft";
  h.posts[0].finish(new Response(null, { status: 204 })); await pending;
  expect(h.page.ui.draft).toBe("Keep this other draft");
  await h.agent("shop"); expect(h.box()).toBe("");
  await h.open(23); expect(h.box()).toBe("");
  await h.agent("slow"); expect(h.page.ui.draft).toBe("Keep this other draft");
  expect(h.posts.map((post) => [post.path, post.body.text, post.body.conversation])).toEqual([["/api/agents/shop/messages", "Send this once", 23]]);
  expect(h.unexpected).toEqual([]);
});

it("gh#308: a message sent from the default conversation does not come back after its row is opened by ID and left", async () => {
  const h = draftHost(); await h.ready();
  h.page.ui.draft = "Send this once";
  const pending = h.page.submitMessage("followUp");
  await h.open(1); await h.open(23);
  h.posts[0].finish(new Response(null, { status: 204 })); await pending;
  await h.open(1); expect(h.box()).toBe("");
  await h.open(23); expect(h.box()).toBe("");
});

it("gh#308: an unsent draft returns to its own conversation after an agent switch and never moves to another", async () => {
  const h = draftHost(); await h.ready();
  h.page.ui.draft = "For one"; await h.open(23);
  h.page.ui.draft = "For twenty-three"; await h.agent("slow"); await h.agent("shop");
  expect(h.box()).toBe("For one");
  await h.open(23); expect(h.box()).toBe("For twenty-three");
  await h.open(1); expect(h.box()).toBe("For one");
  await h.open(23); await h.open(null); expect(h.box()).toBe("For one");
  expect(h.posts).toEqual([]);
});

it("gh#308: a send that fails after an agent switch keeps its draft, notice and request ID in its conversation", async () => {
  const h = draftHost(); await h.ready(); await h.open(23);
  h.page.ui.draft = "Try again";
  const pending = h.page.submitMessage("steer");
  await h.agent("slow");
  h.posts[0].finish(new Response(JSON.stringify({ error: "offline" }), { status: 503 })); await pending;
  await h.agent("shop"); await h.open(23);
  expect(h.box()).toBe("Try again"); expect(h.page.app.textContent).toContain("Message not confirmed. Retry keeps its ID and Steer mode.");
  const retry = h.page.submitMessage("followUp");
  expect(h.posts[1].body).toEqual(h.posts[0].body);
  h.posts[1].finish(new Response(null, { status: 204 })); await retry;
  expect(h.page.ui.draft).toBe("");
});

it("gh#308: text typed after a send survives the late admission across a switch", async () => {
  const h = draftHost(); await h.ready(); await h.open(23);
  h.page.ui.draft = "First";
  const pending = h.page.submitMessage("followUp");
  h.page.ui.draft = "Second"; await h.agent("slow");
  h.posts[0].finish(new Response(null, { status: 204 })); await pending;
  await h.agent("shop"); await h.open(23); expect(h.box()).toBe("Second");
});

it("gh#308: an admission clears only its own conversation when another holds the same words", async () => {
  const h = draftHost(); await h.ready(); await h.open(23);
  h.page.ui.draft = "yes";
  const pending = h.page.submitMessage("followUp");
  await h.open(1); h.page.ui.draft = "yes";
  h.posts[0].finish(new Response(null, { status: 204 })); await pending;
  expect(h.page.ui.draft).toBe("yes");
  await h.open(23); expect(h.box()).toBe("");
  await h.open(1); expect(h.box()).toBe("yes");
});

it("gh#308: an answer confirmed after a switch does not come back as a draft, and a refused one is kept", async () => {
  for (const status of [204, 409]) {
    const h = draftHost(true); await h.ready(); await h.open(23);
    h.page.ui.draft = "The second";
    const pending = h.page.submitMessage("followUp");
    expect(h.posts[0].body).toMatchObject({ action: "answer", text: "The second" });
    await h.agent("slow");
    h.posts[0].finish(status === 204 ? new Response(null, { status }) : new Response(JSON.stringify({ error: "stale" }), { status })); await pending;
    await h.agent("shop"); await h.open(23); expect(h.box()).toBe(status === 204 ? "" : "The second");
  }
});

it("gh#308: text typed while the agent loads is kept with the conversation's saved draft", async () => {
  const h = draftHost(); await h.ready();
  h.page.ui.draft = "Saved"; await h.agent("slow");
  h.page.selectAgent("shop"); h.page.ui.draft = "Typed early"; await h.ready();
  expect(h.box()).toBe("Saved\n\nTyped early");
  await h.open(23); expect(h.box()).toBe(""); await h.open(1); expect(h.box()).toBe("Saved\n\nTyped early");
});

it("gh#308: text typed while the agent loads stays apart from a message still in flight, and joins it only when the send fails", async () => {
  for (const status of [204, 503]) {
    const h = draftHost(); await h.ready();
    h.page.ui.draft = "In flight";
    const pending = h.page.submitMessage("followUp");
    await h.agent("slow"); h.page.selectAgent("shop"); h.page.ui.draft = "Typed early"; await h.ready();
    expect(h.box()).toBe("Typed early");
    h.posts[0].finish(new Response(status === 204 ? null : JSON.stringify({ error: "offline" }), { status })); await pending;
    expect(h.page.ui.draft).toBe(status === 204 ? "Typed early" : "In flight\n\nTyped early");
  }
});

it("gh#308: a restart of the agent keeps the unsent draft and clears a sent one", async () => {
  for (const sent of [false, true]) {
    const h = draftHost(); await h.ready();
    h.page.ui.draft = "Across a restart";
    const pending = sent ? h.page.submitMessage("followUp") : undefined;
    h.page.setRoster([{ id: "shop", state: "starting", phase: "opening", generation: 1 }]);
    if (sent) { h.posts[0].finish(new Response(null, { status: 204 })); await pending; }
    await h.page.refresh(); await h.ready(); await h.open(23); await h.open(1);
    expect(h.box()).toBe(sent ? "" : "Across a restart");
  }
});

it("gh#308: starting a new conversation keeps the composer's draft in the one it left", async () => {
  const h = draftHost(); await h.ready();
  h.page.ui.draft = "Still unsent";
  const click = (name: string) => nodes(h.page.app).find((node) => node.tagName === "BUTTON" && node.textContent === name)!.listeners.click[0]({});
  click("New conversation");
  h.page.app.querySelector("#new-chat-text")!.listeners.input[0]({ target: { value: "Hello" } });
  nodes(h.page.app).find((node) => node.tagName === "FORM" && node.querySelector("#new-chat-text"))!.listeners.submit[0]({ preventDefault() {} });
  h.posts[0].finish(new Response(JSON.stringify({ id: 9 }), { status: 200 })); await h.ready(); await h.ready();
  expect(h.page.location.search).toBe("?c=9"); expect(h.box()).toBe("");
  await h.open(1); expect(h.box()).toBe("Still unsent");
});

it("gh#308: a message still in flight is not overwritten by a second switch, and returns only if its send fails", async () => {
  for (const [status, typed] of [[503, "Typed early"], [503, ""], [204, "Typed early"], [204, ""]] as const) {
    const h = draftHost(); await h.ready();
    h.page.ui.draft = "In flight";
    const pending = h.page.submitMessage("followUp");
    await h.agent("slow"); h.page.selectAgent("shop"); h.page.ui.draft = "Typed early"; await h.ready();
    h.page.ui.draft = typed; await h.open(23); await h.open(1);
    expect(h.box()).toBe(typed || "In flight");
    await h.agent("slow");
    h.posts[0].finish(new Response(status === 204 ? null : JSON.stringify({ error: "offline" }), { status })); await pending;
    await h.agent("shop");
    expect(h.box()).toBe([status === 204 ? "" : "In flight", typed].filter(Boolean).join("\n\n"));
  }
});

it("gh#308: a sent answer does not join words typed while the agent loads", async () => {
  const h = draftHost(true, 23); await h.ready(); await h.ready();
  h.page.ui.draft = "The second";
  const pending = h.page.submitMessage("followUp");
  expect(h.posts[0].body).toMatchObject({ action: "answer", text: "The second" });
  void h.page.submitMessage("followUp");
  expect(h.posts).toHaveLength(1);
  await h.agent("slow"); h.page.selectAgent("shop"); h.page.ui.draft = "Typed early"; await h.ready(); await h.ready();
  expect(h.box()).toBe("Typed early");
  h.posts[0].finish(new Response(null, { status: 204 })); await pending;
  expect(h.page.ui.draft).toBe("Typed early");
  expect(h.unexpected).toEqual([]);
});

it("gh#308: an older message that fails waits for the newer one, then returns without it", async () => {
  const h = draftHost(); await h.ready();
  h.page.ui.draft = "A"; const a = h.page.submitMessage("steer");
  await h.agent("slow"); await h.agent("shop"); h.page.ui.draft = "B";
  const b = h.page.submitMessage("followUp");
  const textarea = h.page.app.querySelector("form.composer textarea")!;
  textarea.value = "B"; h.page.document.activeElement = textarea;
  h.posts[0].finish(new Response(JSON.stringify({ error: "offline" }), { status: 503 })); await a;
  expect(h.page.ui.draft).toBe("B");
  h.posts[1].finish(new Response(null, { status: 204 })); await b;
  expect(h.page.ui.draft).toBe("A");
  // A focused box is not redrawn under the operator, so its value has to be set too.
  const shown = h.page.app.querySelector("form.composer textarea")!;
  expect(shown === textarea ? shown.value : shown.textContent).toBe("A");
  expect(h.page.app.textContent).toContain("Retry keeps its ID and Steer mode");
  void h.page.submitMessage("followUp");
  expect(h.posts[2].body).toEqual(h.posts[0].body);
  expect(h.unexpected).toEqual([]);
});

it("gh#308: a restart that moves the default conversation leaves the composer's words where they were typed", async () => {
  for (const [sent, status] of [[true, 204], [true, 503], [false, 0]] as const) {
    const h = draftHost(); await h.ready();
    h.page.ui.draft = "Typed in one";
    const pending = sent ? h.page.submitMessage("followUp") : undefined;
    h.setDefault(23);
    h.page.setRoster([{ id: "shop", state: "starting", phase: "opening", generation: 1 }]);
    await h.page.refresh(); await h.ready(); await h.ready();
    if (sent) { h.posts[0].finish(new Response(status === 204 ? null : JSON.stringify({ error: "offline" }), { status })); await pending; await h.ready(); }
    expect(h.page.location.search).toBe("?c=23"); expect(h.box()).toBe("");
    await h.open(1); expect(h.box()).toBe(status === 204 ? "" : "Typed in one");
    expect(h.unexpected).toEqual([]);
  }
});

it("gh#308: a failed message joined to new words no longer promises that a retry keeps its ID", async () => {
  const h = draftHost(); await h.ready();
  h.page.ui.draft = "In flight"; const a = h.page.submitMessage("steer");
  await h.agent("slow"); h.page.selectAgent("shop"); h.page.ui.draft = "Typed early"; await h.ready();
  h.posts[0].finish(new Response(JSON.stringify({ error: "offline" }), { status: 503 })); await a;
  expect(h.page.ui.draft).toBe("In flight\n\nTyped early");
  h.page.render();
  expect(h.page.app.textContent).not.toContain("Retry keeps its ID");
  expect(h.page.app.textContent).toContain("send the earlier words alone");
  h.page.ui.draft = "In flight";
  void h.page.submitMessage("followUp");
  expect(h.posts[1].body).toEqual(h.posts[0].body);
});

it("gh#308: words typed while another conversation loads belong to that conversation", async () => {
  const h = draftHost(); await h.ready();
  h.page.ui.draft = "For one";
  h.page.navigate({ ...h.page.destination(), conversation: 23 }); h.page.ui.draft = "For twenty-three"; await h.ready();
  expect(h.box()).toBe("For twenty-three");
  await h.open(1); expect(h.box()).toBe("For one");
  expect(h.unexpected).toEqual([]);
});

it("gh#308: words typed on a conversation link while its agent starts stay with that conversation after Back", async () => {
  const h = draftHost(false, 1, "/agents/shop?c=23", true); await h.ready();
  expect(h.page.app.textContent).toContain("Waiting for this agent to be ready");
  expect(h.box()).toBe("");
  h.page.ui.draft = "For twenty-three"; await h.agent("slow");
  h.page.history.back(); await h.ready(); await h.shop("ready");
  expect(h.page.location.search).toBe("?c=23"); expect(h.box()).toBe("For twenty-three");
  await h.open(null); expect(h.box()).toBe("");
  await h.open(23); expect(h.box()).toBe("For twenty-three");
  expect(h.posts).toEqual([]); expect(h.unexpected).toEqual([]);
});

it("gh#308: words typed on a first load without a conversation go to the default one", async () => {
  const h = draftHost(false, 1, "/agents/shop", true); await h.ready();
  h.page.ui.draft = "No conversation named"; await h.shop("ready");
  expect(h.box()).toBe("No conversation named");
  await h.open(23); expect(h.box()).toBe(""); await h.open(1); expect(h.box()).toBe("No conversation named");
  expect(h.unexpected).toEqual([]);
});

it("gh#308: words typed on a link to a missing conversation stay reachable", async () => {
  for (const away of [false, true]) {
    const h = draftHost(false, 1, "/agents/shop?c=99", true); await h.ready();
    h.page.ui.draft = "Still reachable";
    if (away) { await h.agent("slow"); h.page.history.back(); await h.ready(); }
    await h.shop("ready");
    expect(h.page.app.textContent).toContain("Open this agent's default conversation");
    await h.open(null); expect(h.box()).toBe("Still reachable");
    expect(h.unexpected).toEqual([]);
  }
});

it("gh#308: words typed in a shown conversation stay with it when it leaves the list", async () => {
  const h = draftHost(); await h.ready(); await h.open(23);
  h.page.ui.draft = "Belongs to twenty-three";
  const row = h.rows[23]; delete h.rows[23];
  await h.shop("starting"); await h.shop("ready");
  expect(h.page.app.textContent).toContain("Open this agent's default conversation");
  await h.open(null); expect(h.box()).toBe("");
  h.rows[23] = row; await h.open(23); expect(h.box()).toBe("Belongs to twenty-three");
  expect(h.unexpected).toEqual([]);
});


// A refusal as the host sends it: the name in a header, the sentence in the body.
const refusedBy = (status: number, name: string, error = "reworded") => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", "x-console-refusal": name } });

it("console refusals (AGENTS.md, Every console refusal has a name): a named 500 for a missing transcript opens the missing notice and an unnamed 500 with the same words does not", async () => {
  for (const named of [true, false]) {
    for (const away of [false, true]) {
      const h = draftHost(false, 1, "/agents/shop?c=99", true); await h.ready();
      h.answer99(() => named ? refusedBy(500, "no_conversation", "no conversation 99") : new Response(JSON.stringify({ error: "no conversation 99" }), { status: 500 }));
      h.page.ui.draft = "Still reachable";
      if (away) { await h.agent("slow"); await h.shop("ready"); await h.agent("shop"); }
      else {
        await h.shop("ready");
        expect(h.page.app.textContent.includes("Open this agent's default conversation")).toBe(named);
        expect((h.page.ui as unknown as { error: string }).error).toBe(named ? "" : "no conversation 99");
        await h.open(null);
      }
      expect(h.page.ui.draft).toBe(named ? "Still reachable" : "");
      expect(h.unexpected).toEqual([]);
    }
  }
});

const newChatForm = (h: ReturnType<typeof draftHost>) => {
  const click = (name: string) => nodes(h.page.app).find((node) => node.tagName === "BUTTON" && node.textContent === name)!.listeners.click[0]({});
  const field = () => h.page.app.querySelector("#new-chat-text");
  const type = (value: string) => field()!.listeners.input[0]({ target: { value } });
  const title = (value: string) => h.page.app.querySelector('[data-focus="new-title"]')!.listeners.input[0]({ target: { value } });
  const submit = () => h.page.app.querySelector("form.new-chat")!.listeners.submit[0]({ preventDefault() {} });
  return { click, field, type, title, submit };
};

it("gh#309: unsent words of the New conversation form return with their agent", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation"); f.title("Launch"); f.type("Plan the launch");
  await h.agent("slow"); expect(f.field()).toBeNull();
  await h.agent("shop");
  expect(f.field()?.textContent).toBe("Plan the launch");
  expect(h.page.app.querySelector('[data-focus="new-title"]')!.getAttribute("value")).toBe("Launch");
  expect(h.box()).toBe(""); expect(h.posts).toEqual([]); expect(h.unexpected).toEqual([]);
});

it("gh#309: opening another conversation closes the New conversation form and keeps its words", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation"); f.type("Plan the launch");
  // A row click, not navigate(): only openConversation closes the form.
  (h.page as unknown as { openConversation: (id: number) => void }).openConversation(23); await h.ready();
  expect(f.field()).toBeNull(); expect(h.box()).toBe("");
  f.click("New conversation"); expect(f.field()?.textContent).toBe("Plan the launch");
  f.click("Cancel"); f.click("New conversation"); expect(f.field()?.textContent).toBe("");
});

it("gh#309: started words do not come back, wherever the operator is when the host answers", async () => {
  for (const away of [false, true]) {
    const h = draftHost(); await h.ready(); const f = newChatForm(h);
    f.click("New conversation"); f.type("Start once"); f.submit();
    if (away) await h.agent("slow");
    h.posts[0].finish(new Response(JSON.stringify({ id: 9 }), { status: 201 })); await h.ready(); await h.ready();
    if (away) { expect(h.page.ui.agent).toBe("slow"); await h.agent("shop"); expect(f.field()).toBeNull(); }
    f.click("New conversation"); expect(f.field()?.textContent).toBe("");
    expect(h.posts).toHaveLength(1);
  }
});

it("gh#309: a start that fails after the operator left shows its words, reason and request ID again", async () => {
  for (const leave of ["agent", "conversation"]) {
    const h = draftHost(); await h.ready(); const f = newChatForm(h);
    f.click("New conversation"); f.type("Try again"); f.submit();
    if (leave === "agent") await h.agent("slow"); else { (h.page as unknown as { openConversation: (id: number) => void }).openConversation(23); await h.ready(); }
    h.posts[0].finish(new Response(JSON.stringify({ error: "offline" }), { status: 503 })); await h.ready();
    if (leave === "agent") { expect(f.field()).toBeNull(); await h.agent("shop"); }
    expect(f.field()?.textContent).toBe("Try again");
    expect(h.page.app.querySelector("form.new-chat .error")!.textContent).toContain("keeps its request ID");
    f.submit(); expect(h.posts[1].body).toEqual(h.posts[0].body);
  }
});

it("gh#309: words changed while a start is in flight stay after it succeeds", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation"); f.type("First"); f.submit(); f.type("Second");
  h.posts[0].finish(new Response(JSON.stringify({ id: 9 }), { status: 201 })); await h.ready(); await h.ready();
  expect(h.page.location.search).toBe("?c=9");
  f.click("New conversation"); expect(f.field()?.textContent).toBe("Second");
  // Even the words already started get a new request ID: the old one would start nothing.
  f.type("First"); f.submit(); expect(h.posts[1].body.text).toBe("First"); expect(h.posts[1].body.requestId).not.toBe(h.posts[0].body.requestId);
});

const offline = () => new Response(JSON.stringify({ error: "offline" }), { status: 503 });
const made = () => new Response(JSON.stringify({ id: 9 }), { status: 201 });

it("gh#362: words changed and changed back after unclear starts keep the first request ID, so one chat starts", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation");
  for (const [n, words] of ["First", "Second", "First"].entries()) {
    f.type(words); f.submit();
    h.posts[n].finish(offline()); await h.ready();
  }
  expect(h.posts.map((post) => post.body.text)).toEqual(["First", "Second", "First"]);
  expect(h.posts[2].body.requestId).toBe(h.posts[0].body.requestId);
  expect(h.posts[1].body.requestId).not.toBe(h.posts[0].body.requestId);
  expect(h.unexpected).toEqual([]);
});

it("gh#362: words typed again after Cancel keep the request ID of their unclear start", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation"); f.type("Once"); f.submit();
  h.posts[0].finish(offline()); await h.ready();
  f.click("Cancel"); f.click("New conversation"); f.type("Once"); f.title("Named"); f.submit();
  expect(h.posts[1].body).toEqual({ requestId: h.posts[0].body.requestId, text: "Once", title: "Named" });
  h.posts[1].finish(made()); await h.ready(); await h.ready();
  expect(h.page.location.search).toBe("?c=9");
  expect(h.unexpected).toEqual([]);
});

it("gh#362: words cancelled and typed again while their start is on its way start once and do not come back", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation"); f.type("Once"); f.submit();
  f.click("Cancel"); f.click("New conversation"); f.type("Once"); f.submit(); await h.ready();
  expect(h.posts).toHaveLength(1);
  h.posts[0].finish(made()); await h.ready(); await h.ready();
  expect(h.page.location.search).toBe("?c=9");
  f.click("New conversation"); expect(f.field()?.textContent).toBe("");
  expect(h.unexpected).toEqual([]);
});

it("gh#362: a late reply leaves a new form that was never sent as it is, though it holds the sent words", async () => {
  for (const [reply, search] of [[made, "?c=9"], [offline, ""]] as const) {
    const h = draftHost(); await h.ready(); const f = newChatForm(h);
    const form = () => [h.page.app.querySelector('[data-focus="new-title"]')?.getAttribute("value"), f.field()?.textContent, h.page.app.querySelector("form.new-chat .error")?.textContent];
    f.click("New conversation"); f.type("Once"); f.submit();
    f.click("Cancel"); f.click("New conversation"); f.type("Once"); f.title("Later");
    h.posts[0].finish(reply()); await h.ready(); await h.ready();
    expect(h.posts).toHaveLength(1);
    expect(h.page.location.search).toBe(search);
    if (search) f.click("New conversation");
    expect(form()).toEqual(["Later", "Once", ""]);
    expect(h.unexpected).toEqual([]);
  }
});

const NEW_CHAT_FIELDS = [["new-title", "", ["Named later"]], ["new-text", "Once", ["Other words", "Once\n"]]] as const;

const newChatState = (h: ReturnType<typeof draftHost>) => {
  const card = h.page.app.querySelector("form.new-chat")!;
  const inputs = nodes(card).filter((node) => ["INPUT", "TEXTAREA", "SELECT"].includes(node.tagName));
  return {
    fields: inputs.map((node) => node.getAttribute("data-focus")),
    values: inputs.map((node) => (node.tagName === "TEXTAREA" ? node.textContent : node.getAttribute("value")) ?? ""),
    failed: card.querySelector(".error")!.textContent.includes("keeps its request ID"),
  };
};

const newChatEdits = NEW_CHAT_FIELDS.flatMap(([field, , values]) => values.map((later) => ({ field, later })));
const afterStartCases = ["the sending form", "a second form"].flatMap((form) => [undefined, ...newChatEdits].flatMap((edit) => [true, false].map((confirmed) => ({ form, edit, confirmed, changed: edit ? `${edit.field} to ${JSON.stringify(edit.later)}` : "nothing" }))));

it.each(afterStartCases)("gh#362: after the Start of $form, changed $changed, confirmed $confirmed: a reply clears the form only when nothing changed", async ({ form, edit, confirmed }) => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation");
  expect(newChatState(h).fields).toEqual(NEW_CHAT_FIELDS.map(([field]) => field));
  f.type("Once"); f.submit();
  if (form === "a second form") { f.click("Cancel"); f.click("New conversation"); f.type("Once"); f.submit(); }
  if (edit) h.page.app.querySelector(`[data-focus="${edit.field}"]`)!.listeners.input[0]({ target: { value: edit.later } });
  h.posts[0].finish(confirmed ? made() : offline()); await h.ready(); await h.ready();
  expect(h.posts).toHaveLength(1);
  if (confirmed) { expect(h.page.location.search).toBe("?c=9"); f.click("New conversation"); }
  expect(newChatState(h).values).toEqual(confirmed && !edit ? ["", ""] : NEW_CHAT_FIELDS.map(([field, sent]) => edit?.field === field ? edit.later : sent));
  expect(newChatState(h).failed).toBe(!confirmed && (form === "the sending form" || !edit));
  expect(h.unexpected).toEqual([]);
});

it("gh#362: a second form that pressed Start with another title keeps it, because no request carried it", async () => {
  for (const confirmed of [true, false]) {
    const h = draftHost(); await h.ready(); const f = newChatForm(h);
    f.click("New conversation"); f.type("Once"); f.submit();
    f.click("Cancel"); f.click("New conversation"); f.type("Once"); f.title("Never carried"); f.submit();
    h.posts[0].finish(confirmed ? made() : offline()); await h.ready(); await h.ready();
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0].body).not.toHaveProperty("title");
    if (confirmed) f.click("New conversation");
    expect(newChatState(h)).toMatchObject({ values: ["Never carried", "Once"], failed: !confirmed });
    expect(h.unexpected).toEqual([]);
  }
});

it("gh#362: a failed start writes nothing on a second form that sent other words", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation"); f.type("Once"); f.submit();
  f.click("Cancel"); f.click("New conversation"); f.type("Other"); f.submit();
  h.posts[0].finish(offline()); await h.ready();
  expect(newChatState(h)).toMatchObject({ values: ["", "Other"], failed: false });
  expect(h.unexpected).toEqual([]);
});

it("gh#362: a start that fails after its words were cancelled and typed again says so on the second form that sent them", async () => {
  const h = draftHost(); await h.ready(); const f = newChatForm(h);
  f.click("New conversation"); f.type("Once"); f.submit();
  f.click("Cancel"); f.click("New conversation"); f.type("Once"); f.submit();
  h.posts[0].finish(offline()); await h.ready();
  expect(h.page.app.querySelector("form.new-chat .error")!.textContent).toContain("keeps its request ID");
  f.submit(); expect(h.posts[1].body).toEqual(h.posts[0].body);
  expect(h.unexpected).toEqual([]);
});

it("gh#362: a refused answer keeps its request ID, its words and the page's conflict notice on a retry", async () => {
  const h = draftHost(true, 23); await h.ready(); await h.ready();
  h.page.ui.draft = "The second";
  const first = h.page.submitMessage("followUp");
  h.setRevision(13);
  h.posts[0].finish(refusedBy(409, "conversations_changed")); await first;
  expect(h.page.app.textContent).toContain("The conversation list changed first");
  expect(h.page.ui.draft).toBe("The second");
  const retry = h.page.submitMessage("followUp");
  expect(h.posts[0].body.revision).toBe(12);
  expect(h.posts[1]).toMatchObject({ path: "/api/agents/shop/conversations/23", body: { ...h.posts[0].body, revision: 13 } });
  h.posts[1].finish(new Response(null, { status: 204 })); await retry;
  expect(h.page.ui.draft).toBe("");
  expect(h.unexpected).toEqual([]);
});

it("gh#311: words typed on a link to a missing conversation return in the default one after an agent switch", async () => {
  const h = draftHost(false, 23, "/agents/shop?c=99", true); await h.ready();
  h.page.ui.draft = "Where did I go"; await h.agent("slow"); await h.agent("shop");
  await h.shop("ready"); await h.ready();
  expect(h.page.location.search).toBe("?c=23"); expect(h.box()).toBe("Where did I go");
  await h.open(1); expect(h.box()).toBe(""); await h.open(23); expect(h.box()).toBe("Where did I go");
  expect(h.posts).toEqual([]); expect(h.unexpected).toEqual([]);
});

it("gh#311: words typed on a link to a conversation that exists stay there after an agent switch", async () => {
  const h = draftHost(false, 1, "/agents/shop?c=23", true); await h.ready();
  h.page.ui.draft = "For twenty-three"; await h.agent("slow"); await h.agent("shop");
  await h.shop("ready"); await h.ready();
  expect(h.box()).toBe("");
  // The host said once that it exists, so a later 404 (the list hid it) moves nothing.
  const hidden = h.rows[23]; delete h.rows[23];
  await h.agent("slow"); await h.agent("shop"); await h.ready();
  expect(h.box()).toBe("");
  h.rows[23] = hidden;
  await h.open(23); expect(h.box()).toBe("For twenty-three");
  expect(h.posts).toEqual([]); expect(h.unexpected).toEqual([]);
});

it("gh#311: an unclear answer about a linked conversation moves nothing, and the next visit asks again", async () => {
  const h = draftHost(false, 1, "/agents/shop?c=99", true); await h.ready();
  h.page.ui.draft = "Not lost"; h.setFault(503); await h.agent("slow"); await h.agent("shop");
  await h.shop("ready"); await h.ready();
  expect(h.page.ui.draft).toBe(""); expect(h.box()).toBe("");
  h.setFault(0); await h.agent("slow"); await h.agent("shop"); await h.ready();
  const shown = h.page.app.querySelector("form.composer textarea")!;
  expect([h.page.ui.draft, shown.value || shown.textContent]).toEqual(["Not lost", "Not lost"]); expect(h.unexpected).toEqual([]);
});

it("gh#309: the New conversation form of one agent never shows or sends the words of another", async () => {
  const h = draftHost(); await h.ready(); await h.slowReady(); const f = newChatForm(h);
  f.click("New conversation"); f.type("For shop");
  await h.agent("slow"); await h.ready(); expect(f.field()).toBeNull();
  f.click("New conversation"); expect(f.field()?.textContent).toBe(""); f.type("For slow"); f.submit();
  expect(h.posts.map((post) => [post.path, post.body.text])).toEqual([["/api/agents/slow/conversations", "For slow"]]);
  await h.agent("shop"); expect(f.field()?.textContent).toBe("For shop"); expect(h.unexpected).toEqual([]);
});

it("gh#311: words of a missing conversation wait for the default one when the operator returns to another by link", async () => {
  const h = draftHost(false, 23, "/agents/shop?c=99", true); await h.ready();
  h.page.ui.draft = "For the default"; await h.agent("slow"); await h.shop("ready");
  h.page.navigate({ ...h.page.destination(), agent: "shop", conversation: 1 } as never); await h.ready(); await h.ready();
  expect(h.page.ui.draft).toBe(""); expect(h.box()).toBe("");
  await h.open(null); await h.ready();
  expect(h.page.location.search).toBe("?c=23"); expect(h.page.ui.draft).toBe("For the default");
  expect(h.unexpected).toEqual([]);
});

it("gh#311: a late answer about a missing conversation never puts its words in another agent or conversation", async () => {
  for (const go of ["agent", "conversation"]) {
    const h = draftHost(false, 1, "/agents/shop?c=99", true); await h.ready();
    h.page.ui.draft = "Late"; const release = h.hold99(); await h.agent("slow"); await h.agent("shop");
    await h.shop("ready"); await h.ready();
    if (go === "agent") await h.agent("slow"); else await h.open(23);
    release(); await h.ready();
    expect(go === "agent" ? h.page.ui.draft : h.box()).toBe("");
    if (go === "agent") await h.agent("shop"); else await h.open(1);
    expect(h.box()).toBe("Late"); expect(h.unexpected).toEqual([]);
  }
});

it("polls the roster while a selected detail is hung and ignores its late response after cancellation", async () => {
  let roster: { id: string; state: string; generation: number; reason?: string }[] = [{ id: 'shop', state: 'ready', generation: 3 }];
  let finish!: (response: Response) => void;
  let signal: AbortSignal | null | undefined;
  const paths: string[] = [];
  const page = bootPage((path, init) => {
    paths.push(String(path));
    if (path === '/api/agents') return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: roster })));
    if (path === '/api/agents/shop') { signal = (init as RequestInit).signal; return new Promise<Response>((resolve) => { finish = resolve; }); }
    return new Promise<never>(() => {});
  });
  page.setRoster(roster);
  await page.refresh();
  roster = [{ id: 'shop', state: 'stopped', generation: 4, reason: 'Cancelled' }];
  await page.refresh();
  expect(paths.filter((path) => path === '/api/agents')).toHaveLength(2);
  expect(signal?.aborted).toBe(true);
  finish(new Response(JSON.stringify(demoView())));
  await settle();
  expect(page.app.textContent).toContain('Agent stopped');
  expect(page.app.textContent).not.toContain('Budget');
});

it("refreshes roster labels without replacing a focused ready draft", () => {
  const page = bootPage(); page.setView(demoView()); page.render();
  const textarea = page.app.querySelector('textarea')!;
  page.document.activeElement = textarea; textarea.value = page.ui.draft = 'Keep typing';
  textarea.selectionStart = 2; textarea.selectionEnd = 6;
  page.setRoster([{ id: 'shop', state: 'ready', generation: 0 }, { id: 'other', state: 'stopped', generation: 2, reason: 'Failed' }]);
  expect(page.app.querySelector('textarea')).toBe(textarea);
  expect([textarea.value, textarea.selectionStart, textarea.selectionEnd]).toEqual(['Keep typing', 2, 6]);
  expect(page.app.textContent).toContain('other · stopped');
});

it("keeps a missing selected folder instead of silently showing another agent", () => {
  const page = bootPage(); page.setView(demoView()); page.render(); page.ui.draft = 'Shop only';
  page.setRoster([{ id: 'other', state: 'ready', generation: 1 }]);
  expect(page.app.textContent).toContain('agents/shop/');
  expect(page.app.textContent).toContain('Agent unavailable');
  expect(page.app.textContent).not.toContain('Budget');
  expect(page.ui.draft).toBe('Shop only');
});

it("ignores a late SSE view from an older generation", async () => {
  let push!: (chunk: string) => void;
  const page = bootPage((path) => String(path).endsWith('/stream') ? Promise.resolve(new Response(new ReadableStream<Uint8Array>({ start(controller) { push = (chunk) => controller.enqueue(new TextEncoder().encode(chunk)); } }))) : new Promise<never>(() => {}));
  page.setRoster([{ id: 'shop', state: 'ready', generation: 1 }]);
  await settle();
  page.setRoster([{ id: 'shop', state: 'stopped', generation: 2, reason: 'Cancelled' }]);
  push('event: view\ndata: ' + JSON.stringify(demoView()) + '\n\n');
  await settle();
  expect(page.app.textContent).toContain('Agent stopped');
  expect(page.app.textContent).not.toContain('Budget');
});

it("Ctrl+S admits a steer and prevents Save Page rather than sending a follow-up", () => {
  const requests: { path: string; body: string }[] = [];
  const page = bootPage((path?: unknown, init?: unknown) => {
    requests.push({ path: String(path), body: (init as { body: string }).body });
    return new Promise<never>(() => {});
  });
  page.setView(demoView());
  page.ui.draft = 'Hold off on bids';
  const form = nodes(page.timelineTab()).find((node) => node.tagName === 'FORM')!;
  const textarea = nodes(form).find((node) => node.tagName === 'TEXTAREA')!;
  let prevented = false;
  textarea.listeners.keydown[0]({ key: 's', ctrlKey: true, preventDefault() { prevented = true; }, currentTarget: { form: { requestSubmit() { form.listeners.submit[0]({ preventDefault() {} }); } } } });
  expect(prevented).toBe(true);
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0].body)).toMatchObject({ text: 'Hold off on bids', steer: true });
});

it("keeps one in-flight admission and its initial mode when the operator changes send keys", () => {
  const requests: unknown[] = [];
  const page = bootPage((_path?: unknown, init?: unknown) => {
    requests.push(JSON.parse((init as { body: string }).body));
    return new Promise<never>(() => {});
  });
  page.setView(demoView());
  page.ui.draft = 'Same draft';
  const form = nodes(page.timelineTab()).find((node) => node.tagName === 'FORM')!;
  const textarea = nodes(form).find((node) => node.tagName === 'TEXTAREA')!;
  form.listeners.submit[0]({ preventDefault() {} });
  textarea.listeners.keydown[0]({ key: 's', metaKey: true, preventDefault() {} });
  expect(requests).toHaveLength(1);
  expect(requests[0]).not.toHaveProperty('steer');
});

it("shows the oldest-first mixed queue outside the sticky composer, with Steer only on follow-ups", () => {
  const page = bootPage();
  page.setView({ ...demoView(), queuedMessages: [
    { requestId: 'first', text: '<img src=x onerror=alert(1)>', mode: 'followUp' },
    { requestId: 'second', text: 'Go next', mode: 'steer' },
  ] });
  const tab = page.timelineTab();
  const all = nodes(tab);
  const queue = all.find((node) => node.getAttribute('id') === 'queued-messages');
  expect(queue).toBeDefined();
  expect(nodes(queue!).filter((node) => node.tagName === 'BUTTON')).toHaveLength(3);
  expect(queue!.querySelectorAll('.queue-promote')).toHaveLength(1);
  expect(queue!.querySelectorAll('.queue-withdraw')).toHaveLength(2);
  for (const row of queue!.querySelectorAll('.queue-row')) {
    const withdraw = row.querySelector('.queue-withdraw')!;
    expect(withdraw.textContent).toBe('Withdraw');
    expect(withdraw.getAttribute('type')).toBe('button');
    expect(withdraw.getAttribute('aria-describedby')).toBe(row.querySelector('.queue-text')!.getAttribute('id'));
    expect(withdraw.getAttribute('aria-disabled')).toBe('false');
  }
  expect(nodes(queue!).filter((node) => node.getAttribute('class') === 'queue-text').map((node) => node.children)).toEqual([
    ['<img src=x onerror=alert(1)>'], ['Go next'],
  ]);
  expect(nodes(all.find((node) => node.tagName === 'FORM')!).includes(queue!)).toBe(false);
});

it("counts operator messages already in Pi's inbox in the paused waiting summary", () => {
  const page = bootPage();
  page.setView({ ...demoView(), events: { event: { kind: 'admitted' } }, queuedMessages: [
    { requestId: 'first', text: 'Queued follow-up', mode: 'followUp' },
    { requestId: 'second', text: 'Queued steer', mode: 'steer' },
  ] });
  expect(nodes(page.timelineTab()).find((node) => node.getAttribute('class') === 'note')?.textContent).toContain('3 waiting');
});

it("shows the paused waiting count the timeline shows, from queued messages and admitted events", () => {
  const page = bootPage();
  page.setView({ ...demoView(), events: { event: { kind: 'admitted' } }, queuedMessages: [{ requestId: 'placed', text: 'Placed in the Pi inbox', mode: 'followUp' }] });
  const header = page.header().flatMap((node) => node ? nodes(node) : []).map((node) => node.textContent);
  expect(header).toContain('paused · 2 waiting');
  expect(nodes(page.timelineTab()).find((node) => node.getAttribute('class') === 'note')?.textContent).toContain('2 waiting');
});

it("groups a bond posting under the tasks the agent is working on", () => {
  const page = bootPage();
  const id = '33333333-3333-4333-8333-333333333333';
  page.setView({ ...demoView(), timeline: [{ id: 'turn-1', kind: 'poll', at: 1, text: 'Check', replies: [{ text: '', calls: [], tasks: [{ id, via: 'bond_post' }] }] }] });
  const panel = nodes(page.timelineTab()).filter((node) => node.textContent.startsWith('WORKING ON'));
  expect(panel.map((node) => node.textContent)).toContain('WORKING ON · 1');
});

it("retains a failed send's ID and mode across retry keys, but edits create a new identity", async () => {
  const requests: { requestId: string; text: string; steer?: boolean }[] = [];
  const page = bootPage((_path, init) => { requests.push(JSON.parse((init as { body: string }).body)); return Promise.reject(new Error('offline')); });
  page.setView(demoView()); page.ui.draft = 'Original';
  await page.submitMessage('steer'); await page.submitMessage('followUp');
  expect(requests[1]).toEqual(requests[0]); expect(requests[0].steer).toBe(true);
  nodes(page.timelineTab()).find((node) => node.tagName === 'TEXTAREA')!.listeners.input[0]({ target: { value: 'Edited' } });
  await page.submitMessage('followUp');
  expect(requests[2].requestId).not.toBe(requests[0].requestId); expect(requests[2]).not.toHaveProperty('steer'); expect(page.ui.draft).toBe('Edited');
});

it("Enter and Send follow up, while Shift+Enter and IME Enter do not submit", () => {
  const requests: unknown[] = [];
  const page = bootPage((_path, init) => { requests.push(JSON.parse((init as { body: string }).body)); return new Promise<never>(() => {}); });
  page.setView(demoView()); page.ui.draft = 'Follow up';
  const form = nodes(page.timelineTab()).find((node) => node.tagName === 'FORM')!;
  const textarea = nodes(form).find((node) => node.tagName === 'TEXTAREA')!;
  const key = (extra: object) => textarea.listeners.keydown[0]({ key: 'Enter', preventDefault() {}, currentTarget: { form: { requestSubmit() { form.listeners.submit[0]({ preventDefault() {} }); } } }, ...extra });
  key({ shiftKey: true }); key({ isComposing: true }); expect(requests).toHaveLength(0);
  key({}); form.listeners.submit[0]({ preventDefault() {} });
  expect(requests).toHaveLength(1); expect(requests[0]).not.toHaveProperty('steer');
});

it("updates queues while typing without replacing the textarea or stable queue controls", () => {
  const page = bootPage(), followUp = { requestId: 'first', text: 'Oldest', mode: 'followUp' };
  page.setView({ ...demoView(), queuedMessages: [followUp] }); page.render();
  const textarea = page.app.querySelector('textarea')!, originalButton = page.app.querySelector('.queue-promote');
  page.document.activeElement = textarea; page.ui.draft = 'Typing a new draft'; textarea.value = page.ui.draft; textarea.selectionStart = 4; textarea.selectionEnd = 9;
  page.setView({ ...demoView(), queuedMessages: [followUp, { requestId: 'second', text: 'New steer', mode: 'steer' }] }); page.render();
  expect(page.app.querySelectorAll('.queue-row')).toHaveLength(2); expect(page.app.querySelector('.queue-promote')).toBe(originalButton);
  expect(page.app.querySelector('textarea')).toBe(textarea); expect(page.document.activeElement).toBe(textarea);
  expect([textarea.value, textarea.selectionStart, textarea.selectionEnd]).toEqual(['Typing a new draft', 4, 9]);
  page.setView(demoView()); page.render(); expect(page.app.querySelectorAll('.queue-row')).toHaveLength(0);
  expect(page.app.querySelector('#queued-messages')?.hidden).toBe(true); expect(page.app.querySelector('textarea')).toBe(textarea);
});

it("hides the queued-messages band while the queue is empty, keeps the notice visible and moves focus to the composer", () => {
  const page = bootPage(), followUp = { requestId: 'first', text: 'Oldest', mode: 'followUp' };
  page.setView(demoView()); page.render();
  const section = page.app.querySelector('#queued-messages')!, textarea = page.app.querySelector('textarea')!;
  expect(section.hidden).toBe(true); expect(section.textContent).not.toContain('No queued messages.');
  expect(section.contains(page.app.querySelector('.queue-notice'))).toBe(false);
  page.document.activeElement = textarea; page.ui.draft = 'Typing';
  page.setView({ ...demoView(), queuedMessages: [followUp] }); page.render();
  expect(page.app.querySelector('#queued-messages')).toBe(section); expect(section.hidden).toBe(false); expect(section.querySelector('.band')).toBeNull();
  page.document.activeElement = page.app.querySelector('.queue-promote'); const focused = textarea.focusCalls.length;
  page.setView(demoView()); page.render();
  expect(textarea.focusCalls).toHaveLength(focused + 1); expect(page.app.querySelector('#queued-messages')?.hidden).toBe(true);
});

it("serializes paused promotion and reports placement and stale-row races as notices", async () => {
  for (const status of [409, 404]) {
    const requests: string[] = []; let resolve!: (response: Response) => void;
    const page = bootPage((path, init) => {
      if ((init as { method: string }).method === 'POST') { requests.push(String(path)); return new Promise<Response>((done) => { resolve = done; }); }
      return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
    });
    page.setView({ ...demoView(), queuedMessages: [{ requestId: 'stable-id', text: 'Visible', mode: 'followUp' }] }); page.render(); page.ui.draft = 'Unrelated draft';
    const first = page.promoteMessage('stable-id', 'shop'), second = page.promoteMessage('stable-id', 'shop');
    expect(requests).toEqual(['/api/agents/shop/steer/stable-id']); expect(page.app.querySelector('.queue-promote')?.getAttribute('aria-disabled')).toBe('true');
    resolve(new Response(JSON.stringify({ error: status === 409 ? 'The agent already has this message.' : 'Queued message not found.' }), { status })); await Promise.all([first, second]);
    expect(page.app.querySelector('.queue-notice')?.textContent).toBe('The agent already has this message.');
    expect(page.app.querySelector('.message-status')?.textContent).toBe(''); expect(page.ui.draft).toBe('Unrelated draft');
  }
});

it("shows a roster error and no message box when an agent entry has no state or generation", async () => {
  for (const entry of [{ id: 'shop' }, { id: 'shop', state: 'ready' }, { id: 'shop', generation: 0 }, { id: 'shop', state: 'ready', generation: -1 }]) {
    const page = bootPage((path) => Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? { env: 'local', agents: [entry] } : demoView()))), '/', { token: 'test' });
    await page.refresh(); await settle();
    expect(page.app.textContent).toContain('Invalid agent');
    expect(page.app.querySelector('form.composer')).toBeNull();
  }
  const valid = bootPage((path) => Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] } : demoView()))), '/', { token: 'test' });
  await valid.refresh(); await settle();
  expect(valid.app.textContent).not.toContain('Invalid agent');
});

it("disables sending while the agent list is invalid, discards the draft, keeps the destination, and sends again once a valid list returns", async () => {
  const good = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }, { id: 'other', role: 'poster', state: 'ready', generation: 0 }] };
  const bad = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'stopped', generation: 1, reason: 'held' }, { id: 'other', role: 'poster', state: 'ready' }] };
  let roster: unknown = good; const posts: string[] = [];
  const page = bootPage((path, init) => {
    if ((init as RequestInit | undefined)?.method === 'POST') { posts.push(String(path)); return Promise.resolve(new Response(null, { status: 204 })); }
    return Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? roster : demoView())));
  }, '/', { token: 'test' });
  await page.refresh(); await settle();
  page.setView(demoView()); page.render();
  page.ui.draft = 'Keep this draft';
  expect(page.app.querySelector('.send')?.getAttribute('aria-disabled')).toBe('false');
  roster = bad; await page.refresh(); await settle();
  expect(page.app.textContent).toContain('Invalid agent');
  expect(page.app.textContent).toContain('Messages cannot be sent until this agent is ready');
  expect(page.app.querySelector('.send')).toBeNull();
  await page.submitMessage('steer');
  expect(posts).toEqual([]);
  expect(page.app.textContent).toContain('Unsaved changes were discarded');
  expect(page.ui.draft).toBe(''); expect(page.ui.agent).toBe('shop');
  roster = good; await page.refresh(); await settle();
  page.setView(demoView()); page.render();
  expect(page.app.querySelector('.send')?.getAttribute('aria-disabled')).toBe('false');
  expect(page.ui.draft).toBe(''); expect(page.ui.agent).toBe('shop');
  page.ui.draft = 'Fresh text'; await page.submitMessage('followUp');
  expect(posts).toEqual(['/api/agents/shop/messages']);
});

it("drops an open Instructions edit with a discard message when the agent list turns invalid, and shows the saved text on recovery", async () => {
  const good = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] };
  const bad = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready' }] };
  let roster: unknown = good;
  const savedView = { ...demoView(), spec: { ...demoView().spec, instructions: 'Saved instructions' } };
  const page = bootPage((path) => Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? roster : savedView))));
  const saved = () => page.setView(savedView);
  saved(); page.ui.tab = 'settings'; page.render();
  nodes(page.app).find((node) => node.getAttribute('id') === 'instructions-editor')!.value = 'Typed but never blurred';
  roster = bad; await page.refresh(); await settle();
  expect(page.app.textContent).toContain('Invalid agent generation.');
  expect(page.app.textContent).toContain('Unsaved changes were discarded because the agent list was invalid.');
  roster = good; await page.refresh(); await settle();
  saved(); page.ui.tab = 'settings'; page.render();
  expect(page.app.textContent).not.toContain('Invalid agent');
  expect(page.app.textContent).not.toContain('Unsaved changes were discarded');
  expect(nodes(page.app).find((node) => node.getAttribute('id') === 'instructions-editor')!.textContent).toBe('Saved instructions');
  expect(page.ui.specDraft).toMatchObject({ instructions: 'Saved instructions' });
});

it("keeps a Settings error across an invalid and a valid agent list, and clears only the roster warning", async () => {
  const good = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] };
  const bad = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready' }] };
  let roster: unknown = good;
  const page = bootPage((path) => Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? roster : demoView()))));
  page.setView(demoView()); page.ui.tab = 'settings'; page.render();
  nodes(page.app).find((node) => node.getAttribute('id') === 'poll-interval')!.listeners.change[0]({ target: { value: '0' } });
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
  const settingsError = page.ui.error;
  expect(settingsError).toContain('Check-for-work interval');
  roster = bad; await page.refresh(); await settle();
  expect(page.app.textContent).toContain('Invalid agent generation.');
  expect(page.ui.error).toBe(settingsError);
  roster = good; await page.refresh(); await settle();
  page.setView(demoView()); page.ui.tab = 'settings'; page.render();
  expect(page.app.textContent).not.toContain('Invalid agent');
  expect(page.ui.error).toBe(settingsError);
  expect(page.app.textContent).toContain(settingsError);
});

it("hides the message draft field while the agent list is invalid and keeps it for ordinary startup", async () => {
  const good = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'stopped', generation: 1, reason: 'held' }] };
  const bad = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready' }] };
  let roster: unknown = good;
  const page = bootPage((path) => Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? roster : demoView()))), '/', { token: 'test' });
  await page.refresh(); await settle();
  expect(page.app.querySelector('textarea')).not.toBeNull();
  roster = bad; await page.refresh(); await settle();
  expect(page.app.textContent).toContain('Unsaved changes were discarded');
  expect(page.app.querySelector('textarea')).toBeNull();
  expect(page.app.querySelector('form.composer')).toBeNull();
});

it("does not throw when a pending note removal is answered after the agent list turned invalid", async () => {
  const bad = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready' }] };
  let release = (_: Response) => {}; let roster: unknown = rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 });
  const page = bootPage(async (path: unknown, init?: unknown) => {
    if (path === '/api/agents') return new Response(JSON.stringify(roster));
    if ((init as RequestInit | undefined)?.method === 'DELETE') return new Promise<Response>((resolve) => { release = resolve; });
    return new Response(JSON.stringify(demoView()));
  });
  page.setView({ ...demoView(), notes: ['First', 'Second'], notesRevision: 4 }); page.ui.tab = 'settings'; page.render();
  const removal = page.app.querySelectorAll('.reads-block')[1].querySelectorAll('.row-actions button').find((button) => button.getAttribute('aria-label') === 'Remove note 1')!.listeners.click[0]({}) as unknown as Promise<void>;
  roster = bad; await page.refresh(); await settle();
  expect(page.app.textContent).toContain('Unsaved changes were discarded');
  release(new Response(null, { status: 204 }));
  await expect(removal).resolves.toBeUndefined();
});

it("shows a late action error in its own box and keeps the roster warning", async () => {
  const bad = { env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready' }] };
  let fail = (_: Response) => {}; let roster: unknown = rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 });
  const page = bootPage(async (path: unknown, init?: unknown) => {
    if (path === '/api/agents') return new Response(JSON.stringify(roster));
    if ((init as RequestInit | undefined)?.method === 'POST') return new Promise<Response>((resolve) => { fail = resolve; });
    return new Response(JSON.stringify(demoView()));
  });
  page.setView(demoView()); page.ui.tab = 'timeline'; page.render();
  const toggle = nodes(page.app).find((node) => node.getAttribute('aria-label') === 'Freeze spending')!;
  void toggle.listeners.click[0]({});
  roster = bad; await page.refresh(); await settle();
  fail(new Response(JSON.stringify({ error: 'freeze failed' }), { status: 500 }));
  await settle();
  const boxes = page.app.querySelectorAll('.error').map((box) => box.textContent);
  expect(boxes.filter((text) => text.includes('Unsaved changes were discarded'))).toHaveLength(1);
  expect(boxes.filter((text) => text.includes('freeze failed'))).toHaveLength(1);
  expect(page.app.textContent.split('freeze failed')).toHaveLength(2);
});

it("keeps failed promotions retryable without marking the draft send failed", async () => {
  let posts = 0;
  const page = bootPage((_path, init) => { if ((init as { method: string }).method === 'POST') { posts++; return Promise.reject(new Error('offline')); } return new Promise<never>(() => {}); });
  page.setView({ ...demoView(), queuedMessages: [{ requestId: 'first', text: 'Visible', mode: 'followUp' }] }); page.render();
  await page.promoteMessage('first', 'shop'); expect(page.app.querySelector('.queue-error')?.textContent).toContain('Could not steer this message. Try again.');
  expect(page.app.querySelector('.queue-promote')?.getAttribute('aria-disabled')).toBe('false'); expect(page.app.querySelector('.message-status')?.textContent).toBe('');
  await page.promoteMessage('first', 'shop'); expect(posts).toBe(2);
});

it("sends a steer from an edited draft while a follow-up is still sending", async () => {
  const posts: { requestId: string; text: string; steer?: boolean }[] = [];
  const page = bootPage((path, init) => {
    const request = init as RequestInit;
    if (request.method === 'POST' && String(path).endsWith('/messages')) { posts.push(JSON.parse(String(request.body))); return new Promise<Response>(() => {}); }
    return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
  });
  page.setView(demoView()); page.render();
  page.ui.draft = 'first follow-up'; void page.submitMessage('followUp');
  page.ui.draft = 'urgent steer'; void page.submitMessage('steer');
  void page.submitMessage('steer');
  await Promise.resolve();
  expect(posts.map((post) => [post.text, post.steer === true])).toEqual([['first follow-up', false], ['urgent steer', true]]);
  expect(posts[0].requestId).not.toBe(posts[1].requestId);
});

it("keeps Send available for a new draft while an earlier one is still sending, and disables it for the same draft", async () => {
  const page = bootPage((path, init) => {
    const request = init as RequestInit;
    if (request.method === 'POST' && String(path).endsWith('/messages')) return new Promise<Response>(() => {});
    return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
  });
  page.setView(demoView()); page.render();
  page.ui.draft = 'A'; void page.submitMessage('followUp');
  page.render();
  expect(page.app.querySelector('.send')?.getAttribute('aria-disabled')).toBe('true');
  page.ui.draft = 'B'; page.render();
  expect(page.app.querySelector('.send')?.getAttribute('aria-disabled')).toBe('false');
  page.ui.draft = ' A '; page.render();
  expect(page.app.querySelector('.send')?.getAttribute('aria-disabled')).toBe('true');
});

it("keeps the steer disabled and confirmed when a later withdrawal of the same row fails", async () => {
  const page = bootPage((_path, init) => {
    const request = init as RequestInit;
    if (request.method === 'POST') return Promise.resolve(new Response(null, { status: 204 }));
    if (request.method === 'DELETE') return Promise.resolve(new Response(JSON.stringify({ error: 'boom' }), { status: 500 }));
    return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
  });
  page.setView({ ...demoView(), queuedMessages: [{ requestId: 'first', text: 'Visible', mode: 'followUp' }] }); page.render();
  await page.promoteMessage('first', 'shop');
  page.setView({ ...demoView(), queuedMessages: [{ requestId: 'first', text: 'Visible', mode: 'followUp' }] }); page.render();
  await page.withdrawMessage('first', 'shop');
  expect(page.app.querySelector('.queue-error')?.textContent).toContain('Could not withdraw this message.');
  expect(page.app.querySelector('.queue-promote')?.getAttribute('aria-disabled')).toBe('true');
  expect(page.app.querySelector('.queue-promote')?.textContent).toBe('Sent');
  expect(page.app.querySelector('.queue-withdraw')?.getAttribute('aria-disabled')).toBe('false');
});

it("withdraws either queue mode with one body-free DELETE and preserves an edited composer", async () => {
  for (const mode of ['followUp', 'steer']) {
    const requests: { path: string; init: RequestInit }[] = []; let finish!: (response: Response) => void;
    const page = bootPage((path, init) => {
      const request = init as RequestInit;
      if (request.method === 'DELETE') { requests.push({ path: String(path), init: request }); return new Promise<Response>((resolve) => { finish = resolve; }); }
      return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
    });
    const message = { requestId: 'stable-id', text: 'Withdraw this', mode };
    page.setView({ ...demoView(), queuedMessages: [message] }); page.render();
    const textarea = page.app.querySelector('form.composer textarea')!, button = page.app.querySelector('.queue-withdraw')!;
    page.document.activeElement = textarea; textarea.value = page.ui.draft = 'Unrelated draft'; textarea.selectionStart = 2; textarea.selectionEnd = 6;
    const first = page.withdrawMessage('stable-id', 'shop'), second = page.withdrawMessage('stable-id', 'shop');
    button.listeners.click[0]({});
    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe('/api/agents/shop/messages/stable-id');
    expect(requests[0].init.body).toBeUndefined(); expect(requests[0].init.headers).not.toHaveProperty('content-type');
    expect(button.getAttribute('aria-disabled')).toBe('true'); expect(button.disabled).toBe(false); expect(button.textContent).toBe('Withdrawing…');
    textarea.listeners.input[0]({ target: { value: 'Newer draft' } }); textarea.value = 'Newer draft';
    finish(new Response(null, { status: 204 })); await Promise.all([first, second]);
    expect(page.app.querySelector('.queue-notice')?.textContent).toBe('Message withdrawn.');
    expect(page.app.querySelector('.message-status')?.textContent).toBe('');
    expect(page.ui.draft).toBe('Newer draft'); expect(page.app.querySelector('textarea')).toBe(textarea);
    expect([textarea.value, textarea.selectionStart, textarea.selectionEnd]).toEqual(['Newer draft', 2, 6]);
    await page.withdrawMessage('stable-id', 'shop'); expect(requests).toHaveLength(1);
    page.setView(demoView()); page.render(); expect(page.app.querySelectorAll('.queue-row')).toHaveLength(0);
  }
});

it("keeps offline withdrawal retryable with the same ID, including a lost success acknowledgement", async () => {
  const paths: string[] = [];
  const page = bootPage((path, init) => {
    if ((init as RequestInit).method === 'DELETE') {
      paths.push(String(path));
      return paths.length === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
  });
  page.setView({ ...demoView(), queuedMessages: [{ requestId: 'first', text: 'Visible', mode: 'steer' }] }); page.render();
  const button = page.app.querySelector('.queue-withdraw')!; page.document.activeElement = button;
  await page.withdrawMessage('first', 'shop');
  expect(page.app.querySelector('.queue-error')?.textContent).toContain('Could not withdraw this message. Try again. offline');
  expect(page.app.querySelector('.queue-withdraw')).toBe(button); expect(button.getAttribute('aria-disabled')).toBe('false');
  expect(page.app.querySelector('.message-status')?.textContent).toBe('');
  await page.withdrawMessage('first', 'shop');
  expect(paths).toEqual(['/api/agents/shop/messages/first', '/api/agents/shop/messages/first']);
  expect(page.app.querySelector('.queue-error')?.textContent).toBe('');
  expect(page.app.querySelector('.queue-notice')?.textContent).toBe('Message withdrawn.');
});

it("leaves a failed composer's draft, retry identity and feedback untouched by withdrawal", async () => {
  const sends: unknown[] = [];
  const page = bootPage((_path, init) => {
    const request = init as RequestInit;
    if (request.method === 'POST') { sends.push(JSON.parse(String(request.body))); return Promise.reject(new Error('send offline')); }
    if (request.method === 'DELETE') return Promise.resolve(new Response(null, { status: 204 }));
    return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
  });
  page.setView({ ...demoView(), queuedMessages: [{ requestId: 'queued', text: 'Old message', mode: 'followUp' }] }); page.render();
  const textarea = page.app.querySelector('form.composer textarea')!; page.document.activeElement = textarea;
  textarea.value = page.ui.draft = 'Retry this draft';
  await page.submitMessage('steer');
  const feedback = page.app.querySelector('.message-status')!.textContent;
  await page.withdrawMessage('queued', 'shop');
  expect(page.ui.draft).toBe('Retry this draft'); expect(textarea.value).toBe('Retry this draft');
  expect(page.app.querySelector('.message-status')?.textContent).toBe(feedback);
  await page.submitMessage('followUp'); expect(sends).toHaveLength(2); expect(sends[1]).toEqual(sends[0]);
});

it("keeps focus on the composer when a withdrawal view arrives before its acknowledgement", async () => {
  let finish!: (response: Response) => void;
  const page = bootPage((_path, init) => (init as RequestInit).method === 'DELETE'
    ? new Promise<Response>((resolve) => { finish = resolve; })
    : Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] }))));
  page.setView({ ...demoView(), queuedMessages: [{ requestId: 'only', text: 'Only', mode: 'steer' }] }); page.render();
  page.document.activeElement = page.app.querySelector('.queue-withdraw');
  const pending = page.withdrawMessage('only', 'shop');
  page.setView(demoView()); page.render();
  expect(page.document.activeElement).toBe(page.app.querySelector('form.composer textarea'));
  finish(new Response(null, { status: 204 })); await pending;
  expect(page.app.querySelectorAll('.queue-row')).toHaveLength(0);
  expect(page.app.querySelector('.queue-notice')?.textContent).toBe('Message withdrawn.');
  expect(page.document.activeElement).toBe(page.app.querySelector('form.composer textarea'));
});

it("reports withdrawal placement and stale-row races as the same notice as steering", async () => {
  for (const status of [404, 409]) {
    let deletes = 0;
    const page = bootPage((_path, init) => {
      if ((init as RequestInit).method === 'DELETE') { deletes++; return Promise.resolve(new Response(JSON.stringify({ error: status === 404 ? 'Queued message not found.' : 'The agent already has this message.' }), { status })); }
      return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
    });
    page.setView({ ...demoView(), queuedMessages: [{ requestId: 'first', text: 'Visible', mode: 'steer' }] }); page.render();
    page.ui.draft = 'Do not change this';
    await page.withdrawMessage('first', 'shop'); await page.withdrawMessage('first', 'shop');
    expect(deletes).toBe(1); expect(page.app.querySelector('.queue-notice')?.textContent).toBe('The agent already has this message.');
    expect(page.app.querySelector('.queue-error')?.textContent).toBe(''); expect(page.app.querySelector('.message-status')?.textContent).toBe('');
    expect(page.ui.draft).toBe('Do not change this');
  }
});

it("serializes steering and withdrawal of the same row in either order", async () => {
  for (const firstAction of ['steer', 'withdraw']) {
    const methods: string[] = []; let finish!: (response: Response) => void;
    const page = bootPage((_path, init) => {
      const method = (init as RequestInit).method!;
      if (method !== 'GET') { methods.push(method); return new Promise<Response>((resolve) => { finish = resolve; }); }
      return Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] })));
    });
    page.setView({ ...demoView(), queuedMessages: [{ requestId: 'first', text: 'Visible', mode: 'followUp' }] }); page.render();
    page.document.activeElement = page.app.querySelector(firstAction === 'steer' ? '.queue-promote' : '.queue-withdraw');
    const pending = firstAction === 'steer' ? page.promoteMessage('first', 'shop') : page.withdrawMessage('first', 'shop');
    await (firstAction === 'steer' ? page.withdrawMessage('first', 'shop') : page.promoteMessage('first', 'shop'));
    expect(methods).toEqual([firstAction === 'steer' ? 'POST' : 'DELETE']);
    expect(page.app.querySelector('.queue-promote')?.getAttribute('aria-disabled')).toBe('true');
    expect(page.app.querySelector('.queue-withdraw')?.getAttribute('aria-disabled')).toBe('true');
    finish(new Response(null, { status: 204 })); await pending;
    if (firstAction === 'steer') expect(page.app.querySelector('.queue-withdraw')?.getAttribute('aria-disabled')).toBe('false');
  }
});

it("moves focus to the nearest surviving Withdraw control when a queued row disappears", () => {
  for (const index of [0, 1, 2]) {
    const page = bootPage(), messages = ['first', 'second', 'third'].map((requestId) => ({ requestId, text: requestId, mode: 'steer' }));
    page.setView({ ...demoView(), queuedMessages: messages }); page.render();
    const rows = page.app.querySelectorAll('.queue-row'), remaining = messages.filter((_, i) => i !== index);
    const next = rows[index + 1] || rows[index - 1], control = next.querySelector('.queue-withdraw')!;
    page.document.activeElement = rows[index].querySelector('.queue-withdraw');
    page.setView({ ...demoView(), queuedMessages: remaining }); page.render();
    expect(page.app.querySelectorAll('.queue-row')).toHaveLength(2);
    expect(page.document.activeElement).toBe(control); expect(page.app.contains(control)).toBe(true);
    expect(control.focusCalls).toEqual([{ preventScroll: true }]);
    expect(page.app.querySelector('#queued-messages')!.focusCalls).toEqual([]);
  }
});

it("moves focus from the last withdrawn row to the visible composer, not a section", () => {
  const page = bootPage(); page.setView({ ...demoView(), queuedMessages: [{ requestId: 'only', text: 'Only', mode: 'steer' }] }); page.render();
  const section = page.app.querySelector('#queued-messages')!;
  page.document.activeElement = page.app.querySelector('.queue-withdraw');
  page.setView(demoView()); page.render();
  expect(page.app.querySelector('#queued-messages')?.hidden).toBe(true);
  expect(page.document.activeElement).toBe(page.app.querySelector('form.composer textarea'));
  expect(page.document.activeElement?.tagName).toBe('TEXTAREA'); expect(section.focusCalls).toEqual([]);
});

it("moves focus from a promoted Steer control to that row's Withdraw control", () => {
  const page = bootPage(), message = { requestId: 'only', text: 'Only', mode: 'followUp' };
  page.setView({ ...demoView(), queuedMessages: [message] }); page.render();
  const withdraw = page.app.querySelector('.queue-withdraw')!;
  page.document.activeElement = page.app.querySelector('.queue-promote');
  page.setView({ ...demoView(), queuedMessages: [{ ...message, mode: 'steer' }] }); page.render();
  expect(page.app.querySelector('.queue-promote')).toBeNull(); expect(page.document.activeElement).toBe(withdraw);
});

it("stacks queue actions beside prose and moves the group below it on phones", () => {
  expect(PAGE).toMatch(/\.queue-actions \{[^}]*grid-column: 2;[^}]*flex-direction: column;/);
  expect(PAGE).toMatch(/@media \(max-width: 640px\) \{[^}]*\.queue-row \{ grid-template-columns: minmax\(0, 1fr\); \}[^}]*\.queue-actions \{ grid-column: 1; grid-row: 3;[^}]*flex-direction: row;/);
});

it("clears only the admitted draft after 204 and keeps a newer edit intact", async () => {
  let finish!: (response: Response) => void;
  const page = bootPage((_path, init) => (init as { method: string }).method === 'POST'
    ? new Promise<Response>((resolve) => { finish = resolve; })
    : Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] }))));
  page.setView(demoView()); page.render();
  const textarea = page.app.querySelector('textarea')!;
  page.document.activeElement = textarea; page.ui.draft = 'First'; textarea.value = 'First';
  const first = page.submitMessage('followUp');
  textarea.listeners.input[0]({ target: { value: 'Newer edit' } }); textarea.value = 'Newer edit';
  finish(new Response(null, { status: 204 })); await first;
  expect(page.ui.draft).toBe('Newer edit'); expect(textarea.value).toBe('Newer edit');
  const next = page.submitMessage('steer'); finish(new Response(null, { status: 204 })); await next;
  expect(page.ui.draft).toBe(''); expect(textarea.value).toBe('');
});

it("does not freeze non-queue live updates when the focused composer has no draft", () => {
  const page = bootPage(); page.setView(demoView()); page.render();
  page.document.activeElement = page.app.querySelector('textarea');
  expect(page.app.querySelector('.note')?.textContent).toContain('Paused.');
  page.setView({ ...demoView(), operator: { paused: false, frozen: false, messages: [], orders: [] } }); page.render();
  expect(page.app.querySelector('.note')).toBeNull();
});

// gh#30: a rebuild that only hands the composer its focus back must not scroll the
// page, so an operator reading the timeline keeps their place on every stream push.
it("gives the composer its focus back without scrolling on a rebuild", () => {
  const page = bootPage();
  page.setView(demoView());
  page.render();
  page.document.activeElement = page.app.querySelector('form.composer textarea');
  page.setView(demoView());
  page.render();
  const next = page.app.querySelector('form.composer textarea')!;
  expect(next).toBe(page.document.activeElement);
  expect(next.focusCalls).toEqual([{ preventScroll: true }]);
});

// A deliberate ask for the composer (the sample prompts and the Fix this buttons go
// through draftInto) still scrolls it into view.
it("scrolls the composer into view when a sample prompt drafts a message", () => {
  const page = bootPage();
  page.setView(demoView());
  page.render();
  const sample = page.app.querySelectorAll('.sample')[0];
  page.document.activeElement = sample;
  sample.listeners.click[0]({});
  expect(page.ui.draft).toBe('Post a job under $15');
  expect(page.app.querySelector('form.composer textarea')!.focusCalls).toEqual([{ preventScroll: false }]);
});

// gh#30: a bare "textarea" query lands on the Settings tab's instructions field, so a pending
// composer focus must wait for the timeline's composer instead.
it("keeps a pending composer focus away from the Settings tab's instructions field", () => {
  const page = bootPage();
  page.setView({ ...demoView(), prompt: 'You are Demo.', spec: { role: 'poster', model: 'faux:test', instructions: 'You are Demo.\n\nWhat you want right now: Win copy-editing jobs.', dials: { temperament: 'patient', competence: 0.5, diligence: 0.5, priceSensitivity: 0.5 }, limits: { dailyUsd: 50 } } });
  page.render();
  page.ui.focusComposer = true;
  page.document.activeElement = page.app.querySelector('nav a');
  page.ui.tab = 'settings';
  page.render();
  expect(page.app.querySelector('textarea')!.focusCalls).toEqual([]);
  page.ui.tab = 'timeline';
  page.render();
  expect(page.app.querySelector('form.composer textarea')!.focusCalls).toEqual([{ preventScroll: true }]);
});

it("shows the default or saved polling interval in Settings and saves it with the spec", async () => {
  for (const interval of [undefined, 1, 1440]) {
    const requests: unknown[] = [];
    const page = bootPage((_path, init) => {
      requests.push(JSON.parse(String((init as RequestInit).body)));
      return new Promise<never>(() => {});
    });
    page.setView({ ...demoView(), spec: { ...demoView().spec, pollIntervalMinutes: interval, limits: { perJobUsd: 20, dailyUsd: 50 } } });
    page.ui.tab = 'settings'; page.render();
    const input = nodes(page.app).find((node) => node.getAttribute('id') === 'poll-interval')!;
    expect(input).toBeDefined();
    expect(input.getAttribute('value')).toBe(String(interval ?? 15));
    expect(input.getAttribute('min')).toBe('1');
    expect(input.getAttribute('max')).toBe('1440');
    expect(input.getAttribute('step')).toBe('1');
    expect(input.getAttribute('aria-describedby')).toBe('poll-interval-help');
    input.listeners.change[0]({ target: { value: '7' } });
    nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
    expect(requests).toEqual([expect.objectContaining({ pollIntervalMinutes: 7 })]);
  }
});

it("names an active host polling override without changing the saved interval", () => {
  const page = bootPage();
  page.setView({ ...demoView(), host: { pollIntervalMs: 500 }, spec: { ...demoView().spec, pollIntervalMinutes: 7, dials: { temperament: 'patient' } } });
  page.ui.tab = 'settings'; page.render();
  expect(nodes(page.app).find((node) => node.getAttribute('id') === 'poll-interval')!.getAttribute('value')).toBe('7');
  expect(page.app.textContent).toContain('Host override active: the current delay is 0.5 seconds. Saving does not change the override.');
});

it("rejects invalid polling drafts before sending a save request", () => {
  for (const value of ['', '0', '-1', '1.5', '1441', 'NaN', 'Infinity']) {
    const requests: unknown[] = [];
    const page = bootPage((path) => { requests.push(path); return new Promise<never>(() => {}); });
    page.setView({ ...demoView(), spec: { ...demoView().spec, dials: { temperament: 'patient' } } });
    page.ui.tab = 'settings'; page.render();
    const input = nodes(page.app).find((node) => node.getAttribute('id') === 'poll-interval')!;
    input.listeners.change[0]({ target: { value } });
    nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
    expect(requests).toEqual([]);
    expect(page.app.textContent).toContain('Check-for-work interval must be a whole number from 1 to 1440 minutes.');
  }
});

it("pins queue prose below its mode even without a promotion button", () => {
  expect(PAGE).toContain('.queue-mode, .queue-text { grid-column: 1; }');
});

// gh#122: Settings shows what the agent reads, in the order the model reads it.
const removeSquares = (page: { app: FakeNode }) => page.app.querySelectorAll('.reads-block')[2].querySelectorAll('.row-actions button').filter((button) => button.getAttribute('aria-label')!.startsWith('Remove'));
it.each(["task_get", "task_claim"] as const)("docs/payout-approval-posted: the browser shows one repair card and one Posted entry after %s", (first) => {
  const page = bootPage();
  page.setView({ ...demoView(), timeline: payoutPostedFixture(first) });
  page.render();
  const cards = page.app.querySelectorAll(".reply .task");
  expect(cards).toHaveLength(1);
  expect(cards[0].textContent).toContain(first === "task_claim" ? "Claim" : "Task Get");
  expect(nodes(page.app).some((node) => node.textContent === "WORKING ON · 0")).toBe(true);
  expect(nodes(page.app).some((node) => node.textContent === "1 in play")).toBe(true);
  const posted = nodes(page.app).find((node) => node.textContent === "POSTED · 1");
  expect(posted?.parentElement?.querySelectorAll(".task").map((card) => card.getAttribute("href"))).toEqual([`http://localhost:4000/tasks/${payoutTask}`]);
});

it.each([false, true])("docs/payout-approval-posted: neither client lists a queued write behind a held read (already repaired: %s)", async (repaired) => {
  const dir = mkdtempSync(join(tmpdir(), "payout-queued-"));
  let reachedRead!: () => void;
  let releaseRead!: () => void;
  const reading = new Promise<void>((resolve) => { reachedRead = resolve; });
  const held = new Promise<void>((resolve) => { releaseRead = resolve; });
  const runtime = { env: "local" as const, configPath: join(dir, "config.json") };
  const spec = { ...parseAgentSpec(example("brisk-poster")), role: "both" as const, model: "faux:test" };
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const repair = "escrow_payout_approval";
  const queued = repaired ? "task_claim" : repair;
  const repairArgs = ["escrow", "payout-approval", "--", payoutTask];
  const readArgs = ["task", "get", "--", payoutTask];
  const claimArgs = ["task", "claim", "--", payoutTask];
  const requests: unknown[] = [];
  const repairStep: [string[], CliResult] = [repairArgs, { outcome: "ok", data: { task_id: payoutTask, action: "not_needed" } }];
  const expected: Array<[string[], CliResult]> = [
    [["me"], { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } }],
    ...(repaired ? [repairStep] : []),
    [readArgs, { outcome: "ok", data: { task: { id: payoutTask } } }],
    repaired ? [claimArgs, { outcome: "failed", error: "validation: refused" }] : repairStep,
  ];
  const unexpected: unknown[] = [];
  let agent: MarketplaceAgent | undefined;
  try {
    agent = await openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), runtime, spec, models,
      command: async (rt, argv, files) => {
        const next = expected[requests.length];
        requests.push(argv);
        if (!next || JSON.stringify(argv) !== JSON.stringify(next[0]) || JSON.stringify(rt) !== JSON.stringify(runtime) || files !== undefined) {
          unexpected.push({ rt, argv, files });
          return { outcome: "uncertain", error: "unexpected command" };
        }
        if (argv[1] === "get") { reachedRead(); await held; }
        return next[1];
      },
    });
    const tool = (name: string) => fauxToolCall(name, { task_id: payoutTask }, { id: name });
    faux.setResponses([...(repaired ? [fauxAssistantMessage([tool(repair)], { stopReason: "toolUse" })] : []),
      fauxAssistantMessage([tool("task_get"), tool(queued)], { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
    await agent.operator.message({ requestId: "held-read", text: "Check the task before the next step." });
    await Promise.race([reading, agent.waitForIdle()]);
    expect(requests).toEqual(expected.slice(0, -1).map(([argv]) => argv));
    const live = await view("local", { id: "shop", spec, agent });
    expect(live.timeline.flatMap((turn) => turn.replies.flatMap((reply) => reply.calls)).find((call) => call.name === queued)?.outcome).toBe("pending");
    releaseRead();
    await agent.waitForIdle();
    expect(unexpected).toEqual([]);
    expect(requests).toEqual(expected.map(([argv]) => argv));
    const page = bootPage();
    page.setView(live);
    page.render();
    expect.soft(page.app.querySelectorAll("aside .small").map((node) => node.textContent).filter((label) => /^(POSTED|WORKING ON) ·/.test(label))).toEqual([`POSTED · ${Number(repaired)}`, "WORKING ON · 0"]);
    const tasks = screen(live, 120).sidebar.tasks;
    expect({ posted: tasks.POSTED.map(({ id }) => id), working: tasks["WORKING ON"].map(({ id }) => id) }).toEqual({ posted: repaired ? [payoutTask] : [], working: [] });
  } finally {
    releaseRead();
    await agent?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it.each(payoutGroupingCases)("docs/payout-approval-posted: browser groups for $name in either reply layout and order", (row) => {
  for (const { label, timeline, groups } of payoutGroupingLayouts(row)) {
    const page = bootPage();
    page.setView({ ...demoView(), timeline });
    page.render();
    const all = nodes(page.app);
    for (const [group, count] of Object.entries(groups)) {
      const heading = page.app.querySelectorAll("aside .small").find((node) => node.textContent === `${group} · ${count}`);
      expect(heading?.parentElement?.querySelectorAll(".task").map((card) => card.getAttribute("href")), `${label}, ${group}`).toEqual(
        Array.from({ length: count }, () => `http://localhost:4000/tasks/${payoutTask}`),
      );
    }
    const count = Object.values(groups).reduce((sum, n) => sum + n, 0);
    expect(all.some((node) => node.textContent === `${count} in play`), label).toBe(true);
    const cards = timeline[0].replies.filter((reply) => reply.calls.some((call) => call.outcome !== "pending")).length;
    expect(page.app.querySelectorAll(".reply .task"), label).toHaveLength(cards);
  }
});

it("AGENTS.md console links: an uppercase event and tool call render one task card without changing the raw event", () => {
  const page = bootPage();
  const timeline = payoutPostedFixture("task_get", { uppercaseEvent: true });
  page.setView({ ...demoView(), timeline });
  page.render();
  expect(page.app.querySelectorAll("main .task").map((card) => card.getAttribute("href"))).toEqual([`http://localhost:4000/tasks/${payoutTask}`]);
  expect(timeline[0].event).toMatchObject({ task_id: payoutTask.toUpperCase() });
});

it("AGENTS.md payout approval is not payment: the browser alert and review draft use the payment check without claiming spend", () => {
  const task = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
  const messages = [
    { id: `payout-approval:${task}:42`, amount: 0, text: `Payout approval is unconfirmed. This action did not spend money. Do not repeat it. Call task_get with task_id ${task} and check task.settlement.payment_status for disbursed.` },
    { id: `escrow:${task}`, amount: 15, text: "$15.00 is counted as spent and the agent will not retry it without proof that no deposit was sent. The command may or may not have reached the server." },
  ];
  for (const { id, amount, text } of messages) {
    const page = bootPage();
    page.setView({ ...demoView(), attention: [{ kind: "uncertain", id, amount, at: "2026-10-13T00:00:00Z" }] });
    page.render();
    const card = page.app.querySelector(".card.attn")!;
    expect(card.textContent).toContain(text);
    card.querySelector("button.fix")!.listeners.click[0]({});
    expect(page.app.querySelector("form.composer textarea")!.value).toBe(amount === 0
      ? text : `The action ${id} is uncertain and counted as spent. Read the current marketplace state, tell me whether it reached the server, and do not repeat the write${id.startsWith("escrow:") ? " unless its own reply says to" : ""}.`);
  }
});

const readsView = () => ({ ...demoView(), prompt: 'You are Demo.\nYour notes:\n1: Note <script>x</script>\nYour operator\'s standing orders:\n- Keep **bold** [docs](https://example.com/a)', notes: ['Note <script>x</script>', 'Second note'], operator: { ...demoView().operator, orders: ['Keep **bold** [docs](https://example.com/a)', '<script>alert(1)</script>'], orderRevision: 0 } });
it("shows instructions, notes, then standing orders, and the exact prompt behind a disclosure", () => {
  const page = bootPage(); page.setView(readsView()); page.ui.tab = 'settings'; page.render();
  const blocks = page.app.querySelectorAll('.reads-block');
  expect(blocks.map((block) => block.querySelector('.reads-title')!.textContent)).toEqual(['Your instructions', "The agent's notes", 'Your standing orders']);
  expect(blocks[0].textContent).toContain('applies after Save & reopen');
  expect(blocks[1].querySelectorAll('li').map((li) => li.textContent)).toEqual(['Note <script>x</script>', 'Second note']);
  expect(blocks[2].textContent).toContain('apply from the next turn, only you can change them');
  const raw = page.app.querySelector('details.reads-raw')!;
  expect(raw.querySelector('summary')!.textContent).toBe('Show the exact text the model reads');
  expect(raw.querySelector('pre')!.textContent).toBe(readsView().prompt);
  // The sidebar no longer carries the prompt.
  expect(page.app.querySelector('aside pre')).toBeNull();
});

it("renders order markdown as nodes and any markup from a note or order as text", () => {
  const page = bootPage(); page.setView(readsView()); page.ui.tab = 'settings'; page.render();
  const orders = page.app.querySelectorAll('.reads-block')[2];
  expect(orders.querySelector('strong')!.textContent).toBe('bold');
  expect(orders.querySelector('a')!.getAttribute('href')).toBe('https://example.com/a');
  expect(page.app.querySelectorAll('script')).toEqual([]);
  expect(orders.querySelectorAll('li')[1].textContent).toContain('<script>alert(1)</script>');
});

it("gives each order a named remove square that pins the text it removes", () => {
  const requests: [unknown, unknown][] = [];
  const page = bootPage((path, init) => { requests.push([path, JSON.parse(String((init as RequestInit).body))]); return new Promise<never>(() => {}); });
  page.setView(readsView()); page.ui.tab = 'settings'; page.render();
  const squares = removeSquares(page);
  expect(squares.map((button) => button.getAttribute('aria-label'))).toEqual(['Remove order 1', 'Remove order 2']);
  expect(squares.every((button) => button.getAttribute('title') === button.getAttribute('aria-label'))).toBe(true);
  expect(squares.every((button) => button.getAttribute('class') === 'sq')).toBe(true);
  squares[1].listeners.click[0]({});
  expect(requests).toEqual([['/api/agents/shop/orders/1', { expect: '<script>alert(1)</script>', revision: 0 }]]);
});

// gh#120: an empty orders block teaches what an order is, and samples only fill the input.
it("offers the role's sample orders when there are none, and a sample fills the input without adding", () => {
  const requests: unknown[] = [];
  const page = bootPage((path) => { requests.push(path); return new Promise<never>(() => {}); });
  page.setView(demoView()); page.ui.tab = 'settings'; page.render();
  const orders = page.app.querySelectorAll('.reads-block')[2];
  expect(orders.textContent).toContain('None yet. Anything you add here is the last thing the agent reads before it acts.');
  expect(orders.querySelector('label')!.textContent).toContain('Add at the end of what the agent reads');
  const samples = orders.querySelectorAll('.sample');
  expect(samples.map((sample) => sample.textContent)).toEqual(['Post at most two jobs a day', 'Write each job description in under 150 words', 'Skip bids that arrive without a delivery date']);
  samples[0].listeners.click[0]({});
  expect(requests).toEqual([]);
  expect(page.app.querySelector('#order-input')!.value).toBe('Post at most two jobs a day');
  expect(page.app.querySelector('#order-input')!.focusCalls).toHaveLength(1);
  page.document.activeElement = null;
  page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['Skip phone jobs'] } }); page.render();
  expect(page.app.querySelectorAll('.sample')).toEqual([]);
});

it("hints that nothing enforces an order only while the draft names a dollar amount", () => {
  const page = bootPage(); page.setView(demoView()); page.ui.tab = 'settings'; page.render();
  const input = page.app.querySelector('#order-input')!, hint = page.app.querySelector('#order-money')!;
  expect(hint.textContent).toBe('Orders guide the agent. Nothing enforces them. The cap that holds is in Limits, at the side.');
  expect(hint.hidden).toBe(true);
  input.listeners.input[0]({ target: { value: 'Never spend more than $5' } });
  expect(hint.hidden).toBe(false);
  input.listeners.input[0]({ target: { value: 'Skip phone jobs' } });
  expect(hint.hidden).toBe(true);
});

it("shows the saved limits in an enforced Limits card that ignores unsaved edits", () => {
  const page = bootPage(); page.setView(demoView()); page.ui.tab = 'settings'; page.render();
  const card = () => page.app.querySelector('aside')!;
  expect(card().textContent).toContain('Limits');
  expect(card().textContent).toContain('enforced by code');
  const rows = () => card().querySelectorAll('.limit').map((row) => row.textContent);
  expect(rows()).toEqual(['Per jobNo limit', 'Daily (UTC)$50.00']);
  expect(card().querySelectorAll('.limit span.sq').map((sq) => sq.getAttribute('class'))).toEqual(['sq warn', 'sq ok']);
  expect(card().textContent).toContain('Nothing the agent reads can raise these.');
  expect(card().querySelector('.note')).toBeNull();
  page.ui.specDraft = { ...demoView().spec, limits: { dailyUsd: 5, perJobUsd: 1 } }; page.render();
  expect(rows()).toEqual(['Per jobNo limit', 'Daily (UTC)$50.00']);
  page.ui.specDraft = null;
  page.setView({ ...demoView(), spec: { ...demoView().spec, limits: undefined } }); page.render();
  expect(card().querySelector('.note')!.textContent).toBe("Nothing caps what this agent commits. Standing orders can't do it. Set both limits with their pencils.");
});

// starter#262: the right column stays on screen and holds no Budget card or Standing orders band.
describe("right column (starter#262)", () => {
  const ruleOf = (selector: string) => new RegExp("\\n" + selector.replace(/[.>]/g, "\\$&") + " \\{([^}]*)\\}").exec(PAGE)![1]!;
  const asideRule = () => ruleOf(".page.three > aside");
  const asideCss = (css: string) => /position: sticky;/.test(css) && /top: 0;/.test(css) && /max-height: 100vh;/.test(css) && /overflow-y: auto;/.test(css);
  it("issue #262: the three-column aside rule keeps it sticky with its own scroll, and each dropped declaration fails the check", () => {
    expect(asideCss(asideRule())).toBe(true);
    for (const part of ["position: sticky;", "top: 0;", "max-height: 100vh;", "overflow-y: auto;"]) expect(asideCss(asideRule().replace(part, ""))).toBe(false);
  });
  it("issue #262: other asides (Settings, one-column page) stay as before, and the sticky rule resets under 1,100 px", () => {
    const plain = ruleOf("aside");
    expect(plain).not.toMatch(/sticky|overflow|max-height|overscroll/);
    expect(plain.replace("gap: 16px;", "gap: 16px; position: sticky;")).toMatch(/sticky/);
    const reset = /@media \(max-width: 1099px\) \{[^\n]*\.page\.three > aside \{([^}]*)\}/.exec(PAGE)![1]!;
    expect(reset).toContain("position: static;");
    expect(reset).toContain("max-height: none;");
    expect(reset).toContain("overflow-y: visible;");
    expect(reset.replace("overflow-y: visible;", "")).not.toContain("overflow-y: visible;");
  });
  it("issue #262: the page stylesheet keeps its braces balanced, so the aside rule is never swallowed by an open block", () => {
    const css = /<style>([\s\S]*?)<\/style>/.exec(PAGE)![1]!;
    expect(css.split("{").length).toBe(css.split("}").length);
    const depth = (text: string) => text.split("{").length - text.split("}").length;
    expect(depth(css.slice(0, css.indexOf("\n.page.three > aside {")))).toBe(0);
  });
  it("issue #262: the three-column page stays three columns at 1,100 px wide", () => {
    expect(PAGE).toContain("@media (max-width: 1099px) { .page.three");
    expect(PAGE).not.toContain("@media (max-width: 1100px) { .page.three");
  });
  it("issue #262: the right column has no Budget card and no Standing orders band", () => {
    const page = bootPage(); page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['Skip phone jobs'] } }); page.render();
    const aside = page.app.querySelector('aside')!;
    expect(aside.textContent).not.toContain('Budget');
    expect(aside.textContent).not.toContain('Standing orders');
    expect(aside.textContent).not.toContain('Skip phone jobs');
    expect(aside.querySelector('.card.budget')).toBeNull();
    expect(PAGE).not.toContain('.card.budget');
  });
  it("issue #262: Settings still lists and edits standing orders and limits, and drops each once its control is gone", () => {
    const page = bootPage(); page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['Skip phone jobs'] } }); page.ui.tab = 'settings'; page.render();
    expect(page.app.querySelector('#order-input')).not.toBeNull();
    expect(page.app.textContent).toContain('Skip phone jobs');
    expect(page.app.textContent).toContain('Limits');
    expect(page.app.querySelectorAll('.limit button, .limit .sq').length).toBeGreaterThan(0);
    page.setView({ ...demoView(), operator: { ...demoView().operator, orders: [] } }); page.render();
    expect(page.app.textContent).not.toContain('Skip phone jobs');
  });
  it("issue #262: Settings Limits shows today's spend (UTC) with its limit and uncertain part, and no 'of' without a limit", () => {
    // Pin the clock so a run across UTC midnight cannot move "today" between the seed and the render.
    vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
    try {
    const day = '2026-06-15';
    const base = demoView();
    const view = { ...base, spend: { [day]: 12.5, '2001-01-01': 99 }, actions: { u1: { status: 'uncertain', day, amount: 2 }, old: { status: 'uncertain', day: '2001-01-01', amount: 7 } }, spec: { ...base.spec, limits: { perJobUsd: 45, dailyUsd: 50 } } };
    const page = bootPage(); page.setView(view as never); page.ui.tab = 'settings'; page.render();
    const line = () => page.app.querySelector('.spent-today')!.textContent;
    expect(line()).toBe('Spent today (UTC): $12.50 of $50.00 · includes $2.00 uncertain');
    page.setView({ ...view, spec: { ...view.spec, limits: { perJobUsd: 45 } } } as never); page.render();
    expect(line()).toBe('Spent today (UTC): $12.50 · includes $2.00 uncertain');
    page.setView({ ...view, spend: {}, actions: {} } as never); page.render();
    expect(line()).toBe('Spent today (UTC): $0.00 of $50.00');
    page.ui.tab = 'timeline'; page.render();
    expect(page.app.textContent).not.toContain('Spent today');
    } finally { vi.useRealTimers(); }
  });
  it("issue #262: Freeze sends one POST to the agent's frozen path with value true, Unfreeze value false, and nothing else is requested", async () => {
    for (const frozen of [false, true]) {
      const seen: [string, string, string][] = [];
      const page = bootPage(async (path: unknown, init?: unknown) => {
        const { method = 'GET', body } = (init ?? {}) as RequestInit;
        seen.push([method, String(path), String(body ?? '')]);
        if (path === '/api/agents') return new Response(JSON.stringify(rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 })));
        if (method === 'POST') return new Response(null, { status: 204 });
        return new Response(JSON.stringify({ ...demoView(), operator: { ...demoView().operator, frozen: !frozen } }));
      });
      page.setView({ ...demoView(), operator: { ...demoView().operator, frozen } }); page.render();
      const label = frozen ? 'Unfreeze spending' : 'Freeze spending';
      void nodes(page.app).find((node) => node.getAttribute('aria-label') === label)!.listeners.click[0]({});
      await settle();
      const writes = seen.filter(([method]) => method !== 'GET');
      expect(writes).toEqual([['POST', '/api/agents/shop/frozen', JSON.stringify({ value: !frozen })]]);
      const unexpected = seen.filter(([method, path]) => method === 'GET' ? !path.startsWith('/api/agents') : !(method === 'POST' && path === '/api/agents/shop/frozen'));
      expect(unexpected).toEqual([]);
    }
  });
  it("issue #262: the top band keeps the freeze control the Budget card used to hold", () => {
    const page = bootPage(); page.setView(demoView()); page.render();
    const freeze = nodes(page.app).find((node) => node.getAttribute('aria-label') === 'Freeze spending')!;
    expect(freeze.tagName).toBe('BUTTON');
    expect(page.app.querySelector('aside')!.querySelectorAll('button').some((node) => node.getAttribute('aria-label') === 'Freeze spending')).toBe(false);
    page.setView({ ...demoView(), operator: { ...demoView().operator, frozen: true } }); page.render();
    expect(nodes(page.app).some((node) => node.getAttribute('aria-label') === 'Unfreeze spending')).toBe(true);
  });
});
it("marks each queued row with a muted sentence-case Queued that screen readers skip and text never runs under", () => {
  expect(PAGE).toMatch(/\.queue-row \{[^}]*background: var\(--ground\); border-style: dashed; color: var\(--soft\);/);
  expect(PAGE).toMatch(/\.queue-row::before \{ content: "Queued"; content: "Queued" \/ ""; grid-column: 1; grid-row: 1; justify-self: end;[^}]*font-size: 24px;/);
  expect(PAGE).not.toMatch(/\.queue-row::before \{[^}]*text-transform/);
  expect(PAGE).toMatch(/\.queue-mode \{ grid-row: 1; padding-right: 104px;/);
});

it("says when each queued message runs, lists the rows and keeps focus on Steer while it is promoted", async () => {
  let resolve!: (response: Response) => void;
  const page = bootPage((_path, init) => (init as { method: string }).method === 'POST'
    ? new Promise<Response>((done) => { resolve = done; })
    : Promise.resolve(new Response(JSON.stringify({ env: 'local', agents: [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }] }))));
  const queued =[{ requestId: 'first', text: 'Hold the photo task', mode: 'followUp' }, { requestId: 'second', text: 'Skip big bids', mode: 'steer' }];
  page.setView({ ...demoView(), queuedMessages: queued }); page.render();
  const modes = page.app.querySelectorAll('.queue-mode').map((node) => node.textContent);
  expect(modes).toEqual(['Queued Follow-up · waits until you resume', 'Queued Steer · waits until you resume']);
  page.setView({ ...demoView(), operator: { ...demoView().operator, paused: false }, queuedMessages: queued }); page.render();
  expect(page.app.querySelectorAll('.queue-when').map((node) => node.textContent)).toEqual([" · waits for the agent's next run", ' · reaches the agent after its current tool round']);
  expect(page.app.querySelector('.queued-rows')?.getAttribute('role')).toBe('list');
  expect(page.app.querySelectorAll('.queue-row').map((row) => row.getAttribute('role'))).toEqual(['listitem', 'listitem']);
  const button = page.app.querySelector('.queue-promote')!;
  expect(button.getAttribute('aria-label')).toBeNull();
  expect(button.getAttribute('aria-describedby')).toBe(page.app.querySelector('.queue-text')?.getAttribute('id'));
  page.document.activeElement = button;
  const promotion = page.promoteMessage('first', 'shop');
  expect(page.app.querySelector('.queue-promote')).toBe(button); expect(button.getAttribute('aria-disabled')).toBe('true'); expect(button.textContent).toBe('Steering…');
  resolve(new Response(null, { status: 204 })); await promotion;
  expect(page.app.querySelector('.queue-notice')?.textContent).toBe('Changed to a steer.');
});

it("renders the event turn head as a native button", () => {
  const { turnCard, ui, setView } = bootPage();
  setView(demoView());
  const card = turnCard({ id: "event", kind: "event", at: Date.now(), event: { event: "bid_accept", task_id: "t-1" }, replies: [] }, 0);
  const head = card.children[0] as FakeNode;
  expect(head.tagName).toBe("BUTTON");
  expect(head.getAttribute("type")).toBe("button");
  expect(head.getAttribute("aria-expanded")).toBe("false");
  expect(head.hasAttribute("role")).toBe(false);
  expect(head.hasAttribute("tabindex")).toBe(false);
  expect(head.listeners.keydown ?? []).toHaveLength(0);
  // A native button fires click on Enter and Space by itself, so no keydown shim remains.
  head.listeners.click[0]({});
  expect(ui.raw.size).toBe(1);
});

it("links every task to its page on the environment's web host, once per turn", () => {
  const page = bootPage();
  page.setView(demoView());
  const taskId = "11111111-1111-4111-8111-111111111111";
  const event = { id: "event", kind: "event", at: Date.now(), event: { event: "bid_accept", task_id: taskId }, replies: [] };
  const hrefs = (card: FakeNode) => card.querySelectorAll("a.task").map((a) => [a.getAttribute("href"), a.getAttribute("target")]);
  page.setEnv("prod");
  expect(hrefs(page.turnCard(event, 0))).toEqual([[`https://taskfast.app/tasks/${taskId}`, "_blank"]]);
  page.setEnv("staging");
  const answered = { ...event, replies: [{ text: "", calls: [], tasks: [{ id: taskId, via: "bid_accept" }] }] };
  expect(hrefs(page.turnCard(answered, 0))).toEqual([[`https://staging.taskfast.app/tasks/${taskId}`, "_blank"]]);
  page.setEnv("local");
  expect(hrefs(page.turnCard(event, 0))).toEqual([[`http://localhost:4000/tasks/${taskId}`, "_blank"]]);
});

it.each(["\ud800", "\udfff", "not-a-uuid", "", 42, null, undefined])("keeps an event with invalid task ID %j readable without a link", (taskId) => {
  const page = bootPage();
  page.setView(demoView());
  const event = { id: "event", kind: "event", at: 1, event: { event: "task.assigned", task_id: taskId }, replies: [] };
  page.ui.raw.add(event.id);
  for (const env of ["local", "staging", "prod"]) {
    page.setEnv(env);
    const card = page.turnCard(event, 0);
    expect(card.querySelectorAll("a.task")).toHaveLength(0);
    expect(card.textContent).toContain("task.assigned");
    expect(card.textContent).toContain(JSON.stringify(event.event, null, 2));
  }
});

it("keeps a non-event turn head as a plain row", () => {
  const { turnCard } = bootPage();
  const card = turnCard({ id: "operator", kind: "operator", at: Date.now(), text: "Hold off on new bids today", replies: [] }, 1);
  const head = card.children[0] as FakeNode;
  expect(head.tagName).toBe("DIV");
  expect(head.hasAttribute("aria-expanded")).toBe(false);
  expect(head.hasAttribute("role")).toBe(false);
  expect(head.hasAttribute("tabindex")).toBe(false);
  expect(head.listeners.click ?? []).toHaveLength(0);
});

// The fallback title-cases any action name, so VIA only keeps the entries whose label
// differs from it. The page script runs inside a TypeScript template literal: a \w that
// loses its escape reaches the browser as a plain w and this test goes red.
it("title-cases any action name with the viaLabel fallback", () => {
  const { viaLabel } = bootPage();
  expect(viaLabel("some_action")).toBe("Some Action");
  // The fallback reproduces these, so they need no VIA entry.
  expect(viaLabel("post_task")).toBe("Post Task");
  expect(viaLabel("escrow_sign")).toBe("Escrow Sign");
  // VIA keeps only the labels shorter than the fallback's.
  expect(viaLabel("bid_create")).toBe("Bid");
  expect(viaLabel("bid_accept")).toBe("Accept Bid");
  expect(viaLabel("bid_reject")).toBe("Reject Bid");
  expect(viaLabel("task_claim")).toBe("Claim");
  expect(viaLabel("task_submit")).toBe("Submit");
  // The tasks panel passes an empty via for its group cards.
  expect(viaLabel("")).toBe("");
  expect(viaLabel(undefined)).toBe("");
});

// A stream body that sends `chunks`, then ends unless `stay` keeps it open.
const body = (chunks: string[], stay = false) => new ReadableStream<Uint8Array>({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
    if (!stay) controller.close();
  },
});
const settle = () => new Promise((done) => setTimeout(done, 10));

it("isolates a viewer error, keeps the stream, and still aborts when stopped", async () => {
  const signals: AbortSignal[] = [];
  let push: ((chunk: string) => void) | undefined;
  const fetch = async (_url: string, init: { signal: AbortSignal }) => {
    signals.push(init.signal);
    return new Response(new ReadableStream<Uint8Array>({ start: (controller) => { push = (chunk) => controller.enqueue(new TextEncoder().encode(chunk)); } }));
  };
  const noTimer = () => 0;
  const follow = new Function("fetch", "setTimeout", "setInterval", "clearInterval", `${LIVE}\nreturn follow;`)(fetch, noTimer, noTimer, noTimer);
  const views: unknown[] = [];
  let first = true;
  const stop = follow("/s", "t", (view: unknown) => {
    if (first) { first = false; throw new Error("render failed"); }
    views.push(view);
  }, () => {});
  await settle();
  const send = (chunk: string) => push!(chunk);
  send('event: view\ndata: {"n":1}\n\n');
  await settle();
  send('event: view\ndata: {"n":2}\n\n');
  await settle();
  // The first render threw, but the stream survived and the next view still rendered.
  expect(views).toEqual([{ n: 2 }]);
  stop();
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(true);
});

it("follows the event stream, polls while it is down, and stops polling when it returns", async () => {
  const requests: { url: string; authorization: string }[] = [];
  const responses = [
    new Response(body(['event: view\ndata: {"n":1}\n\n', ": ping\n\n"])),
    new Response(body(['event: view\ndata: {"n":2}\n\n'], true)),
  ];
  const fetch = async (url: string, init: { headers: Record<string, string> }) => {
    requests.push({ url, authorization: init.headers.authorization });
    return responses.shift()!;
  };
  const timers: { ms: number; run(): void; cleared?: boolean }[] = [];
  const setTimeout = (run: () => void, ms: number) => { timers.push({ ms, run }); return timers.length - 1; };
  const setInterval = setTimeout;
  const clearInterval = (at: number | null) => { if (at !== null && timers[at]) timers[at].cleared = true; };
  const follow = new Function("fetch", "setTimeout", "setInterval", "clearInterval", `${LIVE}\nreturn follow;`)(fetch, setTimeout, setInterval, clearInterval);

  const views: unknown[] = [];
  let polls = 0;
  const stop = follow("/api/agents/me/stream", "t0k3n", (view: unknown) => views.push(view), () => { polls++; });
  await settle();
  expect(requests).toEqual([{ url: "/api/agents/me/stream", authorization: "Bearer t0k3n" }]);
  expect(views).toEqual([{ n: 1 }]);
  // The stream ended: poll now, then every 3 s, and try the stream again in 5 s. The
  // staleness records stay behind: the test shadows no clearTimeout to retire them.
  expect(polls).toBe(1);
  expect(timers.filter((t) => t.ms !== 45_000).map(({ ms }) => ({ ms }))).toEqual([{ ms: 3000 }, { ms: 5000 }]);

  timers.filter((t) => t.ms !== 45_000)[1].run();
  await settle();
  expect(views).toEqual([{ n: 1 }, { n: 2 }]);
  // The follower took the stream back: the 3 s poll was cleared.
  expect(timers.find((t) => t.ms === 3000)?.cleared).toBe(true);
  stop();
  expect(PAGE).toContain(LIVE);
  // The page inlines this source: a closing script tag would end the script block early.
  expect(LIVE).not.toContain("</script>");
  expect(PAGE).not.toContain("setInterval(refresh");
});

it("keeps historical call dots still and pulses only the newest turn's", () => {
  // The base .dot rule carries no animation, so an idle page with old failures
  // keeps the compositor free.
  const base = /\.dot \{[^}]*\}/.exec(PAGE);
  expect(base).not.toBeNull();
  expect(base![0]).not.toContain("animation");
  // Only the newest turn's dots pulse, and prefers-reduced-motion stills them.
  expect(PAGE).toMatch(/\.dot\.live \{[^}]*animation: dotpulse/);
  expect(PAGE).toMatch(/prefers-reduced-motion: reduce\) \{ \.dot\.live \{ animation: none/);
  // replyBlock gates the live class on the newest turn of the timeline.
  expect(PAGE.includes('replyBlock(reply, replyKey(turn, reply, r), index === view.timeline.length - 1)')).toBe(true);
  expect(PAGE).toMatch(/"dot " \+ cls \+ \(live \? " live" : ""\)/);
});

// Every yellow square is the shared .sq.you: no hand copies of its look.
it("renders the header role square with the shared .sq.you classes", () => {
  const { header } = bootPage();
  const row = header()[1].children[0] as FakeNode;
  const spacer = row.children[2] as FakeNode;
  const switcher = spacer.children[1] as FakeNode;
  const roleSq = switcher.children[0] as FakeNode;
  expect(roleSq.getAttribute("class")).toBe("sq you");
  expect(roleSq.hasAttribute("style")).toBe(false);
});

it("renders the unlock brand square with the shared .sq.you classes", () => {
  const { unlock } = bootPage();
  const brand = unlock().children[0] as FakeNode;
  const square = brand.children[0] as FakeNode;
  expect(square.getAttribute("class")).toBe("sq you");
  expect(square.hasAttribute("style")).toBe(false);
});

it("has no hand-copied role-sq rule left in the page", () => {
  expect(PAGE).not.toContain("role-sq");
});

// Theme differences belong to the two token blocks only: one :root, one
// [data-theme="dark"]. A per-element dark rule means retuning a theme takes a hunt.
it("keeps every theme difference inside the two token blocks", () => {
  expect(PAGE.match(/\[data-theme="dark"][^,{]*\{/g)).toEqual(['[data-theme="dark"] {']);
});

// The always-dark chrome (header, budget card, freeze toggle, copy button) names its
// palette once in :root; every use references the token.
it("names each dark-chrome colour exactly once", () => {
  for (const hex of ["#4A4E55", "#F2F1EA", "#E9E7DC", "#17191c", "#1C1C19", "#56D364", "#F85149"]) {
    expect(PAGE.split(hex).length - 1, hex).toBe(1);
  }
});

// Elements print as tags and text is escaped, so a <script> element and the words
// "<script>" can never look alike.
const html = (node: unknown): string => node instanceof FakeNode
  ? `<${node.tagName.toLowerCase()}${Object.entries(node.attributes).map(([k, v]) => ` ${k}="${v}"`).join("")}>${node.children.map(html).join("")}</${node.tagName.toLowerCase()}>`
  : String(node).replace(/</g, "&lt;");
// A reply's rendered markdown, without its div.md wrapper.
const mdOf = ({ replyBlock }: ReturnType<typeof bootPage>) => (text: string) => html(replyBlock({ text, calls: [], tasks: [] }, "k", false).querySelector("div.md")).replace(/^<div class="md">|<\/div>$/g, "");

it("renders a reply's markdown subset node by node and leaves raw HTML and unsafe links as text", () => {
  const page = bootPage(), { lastSaid } = page, md = mdOf(page);
  const link = 'href="https://example.com/a?b=1" title="https://example.com/a?b=1" target="_blank" rel="noopener noreferrer"';
  expect(md("Hello **bold**, *it* and `id_1` in [docs](https://example.com/a?b=1).\nnext line")).toBe(`<p>Hello <strong>bold</strong>, <em>it</em> and <code>id_1</code> in <a ${link}>docs</a>.\nnext line</p>`);
  expect(md("### Plan\n- one\n  - nested\n- two\n\n3. three\n4. four")).toBe('<p><strong>Plan</strong></p><ul><li>one<ul><li>nested</li></ul></li><li>two</li></ul><ol start="3"><li>three</li><li>four</li></ol>');
  expect(md("```js\nconst a = 1 < 2;\n```\nafter")).toBe("<pre>const a = 1 &lt; 2;</pre><p>after</p>");
  expect(md("<script>alert(1)</script> <img src=x onerror=alert(1)> [x](javascript:alert(1))")).toBe("<p>&lt;script>alert(1)&lt;/script> &lt;img src=x onerror=alert(1)> [x](javascript:alert(1))</p>");
  expect(md("snake_case_id, _id alone, 2 * 3 * 4 and \\*kept\\*")).toBe("<p>snake_case_id, _id alone, 2 * 3 * 4 and *kept*</p>");
  // A reply still streaming closes its open emphasis, code span and fence instead of showing markers.
  expect(md("Total **so far")).toBe("<p>Total <strong>so far</strong></p>");
  expect(md("Run `task get")).toBe("<p>Run <code>task get</code></p>");
  expect(md("Output:\n```\nline one")).toBe("<p>Output:</p><pre>line one</pre>");
  expect(md("Intro with **")).toBe("<p>Intro with </p>");
  expect(md("**bold words*")).toBe("<p><strong>bold words</strong></p>");
  // Only the block that ends the text can still be streaming; finished blocks keep unmatched markers.
  expect(md("*draft note\nscore 2 **\n\n- item *open\n\nlast *word")).toBe("<p>*draft note\nscore 2 **</p><ul><li>item *open</li></ul><p>last <em>word</em></p>");
  expect(md("## **Plan** here")).toBe("<p><strong>Plan</strong><strong> here</strong></p>");
  // No images: the syntax stays text, so nothing links to or fetches the address.
  expect(md("![chart](https://example.com/c.png)")).toBe("<p>![chart](https://example.com/c.png)</p>");
  expect(md("0. zero\n1. one")).toBe('<ol start="0"><li>zero</li><li>one</li></ol>');
  // Prose that only looks like markup stays prose.
  expect(md("Sales grew in\n2024. Then 5*3 units\n***\nend")).toBe("<p>Sales grew in\n2024. Then 5*3 units</p><p>end</p>");
  // The peek row reads the words without the markers.
  expect(lastSaid({ replies: [{ text: "**Bid** on `t-1`:\n- [docs](https://example.com) ok" }] })).toBe("Bid on t-1: docs ok");
});

it("renders a reply's markdown table node by node and keeps near-tables as text", () => {
  const page = bootPage(), { lastSaid } = page, md = mdOf(page);
  const th = (...cells: string[]) => `<tr>${cells.map((cell) => `<th>${cell}</th>`).join("")}</tr>`;
  const tr = (...cells: string[]) => `<tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr>`;
  const table = (head: string, ...rows: string[]) => `<table><thead>${head}</thead><tbody>${rows.join("")}</tbody></table>`;
  // A table parses from a header line with a pipe and a delimiter row of the same cell count.
  expect(md("| What | Value |\n| --- | --- |\n| bid | `44444444` |\n| fee | **0.25 USDC** |")).toBe(
    table(th("What", "Value"), tr("bid", "<code>44444444</code>"), tr("fee", "<strong>0.25 USDC</strong>")),
  );
  // Outer pipes are optional, colons in the delimiter only mark alignment, and the table may interrupt a paragraph.
  expect(md("Review:\na | b\n:-: | ---:\n1 | 2")).toBe(`<p>Review:</p>${table(th("a", "b"), tr("1", "2"))}`);
  // Short rows pad and long rows trim to the header's cell count.
  expect(md("| a | b | c |\n| --- | --- | --- |\n| 1 |\n| x | y | z | extra |")).toBe(table(th("a", "b", "c"), tr("1", "", ""), tr("x", "y", "z")));
  // A blank line or a line without a pipe ends the rows; the table may end the text mid-stream.
  expect(md("| a | b |\n| - | - |\n| 1 | 2 |\nplain")).toBe(`${table(th("a", "b"), tr("1", "2"))}<p>plain</p>`);
  expect(md("| a | b |\n| --- | --- |")).toBe(table(th("a", "b")));
  // An escaped pipe stays inside its cell.
  expect(md("| a \\| b | c |\n| --- | --- |")).toBe(table(th("a | b", "c")));
  // Near-tables stay prose: no pipe in the header line, a different cell count, or a stray delimiter row.
  expect(md("Head\n---\ntext")).toBe("<p>Head</p><p>text</p>");
  expect(md("| a | b |\n| --- | --- | --- |")).toBe("<p>| a | b |\n| --- | --- | --- |</p>");
  expect(md("| --- | --- |")).toBe("<p>| --- | --- |</p>");
  // The peek row reads the table's words without the pipes.
  expect(lastSaid({ replies: [{ text: "| Bid | `t-1` |\n| --- | --- |" }] })).toBe("Bid t-1");
});

// gh#121: orders apply on the agent's next turn, apart from Save & reopen, so they carry their own feedback.
const ordersPage = (orders: string[], answer: (method: string, path: string, body: unknown) => Response) => {
  const calls: [string, string, unknown][] = [];
  const page = bootPage(async (path: unknown, init?: unknown) => {
    const { method = 'GET', body } = (init ?? {}) as RequestInit;
    if (path === '/api/agents') return new Response(JSON.stringify(rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 })));
    const parsed = body ? JSON.parse(String(body)) : undefined;
    calls.push([method, String(path), parsed]);
    return answer(method, String(path), parsed);
  });
  page.setView({ ...demoView(), operator: { ...demoView().operator, orders, orderRevision: 7 } }); page.ui.tab = 'settings'; page.render();
  return { page, calls, notice: () => page.app.querySelector('.order-notice')! };
};
const ok = () => new Response(null, { status: 204 });

it("reports an added order beside the list, clears the input and keeps focus there", async () => {
  const { page, calls, notice } = ordersPage([], ok);
  const input = page.app.querySelector('#order-input')!;
  expect(input.getAttribute('maxlength')).toBe('4000');
  input.listeners.input[0]({ target: { value: 'Skip phone jobs' } });
  input.focus();
  input.closest('form')!.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(calls).toEqual([['POST', '/api/agents/shop/orders', { text: 'Skip phone jobs' }]]);
  expect(notice().getAttribute('role')).toBe('status');
  expect(notice().textContent).toBe('Order added. The agent reads it from its next turn.');
  expect(page.app.querySelector('#order-input')!.getAttribute('value')).toBe('');
  expect(page.app.querySelectorAll('.reads-block')[2].querySelectorAll('li').map((li) => li.textContent)).toEqual(['Skip phone jobs']);
  expect(page.document.activeElement).toBe(page.app.querySelector('#order-input'));
});

it("offers Undo after a removal, moves focus to the next row, and Undo adds the order back at the end", async () => {
  const { page, calls, notice } = ordersPage(['First', 'Second', 'Third'], ok);
  removeSquares(page)[1].listeners.click[0]({});
  await settle();
  expect(calls).toEqual([['DELETE', '/api/agents/shop/orders/1', { expect: 'Second', revision: 7 }]]);
  expect(notice().textContent).toContain('Order removed.');
  expect(notice().textContent).toContain('back at the end of the list');
  expect(page.document.activeElement!.getAttribute('aria-label')).toBe('Remove order 2');
  expect(page.app.querySelectorAll('.reads-block')[2].querySelectorAll('li').map((li) => li.textContent)).toEqual(['First', 'Third']);
  notice().querySelector('button')!.listeners.click[0]({});
  await settle();
  expect(calls[1]).toEqual(['POST', '/api/agents/shop/orders', { text: 'Second' }]);
  expect(page.app.querySelectorAll('.reads-block')[2].querySelectorAll('li').map((li) => li.textContent)).toEqual(['First', 'Third', 'Second']);
  expect(notice().textContent).toBe('Order added back at the end of the list.');
});

it("moves focus to the add input when the last order is removed", async () => {
  const { page } = ordersPage(['Only'], ok);
  removeSquares(page)[0].listeners.click[0]({});
  await settle();
  expect(page.document.activeElement).toBe(page.app.querySelector('#order-input'));
});

it("shows a stale remove beside the list and redraws the current orders", async () => {
  const { page, notice } = ordersPage(['Old'], () => new Response(JSON.stringify({ error: 'orders changed; refresh' }), { status: 409, headers: { 'content-type': 'application/json' } }));
  removeSquares(page)[0].listeners.click[0]({});
  // Another tab changed the orders; the stream brings the current list.
  page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['Newer'] } });
  await settle();
  expect(notice().textContent).toBe('Orders changed. The list now shows the current orders.');
  expect(page.app.querySelectorAll('.reads-block')[2].querySelectorAll('li').map((li) => li.textContent)).toEqual(['Newer']);
  expect(page.app.querySelector('.error')).toBeNull();
});

it("shows a refused add's reason beside the list and keeps the draft", async () => {
  const { page, notice } = ordersPage([], () => new Response(JSON.stringify({ error: 'text must be 1-4000 characters' }), { status: 400, headers: { 'content-type': 'application/json' } }));
  page.app.querySelector('#order-input')!.listeners.input[0]({ target: { value: 'Too long' } });
  page.app.querySelector('#order-input')!.closest('form')!.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(notice().textContent).toBe('text must be 1-4000 characters');
  expect(page.app.querySelector('#order-input')!.getAttribute('value')).toBe('Too long');
});

it("asks before leaving Settings with an order typed but not added", () => {
  const page = bootPage(); page.setView(demoView()); page.render(); page.selectTab('settings');
  page.app.querySelector('#order-input')!.listeners.input[0]({ target: { value: 'Half-typed order' } });
  page.setDiscard(false);
  page.selectTab('timeline');
  expect(page.ui.tab).toBe('settings');
  page.setDiscard(true);
  page.selectTab('timeline');
  expect(page.ui.tab).toBe('timeline');
  page.selectTab('settings');
  expect(page.app.querySelector('#order-input')!.getAttribute('value')).toBe('');
});

// gh#123: an order's wording changes in place, in one request, keeping its position.
it("edits an order in its row and saves it in place, returning focus to its pencil", async () => {
  const { page, calls, notice } = ordersPage(['Keep **bids** small', 'Be brief'], ok);
  const squares = page.app.querySelectorAll('.reads-block')[2].querySelectorAll('.row-actions button');
  expect(squares.map((button) => button.getAttribute('aria-label'))).toEqual(['Edit order 1', 'Remove order 1', 'Edit order 2', 'Remove order 2']);
  squares[0].listeners.click[0]({});
  const editor = page.app.querySelector('#order-edit')!;
  expect(editor.getAttribute('value')).toBe('Keep **bids** small');
  expect(editor.getAttribute('aria-label')).toBe('Order 1');
  expect(page.document.activeElement).toBe(editor);
  editor.listeners.input[0]({ target: { value: 'Keep **bids** tiny' } });
  editor.closest('form')!.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(calls).toEqual([['PUT', '/api/agents/shop/orders/0', { expect: 'Keep **bids** small', text: 'Keep **bids** tiny', revision: 7 }]]);
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(page.app.querySelectorAll('.reads-block')[2].querySelectorAll('li').map((li) => li.textContent)).toEqual(['Keep bids tiny', 'Be brief']);
  expect(notice().textContent).toBe('Order saved. The agent reads it from its next turn.');
  expect(page.document.activeElement!.getAttribute('aria-label')).toBe('Edit order 1');
});

it("sends the list revision it rendered with an order edit and delete, and one more after its own change", async () => {
  const calls: [string, unknown][] = [];
  const page = bootPage(async (path: unknown, init?: unknown) => {
    const { method = 'GET', body } = (init ?? {}) as RequestInit;
    if (path === '/api/agents') return new Response(JSON.stringify(rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 })));
    calls.push([method, body ? JSON.parse(String(body)) : undefined]);
    return new Response(null, { status: 204 });
  });
  page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['First', 'Second'], orderRevision: 7 }, notesRevision: 4 }); page.ui.tab = 'settings'; page.render();
  const buttons = () => page.app.querySelectorAll('.reads-block')[2].querySelectorAll('.row-actions button');
  buttons()[1].listeners.click[0]({});
  await settle();
  buttons()[1].listeners.click[0]({});
  await settle();
  expect(calls).toEqual([['DELETE', { expect: 'First', revision: 7 }], ['DELETE', { expect: 'Second', revision: 8 }]]);
});

it("sends the advanced revision when the new row is removed right after an add, with the live update held back", async () => {
  const { page, calls } = ordersPage(['First'], ok);
  page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['First'], orderRevision: 7 } }); page.render();
  page.app.querySelector('#order-input')!.listeners.input[0]({ target: { value: 'Second' } });
  page.app.querySelector('#order-input')!.closest('form')!.listeners.submit[0]({ preventDefault() {} });
  await settle();
  page.app.querySelectorAll('.reads-block')[2].querySelectorAll('.row-actions button')[3].listeners.click[0]({});
  await settle();
  expect(calls).toEqual([['POST', '/api/agents/shop/orders', { text: 'Second' }], ['DELETE', '/api/agents/shop/orders/1', { expect: 'Second', revision: 8 }]]);
});

it("keeps the live view when it shows a save before its response arrives, so the next removal sends the live revision", async () => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  let first = true;
  const { page, calls } = ordersPage(['A', 'B', 'C'], (() => { if (first) { first = false; return held; } return ok(); }) as never);
  page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['A', 'B', 'C'], orderRevision: 7 } }); page.render();
  page.app.querySelectorAll('.reads-block')[2].querySelectorAll('.row-actions button')[0].listeners.click[0]({});
  const editor = page.app.querySelector('#order-edit')!;
  editor.listeners.input[0]({ target: { value: 'A2' } });
  editor.closest('form')!.listeners.submit[0]({ preventDefault() {} });
  page.acceptView({ ...demoView(), operator: { ...demoView().operator, orders: ['A2', 'B', 'C'], orderRevision: 8 } });
  page.render();
  release(ok());
  await settle();
  page.app.querySelectorAll('.reads-block')[2].querySelectorAll('.row-actions button')[5].listeners.click[0]({});
  await settle();
  expect(calls.at(-1)).toEqual(['DELETE', '/api/agents/shop/orders/2', { expect: 'C', revision: 8 }]);
});

it("offers Undo for a note delete whose live update arrived before the response, and Undo restores it", async () => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  let first = true;
  const { page, calls, block } = notesPage(['First', 'Second'], (() => { if (first) { first = false; return held; } return Promise.resolve(new Response(null, { status: 204 })); }) as never);
  block().querySelectorAll('.row-actions button')[3].listeners.click[0]({});
  page.acceptView({ ...demoView(), notes: ['First'], notesRevision: 5 });
  release(new Response(null, { status: 204 }));
  await settle();
  const undo = nodes(block()).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Undo');
  expect(undo).toBeTruthy();
  undo!.listeners.click[0]({});
  await settle();
  expect(calls.at(-1)).toEqual(['POST', '/api/agents/shop/notes', { text: 'Second' }]);
});

it("cancels an order edit with Escape or Cancel without sending anything", () => {
  const { page, calls } = ordersPage(['Be brief'], ok);
  page.app.querySelector('.row-actions button')!.listeners.click[0]({});
  page.app.querySelector('#order-edit')!.listeners.keydown[0]({ key: 'Escape', preventDefault() {} });
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(page.document.activeElement!.getAttribute('aria-label')).toBe('Edit order 1');
  page.app.querySelector('.row-actions button')!.listeners.click[0]({});
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Cancel')!.listeners.click[0]({});
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(calls).toEqual([]);
});

// gh#125: the owner edits and removes the agent's notes; each write waits for the agent's turn to end.
const notesPage = (notes: string[], answer: () => Promise<Response>) => {
  const calls: [string, string, unknown][] = [];
  const page = bootPage(async (path: unknown, init?: unknown) => {
    const { method = 'GET', body } = (init ?? {}) as RequestInit;
    if (path === '/api/agents') return new Response(JSON.stringify(rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 })));
    calls.push([method, String(path), body ? JSON.parse(String(body)) : undefined]);
    return answer();
  });
  page.setView({ ...demoView(), notes, notesRevision: 4 }); page.ui.tab = 'settings'; page.render();
  const block = () => page.app.querySelectorAll('.reads-block')[1];
  return { page, calls, block, notice: () => block().querySelector('.note-notice')! };
};

it("edits a note in place and shows no waiting notice, because the write lands at once", async () => {
  let answer = (_: Response) => {};
  const { page, calls, block, notice } = notesPage(['Use US spelling'], () => new Promise((resolve) => { answer = resolve; }));
  expect(block().textContent).toContain('the agent adds these, you can edit or remove them');
  expect(block().querySelectorAll('.row-actions button').map((button) => button.getAttribute('aria-label'))).toEqual(['Edit note 1', 'Remove note 1']);
  block().querySelector('.row-actions button')!.listeners.click[0]({});
  const editor = page.app.querySelector('#note-edit')!;
  expect(editor.getAttribute('value')).toBe('Use US spelling');
  editor.listeners.input[0]({ target: { value: 'Use US spelling everywhere' } });
  editor.closest('form')!.listeners.submit[0]({ preventDefault() {} });
  expect(notice().textContent).toBe('');
  answer(new Response(null, { status: 204 }));
  await settle();
  expect(calls).toEqual([['PUT', '/api/agents/shop/notes/0', { expect: 'Use US spelling', text: 'Use US spelling everywhere', revision: 4 }]]);
  expect(block().querySelectorAll('li').map((li) => li.textContent)).toEqual(['Use US spelling everywhere']);
  expect(notice().textContent).toBe('Note saved. The agent reads it from its next turn.');
  expect(page.document.activeElement!.getAttribute('aria-label')).toBe('Edit note 1');
});

it("removes a note with Undo through the owner's write path, and reports a note the agent changed meanwhile", async () => {
  const answers = [new Response(null, { status: 204 }), new Response(null, { status: 204 }), new Response(JSON.stringify({ error: 'notes changed; refresh' }), { status: 409, headers: { 'content-type': 'application/json' } })];
  const { page, calls, block, notice } = notesPage(['First', 'Second'], async () => answers.shift()!);
  block().querySelectorAll('.row-actions button')[3].listeners.click[0]({});
  await settle();
  expect(notice().textContent).toContain('Note removed.');
  expect(page.document.activeElement!.getAttribute('aria-label')).toBe('Remove note 1');
  notice().querySelector('button')!.listeners.click[0]({});
  await settle();
  expect(block().querySelectorAll('li').map((li) => li.textContent)).toEqual(['First', 'Second']);
  expect(notice().textContent).toBe('Note added back at the end of the list.');
  block().querySelectorAll('.row-actions button')[1].listeners.click[0]({});
  await settle();
  expect(notice().textContent).toBe('Notes changed. The list now shows the current notes.');
  expect(calls).toEqual([
    ['DELETE', '/api/agents/shop/notes/1', { expect: 'Second', revision: 4 }],
    ['POST', '/api/agents/shop/notes', { text: 'Second' }],
    ['DELETE', '/api/agents/shop/notes/0', { expect: 'First', revision: 6 }],
  ]);
});

// gh#127: the spending limits are edited where they are shown, with their own confirm.
const limitsPage = (answer: () => Response) => {
  const calls: [string, string, unknown][] = [];
  const page = bootPage(async (path: unknown, init?: unknown) => {
    const { method = 'GET', body } = (init ?? {}) as RequestInit;
    if (path === '/api/agents') return new Response(JSON.stringify(rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 })));
    calls.push([method, String(path), body ? JSON.parse(String(body)) : undefined]);
    return answer();
  });
  const view = { ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } };
  page.setView(view); page.ui.tab = 'settings'; page.render();
  const card = () => page.app.querySelector('aside')!;
  const type = (key: string, value: string) => page.app.querySelector('#limit-' + key)!.listeners.input[0]({ target: { value } });
  const pencil = (name: string) => card().querySelectorAll('button').find((button) => button.getAttribute('aria-label') === name)!.listeners.click[0]({});
  return { page, calls, card, type, pencil, view };
};

it("edits a limit in the card, spells out the change and warns when a limit is cleared", () => {
  const { page, card, type, pencil } = limitsPage(() => new Response(null, { status: 204 }));
  expect(nodes(page.app).some((node) => node.textContent === 'Per job limit ($)')).toBe(false);
  expect(card().querySelectorAll('.row-actions button').map((button) => button.getAttribute('aria-label'))).toEqual(['Edit per job limit', 'Edit daily limit']);
  pencil('Edit per job limit');
  const input = page.app.querySelector('#limit-perJobUsd')!;
  expect(page.document.activeElement).toBe(input);
  expect([input.getAttribute('min'), input.getAttribute('step'), input.getAttribute('value')]).toEqual(['0', '0.01', '20']);
  type('perJobUsd', '15');
  expect(card().querySelector('#limit-confirm')!.textContent).toContain('Per job limit $20.00 → $15.00');
  expect(card().textContent).toContain('Takes effect when the agent reopens. Spending already counted today still counts.');
  pencil('Edit daily limit');
  type('dailyUsd', '');
  expect(card().querySelector('#limit-confirm')!.textContent).toContain('Daily limit $50.00 → no limit');
  expect(card().querySelector('#limit-confirm')!.textContent).toContain("Nothing will cap what this agent commits in a day. Standing orders can't do it.");
  nodes(card()).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Cancel')!.listeners.click[0]({});
  expect(card().querySelector('#limit-perJobUsd')).toBeNull();
  expect(card().querySelector('#limit-confirm')!.textContent).toBe('');
});

it("saves only the limits with the rendered limits pinned, leaving an instructions draft unsent", async () => {
  const { page, calls, type, pencil, view } = limitsPage(() => new Response(null, { status: 204 }));
  page.ui.specDraft = { ...view.spec, instructions: 'Unsaved instructions' };
  pencil('Edit per job limit');
  type('perJobUsd', '15');
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Confirm, save & reopen')!.listeners.click[0]({});
  await settle();
  expect(calls).toEqual([['PUT', '/api/agents/shop/spec', { ...view.spec, limits: { perJobUsd: 15, dailyUsd: 50 }, expectLimits: { perJobUsd: 20, dailyUsd: 50 } }]]);
  expect(page.ui.specDraft).toMatchObject({ instructions: 'Unsaved instructions' });
  // The card keeps the saved values until the host reports the reopened spec.
  expect(page.app.querySelector('aside')!.querySelectorAll('.limit .num').map((node) => node.textContent)).toEqual(['$20.00', '$50.00']);
});

it("asks again with the current values when another tab changed the limits", async () => {
  const { page, card, type, pencil } = limitsPage(() => new Response(JSON.stringify({ error: 'limits changed; refresh' }), { status: 409, headers: { 'content-type': 'application/json' } }));
  pencil('Edit per job limit');
  type('perJobUsd', '15');
  // The other tab's change reaches this one through the stream.
  page.setView({ ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 25, dailyUsd: 50 } } });
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Confirm, save & reopen')!.listeners.click[0]({});
  await settle();
  expect(card().textContent).toContain('Limits changed in another tab or the terminal UI.');
  expect(card().querySelector('#limit-confirm')!.textContent).toContain('Per job limit $25.00 → $15.00');
});

it("never sends a stale limit from the agent.json form's draft", () => {
  const requests: unknown[] = [];
  const page = bootPage((_path, init) => { requests.push(JSON.parse(String((init as RequestInit).body))); return new Promise<never>(() => {}); });
  page.setView({ ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } }); page.ui.tab = 'settings'; page.render();
  page.ui.specDraft = { ...demoView().spec, instructions: 'New words', limits: { perJobUsd: 99 } }; page.render();
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
  expect(requests).toEqual([expect.objectContaining({ instructions: 'New words', limits: { perJobUsd: 20, dailyUsd: 50 } })]);
});

it("pins the limits the agent.json form was drafted against when it saves", () => {
  const requests: unknown[] = [];
  const page = bootPage((_path, init) => { requests.push(JSON.parse(String((init as RequestInit).body))); return new Promise<never>(() => {}); });
  page.setView({ ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } }); page.ui.tab = 'settings'; page.render();
  page.ui.specDraft = { ...demoView().spec, instructions: 'New words', limits: { perJobUsd: 99 } }; page.render();
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
  expect(requests).toEqual([expect.objectContaining({ limits: { perJobUsd: 20, dailyUsd: 50 }, expectLimits: { perJobUsd: 20, dailyUsd: 50 } })]);
});

it("keeps the agent.json draft and says why when its save is refused because the limits changed elsewhere", async () => {
  const page = bootPage((_path, init) => (init as RequestInit).method === 'PUT' ? Promise.resolve(new Response(JSON.stringify({ error: 'limits changed; refresh' }), { status: 409, headers: { 'content-type': 'application/json' } })) : new Promise<never>(() => {}));
  page.setView({ ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } }); page.ui.tab = 'settings'; page.render();
  page.ui.specDraft = { ...demoView().spec, instructions: 'New words' }; page.render();
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
  await settle();
  expect((page.ui as unknown as { error: string }).error).toContain('Limits changed in another tab or the terminal UI');
  expect(page.ui.specDraft).toMatchObject({ instructions: 'New words' });
});

it("draws the refused save's warning when the new agent view arrived before the refusal", async () => {
  let refuse = () => {};
  const page = bootPage((_path, init) => (init as RequestInit).method === 'PUT'
    ? new Promise<Response>((resolve) => { refuse = () => resolve(new Response(JSON.stringify({ error: 'limits changed; refresh' }), { status: 409, headers: { 'content-type': 'application/json' } })); })
    : new Promise<never>(() => {}));
  const stale = { ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } };
  page.setView(stale); page.ui.tab = 'settings'; page.render();
  page.ui.specDraft = { ...stale.spec, instructions: 'New words' }; page.render();
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
  page.acceptView({ ...stale, spec: { ...stale.spec, limits: { perJobUsd: 15, dailyUsd: 50 } } });
  refuse();
  await settle();
  expect(page.app.textContent).toContain('Limits changed in another tab or the terminal UI');
});

it("draws the refused save's warning in place when the instructions field has focus, keeping focus and typed text", async () => {
  let refuse = () => {};
  const page = bootPage((_path, init) => (init as RequestInit).method === 'PUT'
    ? new Promise<Response>((resolve) => { refuse = () => resolve(new Response(JSON.stringify({ error: 'limits changed; refresh' }), { status: 409, headers: { 'content-type': 'application/json' } })); })
    : new Promise<never>(() => {}));
  const stale = { ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } };
  page.setView(stale); page.ui.tab = 'settings'; page.render();
  page.ui.specDraft = { ...stale.spec, instructions: 'New words' }; page.render();
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
  page.acceptView({ ...stale, spec: { ...stale.spec, limits: { perJobUsd: 15, dailyUsd: 50 } } });
  const field = nodes(page.app).find((node) => node.tagName === 'TEXTAREA')!;
  field.focus();
  refuse();
  await settle();
  expect(page.app.textContent).toContain('Limits changed in another tab or the terminal UI');
  expect(page.document.activeElement).toBe(field);
  expect(page.app.contains(field)).toBe(true);
  expect(page.ui.specDraft).toMatchObject({ instructions: 'New words' });
});

// A host that answers the roster and one action, each matched whole, and records every other request.
const oneAction = (method: string, url: string, body: unknown, reply: () => Response) => {
  const unexpected: unknown[] = [], actions: unknown[] = [];
  const fetch = async (path?: unknown, init?: unknown) => {
    const request = init as RequestInit;
    const sent = { method: request.method, url: String(path), authorization: (request.headers as Record<string, string>).authorization, body: request.body === undefined ? undefined : JSON.parse(String(request.body)) as unknown };
    if (isDeepStrictEqual(sent, { method, url, authorization: 'Bearer test', body })) { actions.push(sent); return reply(); }
    if (isDeepStrictEqual(sent, { method: 'GET', url: '/api/agents', authorization: 'Bearer test', body: undefined })) return new Response(JSON.stringify(rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 })));
    unexpected.push(sent);
    return new Response(null, { status: 500 });
  };
  return { fetch, actions, unexpected };
};

const LIMITS_CHANGED_ELSEWHERE = 'Limits changed in another tab or the terminal UI. The card shows the current values; check the change and confirm again.';
it.each([
  ['a reworded limits_changed', () => refusedBy(409, 'limits_changed'), LIMITS_CHANGED_ELSEWHERE],
  ["an older host's nameless limits conflict", () => new Response(JSON.stringify({ error: 'limits changed; refresh' }), { status: 409 }), LIMITS_CHANGED_ELSEWHERE],
  ['lifecycle_changed', () => refusedBy(409, 'lifecycle_changed', 'agent lifecycle changed; refresh before trying again'), 'agent lifecycle changed; refresh before trying again'],
  ['not_ready', () => refusedBy(409, 'not_ready', 'agent is not ready'), 'agent is not ready'],
  ['an unknown name', () => refusedBy(409, 'future_name', 'a newer host says why'), 'a newer host says why'],
] as const)("console refusals (AGENTS.md, Every console refusal has a name): the Limits card says the limits changed only for limits_changed: %s", async (_label, reply, shown) => {
  const view = { ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } };
  const host = oneAction('PUT', '/api/agents/shop/spec', { ...view.spec, limits: { perJobUsd: 15, dailyUsd: 50 }, expectLimits: { perJobUsd: 20, dailyUsd: 50 } }, reply);
  const page = bootPage(host.fetch);
  page.setView(view); page.ui.tab = 'settings'; page.render();
  const card = () => page.app.querySelector('aside')!;
  card().querySelectorAll('button').find((button) => button.getAttribute('aria-label') === 'Edit per job limit')!.listeners.click[0]({});
  page.app.querySelector('#limit-perJobUsd')!.listeners.input[0]({ target: { value: '15' } });
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Confirm, save & reopen')!.listeners.click[0]({});
  await settle();
  expect(card().textContent).toContain(shown);
  expect(card().textContent.includes(LIMITS_CHANGED_ELSEWHERE)).toBe(shown === LIMITS_CHANGED_ELSEWHERE);
  // The edit stays open with the typed value, to confirm again.
  expect(card().querySelector('#limit-perJobUsd')!.getAttribute('value')).toBe('15');
  expect(card().querySelector('#limit-confirm')!.textContent).toContain('Per job limit $20.00 → $15.00');
  expect(host.actions).toHaveLength(1);
  expect(host.unexpected).toEqual([]);
});

it("console refusals (AGENTS.md, Every console refusal has a name): the page recovers by name when every sentence is reworded", async () => {
  const orders = ordersPage(['Old'], () => refusedBy(409, "orders_changed"));
  removeSquares(orders.page)[0].listeners.click[0]({});
  await settle();
  expect(orders.notice().textContent).toBe('Orders changed. The list now shows the current orders.');

  const notes = notesPage(['Old'], async () => refusedBy(409, "notes_changed"));
  notes.block().querySelectorAll('.row-actions button')[1].listeners.click[0]({});
  await settle();
  expect(notes.notice().textContent).toBe('Notes changed. The list now shows the current notes.');

  const saved = { ...demoView().spec, instructions: 'New words', limits: { perJobUsd: 20, dailyUsd: 50 }, expectLimits: { perJobUsd: 20, dailyUsd: 50 } };
  const specHost = oneAction('PUT', '/api/agents/shop/spec', saved, () => refusedBy(409, "limits_changed"));
  const spec = bootPage(specHost.fetch);
  spec.setView({ ...demoView(), spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } }); spec.ui.tab = 'settings'; spec.render();
  spec.ui.specDraft = { ...demoView().spec, instructions: 'New words' }; spec.render();
  nodes(spec.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Save & reopen')!.listeners.click[0]({});
  await settle();
  expect(spec.app.textContent).toContain('Limits changed in another tab or the terminal UI');
  expect(specHost.actions).toHaveLength(1);
  expect(specHost.unexpected).toEqual([]);

  const h = draftHost(); await h.ready();
  h.rows[23] = { ...(h.rows[23] as object), kind: "operator", archivable: true };
  await h.open(23);
  nodes(h.page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Archive')!.listeners.click[0]({});
  h.posts[0].finish(refusedBy(409, "conversations_changed")); await settle();
  expect(h.page.app.textContent).toContain('The conversation list changed first');

  const gone = draftHost(false, 1, "/agents/shop?c=99", true); await gone.ready();
  gone.answer99(() => refusedBy(404, "no_conversation"));
  await gone.shop("ready");
  expect(gone.page.app.textContent).toContain("Open this agent's default conversation");

  for (const [status, name] of [[404, "message_not_found"], [409, "message_placed"]] as const) {
    const queueHost = oneAction('POST', '/api/agents/shop/steer/only', undefined, () => refusedBy(status, name));
    const queue = bootPage(queueHost.fetch);
    queue.setView({ ...demoView(), queuedMessages: [{ requestId: 'only', text: 'Only', mode: 'followUp' }] }); queue.render();
    await queue.promoteMessage('only', 'shop');
    expect(queue.app.querySelector('.queue-notice')?.textContent).toBe('The agent already has this message.');
    expect(queueHost.actions).toHaveLength(1);
    expect(queueHost.unexpected).toEqual([]);
  }
});

const goneRoster = (agents: unknown[]) => ({ env: 'local', agents });
const shopOnly = [{ id: 'shop', role: 'poster', state: 'ready', generation: 0 }];
const badShop = [{ id: 'shop', role: 'poster', state: 'ready' }];

it("shows and clears the roster warning while the agent picker keeps focus", async () => {
  let roster: unknown = goneRoster(shopOnly);
  const page = bootPage((path) => Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? roster : demoView()))), '/agents/gone', { token: 'test' });
  await page.refresh(); await settle();
  page.app.querySelector('select[aria-label="Agent"]')!.focus();
  roster = goneRoster(badShop); await page.refresh(); await settle();
  expect(page.app.textContent).toContain('Invalid agent');
  expect(page.app.querySelector('form.composer')).toBeNull();
  roster = goneRoster(shopOnly); await page.refresh(); await settle();
  expect(page.app.textContent).not.toContain('Invalid agent');
  expect(page.document.activeElement?.getAttribute('aria-label')).toBe('Agent');
});

it("removes the composer on the first invalid poll and erases nothing typed on the second", async () => {
  let roster: unknown = goneRoster(shopOnly);
  const page = bootPage((path) => Promise.resolve(new Response(JSON.stringify(path === '/api/agents' ? roster : demoView()))), '/agents/gone', { token: 'test' });
  await page.refresh(); await settle();
  page.app.querySelector('select[aria-label="Agent"]')!.focus();
  roster = goneRoster(badShop); await page.refresh(); await settle();
  expect(page.app.querySelector('form.composer')).toBeNull();
  expect(page.app.querySelector('textarea')).toBeNull();
  await page.refresh(); await settle();
  expect(page.app.querySelector('textarea')).toBeNull();
});

const conflictReply = (error: string) => new Response(JSON.stringify({ error }), { status: 409, headers: { 'content-type': 'application/json' } });
const bothLists = (orders: string[], notes: string[], answer: (method: string, path: string, body: unknown) => Response | Promise<Response>, roster: () => Promise<Response> | Response = () => new Response(JSON.stringify(rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 })))) => {
  const calls: [string, string, unknown][] = [];
  const page = bootPage(async (path: unknown, init?: unknown) => {
    const { method = 'GET', body } = (init ?? {}) as RequestInit;
    if (path === '/api/agents') return roster();
    const parsed = body ? JSON.parse(String(body)) : undefined;
    calls.push([method, String(path), parsed]);
    return answer(method, String(path), parsed);
  });
  const view = (next: { orders?: string[]; notes?: string[]; orderRevision?: number } = {}) => ({ ...demoView(), operator: { ...demoView().operator, orders: next.orders ?? orders, orderRevision: next.orderRevision ?? 7 }, notes: next.notes ?? notes, notesRevision: 4 });
  page.setView(view()); page.ui.tab = 'settings'; page.render();
  const orderBlock = () => page.app.querySelectorAll('.reads-block')[2];
  const noteBlock = () => page.app.querySelectorAll('.reads-block')[1];
  const orderTexts = () => orderBlock().querySelectorAll('li').map((li) => li.textContent);
  const action = (verb: string) => (block: () => FakeNode, row: number) => block().querySelectorAll('.row-actions button').find((button) => /^(Edit|Remove) (order|note) (\d+)$/.test(button.getAttribute('aria-label')!) && button.getAttribute('aria-label')!.startsWith(verb) && button.getAttribute('aria-label')!.endsWith(' ' + (row + 1)))!;
  const pencil = action('Edit'), remove = action('Remove');
  const type = (selector: string, value: string) => page.app.querySelector(selector)!.listeners.input[0]({ target: { value } });
  const submit = (selector: string) => page.app.querySelector(selector)!.closest('form')!.listeners.submit[0]({ preventDefault() {} });
  return { page, calls, view, orderBlock, noteBlock, orderTexts, pencil, remove, type, submit, notice: () => page.app.querySelector('.order-notice')! };
};

it("asks before opening another row or switching lists while a draft is dirty, and keeps it on decline", () => {
  const { page, orderBlock, noteBlock, pencil, type } = bothLists(['First', 'Second'], ['A note'], () => new Response(null, { status: 204 }));
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'First, edited');
  page.setDiscard(false);
  pencil(orderBlock, 1).listeners.click[0]({});
  pencil(noteBlock, 0).listeners.click[0]({});
  page.document.activeElement = null;
  page.render();
  expect(page.app.querySelector('#note-edit')).toBeNull();
  expect(orderBlock().querySelectorAll('li')[1].querySelector('#order-edit')).toBeNull();
  expect(orderBlock().querySelectorAll('li')[0].querySelector('#order-edit')!.getAttribute('value')).toBe('First, edited');
  page.setDiscard(true);
  pencil(noteBlock, 0).listeners.click[0]({});
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(page.app.querySelector('#note-edit')!.getAttribute('value')).toBe('A note');
});

it("clears the add input and blocks a second submit as soon as the POST succeeds, while the GET is held", async () => {
  const { page, calls, type, submit } = bothLists([], [], () => new Response(null, { status: 204 }), () => new Promise<Response>(() => {}));
  type('#order-input', 'Skip phone jobs');
  submit('#order-input');
  submit('#order-input');
  await settle();
  submit('#order-input');
  expect(calls).toEqual([['POST', '/api/agents/shop/orders', { text: 'Skip phone jobs' }]]);
  expect(page.app.querySelector('#order-input')!.getAttribute('value')).toBe('');
  expect(page.app.querySelector('.order-notice')!.textContent).toBe('Order added. The agent reads it from its next turn.');
});

it("a live view with my own save before the PUT ack leaves no unsaved copy and no discard prompt", async () => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const { page, view, orderBlock, orderTexts, pencil, type, submit } = bothLists(['A', 'B'], [], () => held as never);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'A2');
  submit('#order-edit');
  page.acceptView(view({ orders: ['A2', 'B'], orderRevision: 8 }));
  page.setDiscard(false);
  release(new Response(null, { status: 204 }));
  await settle();
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(orderTexts()).toEqual(['A2', 'B']);
  page.selectTab('timeline');
  expect(page.ui.tab).toBe('timeline');
});

it("a late POST ack after cancel keeps a fresh add draft with the same text", async () => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const { page, orderTexts, type, submit } = bothLists([], [], () => held as never);
  type('#order-input', 'Skip phone jobs');
  submit('#order-input');
  page.selectTab('timeline');
  page.selectTab('settings');
  type('#order-input', 'Skip phone jobs');
  release(new Response(null, { status: 204 }));
  await settle();
  expect(page.app.querySelector('#order-input')!.getAttribute('value')).toBe('Skip phone jobs');
  expect(orderTexts()).toEqual(['Skip phone jobs']);
});

it("a 409 keeps the edit conflicted with copy-out text, and carry sends the selected row's text and revision", async () => {
  const answers = [() => conflictReply('orders changed; refresh'), () => new Response(null, { status: 204 })];
  const { page, calls, view, orderBlock, pencil, type, submit, notice } = bothLists(['Old', 'Other'], [], () => answers.shift()!());
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  page.acceptView(view({ orders: ['Fresh', 'Other'], orderRevision: 8 }));
  await settle();
  expect(notice().textContent).toBe('Orders changed. The list now shows the current orders.');
  expect(page.app.querySelector('#order-edit')).toBeNull();
  const conflict = page.app.querySelector('.conflict')!;
  expect(conflict.textContent).toContain('Mine');
  const carry = nodes(conflict.closest('.reads-block')!).find((node) => node.getAttribute('aria-label') === 'Use my edit on order 2')!;
  carry.listeners.click[0]({});
  expect(page.app.querySelector('.conflict')).toBeNull();
  expect(orderBlock().querySelectorAll('li')[1].querySelector('#order-edit')!.getAttribute('value')).toBe('Mine');
  submit('#order-edit');
  await settle();
  expect(calls.at(-1)).toEqual(['PUT', '/api/agents/shop/orders/1', { expect: 'Other', text: 'Mine', revision: 8 }]);
});

it.each([['204', () => new Response(null, { status: 204 })], ['409', () => conflictReply('orders changed; refresh')]])("a late delete ack (%s) does not close an editor on another row", async (_name, reply) => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const { page, orderBlock, pencil, remove, type } = bothLists(['A', 'B', 'C'], [], () => held as never);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'A2');
  remove(orderBlock, 1).listeners.click[0]({});
  release(reply());
  await settle();
  expect(orderBlock().querySelectorAll('li')[0].querySelector('#order-edit')!.getAttribute('value')).toBe('A2');
});

it("a held save ack with more typing keeps the editor and the next save sends the rebased expect and revision", async () => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const answers = [() => held, () => Promise.resolve(new Response(null, { status: 204 }))];
  const { page, calls, orderBlock, orderTexts, pencil, type, submit } = bothLists(['A', 'B'], [], () => answers.shift()!() as never);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'A2');
  submit('#order-edit');
  type('#order-edit', 'A23');
  release(new Response(null, { status: 204 }));
  await settle();
  expect(orderTexts()[0]).not.toBe('A23');
  expect(orderBlock().querySelectorAll('li')[0].querySelector('#order-edit')!.getAttribute('value')).toBe('A23');
  submit('#order-edit');
  await settle();
  expect(calls.map(([method, , body]) => [method, body])).toEqual([['PUT', { expect: 'A', text: 'A2', revision: 7 }], ['PUT', { expect: 'A2', text: 'A23', revision: 8 }]]);
  expect(page.app.querySelector('#order-edit')).toBeNull();
});

it("keeps the add draft and shows the lifecycle reason when a 409 is not a list conflict", async () => {
  const { page, type, submit, notice } = bothLists([], [], () => conflictReply('agent lifecycle changed; refresh before trying again'));
  type('#order-input', 'Skip phone jobs');
  submit('#order-input');
  await settle();
  expect(notice().textContent).toBe('agent lifecycle changed; refresh before trying again');
  expect(page.app.querySelector('#order-input')!.getAttribute('value')).toBe('Skip phone jobs');
});

it("keeps an edit whose row a live view removed reachable in the conflict box, and carry moves it to a row", async () => {
  const { page, view, calls, orderBlock, pencil, type, submit } = bothLists(['A', 'B'], [], () => new Response(null, { status: 204 }));
  pencil(orderBlock, 1).listeners.click[0]({});
  type('#order-edit', 'B2');
  page.document.activeElement = null;
  page.acceptView(view({ orders: ['A'], orderRevision: 8 }));
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(page.app.querySelector('.conflict')!.textContent).toContain('B2');
  nodes(page.app).find((node) => node.getAttribute('aria-label') === 'Use my edit on order 1')!.listeners.click[0]({});
  submit('#order-edit');
  await settle();
  expect(calls).toEqual([['PUT', '/api/agents/shop/orders/0', { expect: 'A', text: 'B2', revision: 8 }]]);
});

it("asks before leaving Settings while an add is pending, and a rejected add keeps its text", async () => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const { page, type, submit } = bothLists([], [], () => held as never);
  type('#order-input', 'Skip phone jobs');
  submit('#order-input');
  page.setDiscard(false);
  page.selectTab('timeline');
  expect(page.ui.tab).toBe('settings');
  release(new Response(JSON.stringify({ error: 'text must be 1-4000 characters' }), { status: 400, headers: { 'content-type': 'application/json' } }));
  await settle();
  expect(page.app.querySelector('#order-input')!.getAttribute('value')).toBe('Skip phone jobs');
  expect(page.app.querySelector('.order-notice')!.textContent).toBe('text must be 1-4000 characters');
});

it("refuses a carry button drawn for an older list revision and asks the owner to pick again", async () => {
  const answers = [() => conflictReply('orders changed; refresh'), () => new Response(null, { status: 204 })];
  const { page, calls, view, orderBlock, pencil, type, submit, notice } = bothLists(['A', 'X', 'X'], [], () => answers.shift()!());
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  page.document.activeElement = null;
  page.acceptView(view({ orders: ['A', 'X', 'X'], orderRevision: 8 }));
  await settle();
  const stale = nodes(page.app).find((node) => node.getAttribute('aria-label') === 'Use my edit on order 2')!;
  page.acceptView(view({ orders: ['X', 'X'], orderRevision: 9 }));
  stale.listeners.click[0]({});
  await settle();
  expect(calls).toHaveLength(1);
  expect(page.app.querySelector('.conflict')!.textContent).toContain('Mine');
  expect(notice().textContent).toBe('The list changed. Pick the row again.');
  expect(page.app.querySelector('#order-edit')).toBeNull();
});

it.each([['live view first', true], ['ack first', false]])("rebases an open edit when the owner's own add is acknowledged (%s)", async (_name, liveFirst) => {
  let release: (response: Response) => void = () => {};
  const held = new Promise<Response>((resolve) => { release = resolve; });
  const answers = [() => held, () => Promise.resolve(new Response(null, { status: 204 }))];
  const { page, calls, view, orderBlock, pencil, type, submit } = bothLists(['A'], [], () => answers.shift()!() as never);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-input', 'B');
  submit('#order-input');
  if (liveFirst) { page.acceptView(view({ orders: ['A', 'B'], orderRevision: 8 })); release(new Response(null, { status: 204 })); await settle(); }
  else { release(new Response(null, { status: 204 })); await settle(); page.acceptView(view({ orders: ['A', 'B'], orderRevision: 8 })); }
  type('#order-edit', 'A2');
  submit('#order-edit');
  await settle();
  expect(calls.at(-1)).toEqual(['PUT', '/api/agents/shop/orders/0', { expect: 'A', text: 'A2', revision: 8 }]);
});

it("a delete above an open edit conflicts it, and an older live view cannot bring the form back", async () => {
  const { page, calls, view, orderBlock, pencil, remove, type } = bothLists(['Remove me', 'X', 'X'], [], () => new Response(null, { status: 204 }));
  pencil(orderBlock, 1).listeners.click[0]({});
  type('#order-edit', 'Y');
  page.document.activeElement = null;
  remove(orderBlock, 0).listeners.click[0]({});
  await settle();
  page.document.activeElement = null;
  page.acceptView(view({ orders: ['Remove me', 'X', 'X'], orderRevision: 7 }));
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(page.app.querySelector('.conflict')!.textContent).toContain('Y');
  expect(nodes(page.app).some((node) => (node.getAttribute('aria-label') ?? '').startsWith('Use my edit on'))).toBe(true);
  expect(calls.filter(([method]) => method === 'PUT')).toEqual([]);
});

it("a note delete above an open edit conflicts it, and an older live view is rejected", async () => {
  const { page, view, noteBlock, pencil, remove, type } = bothLists([], ['Remove me', 'X', 'X'], () => new Response(null, { status: 204 }));
  pencil(noteBlock, 1).listeners.click[0]({});
  type('#note-edit', 'Y');
  page.document.activeElement = null;
  remove(noteBlock, 0).listeners.click[0]({});
  for (let turn = 0; turn < 20; turn++) await new Promise((done) => setImmediate(done));
  page.document.activeElement = null;
  // The delete bumped the notes revision, 4 to 5, on the view that the page draws. A view at 4 is older than that.
  page.acceptView(view({ notes: ['Remove me', 'X', 'X', 'OLDER'] }));
  page.render();
  expect(noteBlock().textContent).not.toContain('OLDER');
  expect(page.app.querySelector('#note-edit')).toBeNull();
  expect(page.app.querySelector('.conflict')!.textContent).toContain('Y');
  page.acceptView({ ...view({ notes: ['X', 'X', 'NEWER'] }), notesRevision: 5 });
  page.render();
  expect(noteBlock().textContent).toContain('NEWER');
});

it("refuses a Remove drawn for an older list after a redraw was suppressed", async () => {
  const answers = [() => conflictReply('orders changed; refresh'), () => new Response(null, { status: 204 })];
  const { page, calls, view, orderBlock, pencil, remove, type, submit, notice } = bothLists(['Edit', 'Before', 'X', 'Marker', 'X'], [], () => answers.shift()!());
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Edit 2');
  submit('#order-edit');
  await settle();
  expect(page.document.activeElement!.getAttribute('data-focus')).toBe('order-conflict');
  page.app.querySelector('#order-input')!.focus();
  page.acceptView(view({ orders: ['Edit', 'Marker', 'X'], orderRevision: 8 }));
  remove(orderBlock, 2).listeners.click[0]({});
  await settle();
  expect(calls.filter(([method]) => method === 'DELETE')).toEqual([]);
  expect(notice().textContent).toBe('The list changed. Pick the row again.');
});

it("keeps a poll that is newer than the owner's own ack, though the ack landed while it was in flight", async () => {
  let post: (response: Response) => void = () => {};
  let poll: (response: Response) => void = () => {};
  const held = (assign: (resolve: (response: Response) => void) => void) => new Promise<Response>((resolve) => assign(resolve));
  const { page, calls, view, orderBlock, orderTexts, pencil, type, submit } = bothLists(['A'], [], (method, path) => method === 'POST' ? held((resolve) => { post = resolve; }) : method === 'GET' ? held((resolve) => { poll = resolve; }) : new Response(null, { status: 204 }));
  page.streamUp(false);
  type('#order-input', 'D');
  submit('#order-input');
  await page.refresh();
  post(new Response(null, { status: 204 }));
  await settle();
  poll(new Response(JSON.stringify(view({ orders: ['A', 'D', 'E'], orderRevision: 9 }))));
  await settle();
  page.document.activeElement = null; page.render();
  expect(orderTexts()).toEqual(['A', 'D', 'E']);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'A2');
  submit('#order-edit');
  await settle();
  expect(calls.filter(([method]) => method === 'PUT')).toEqual([['PUT', '/api/agents/shop/orders/0', { expect: 'A', text: 'A2', revision: 9 }]]);
});

it("refuses a second write to a list while one is pending, and the next save carries the right revision", async () => {
  let post: (response: Response) => void = () => {};
  const { page, calls, view, orderBlock, pencil, remove, type, submit, notice } = bothLists(['A', 'B', 'C'], [], (method) => method === 'POST' ? new Promise<Response>((resolve) => { post = resolve; }) : new Response(null, { status: 204 }));
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'A2');
  type('#order-input', 'D');
  submit('#order-input');
  remove(orderBlock, 2).listeners.click[0]({});
  expect(calls.filter(([method]) => method === 'DELETE')).toEqual([]);
  expect(notice().textContent).toBe('Wait for the last change to finish.');
  type('#order-edit', 'A3');
  post(new Response(null, { status: 204 }));
  await settle();
  remove(orderBlock, 2).listeners.click[0]({});
  await settle();
  page.acceptView(view({ orders: ['A', 'B', 'D'], orderRevision: 9 }));
  submit('#order-edit');
  await settle();
  expect(calls.at(-1)).toEqual(['PUT', '/api/agents/shop/orders/0', { expect: 'A', text: 'A3', revision: 9 }]);
});

// starter#210 round 4.
const carryButtons = (page: { app: FakeNode }) => nodes(page.app).filter((node) => (node.getAttribute('aria-label') ?? '').startsWith('Use my edit on'));

it("offers no Use my edit until a fresh list arrives after a rejected save with the stream down", async () => {
  const polls: ((response: Response) => void)[] = [];
  const { page, calls, view, orderBlock, pencil, type, submit } = bothLists(['Old', 'Other'], [], (method) => method === 'PUT' ? conflictReply('orders changed; refresh') : method === 'GET' ? new Promise<Response>((resolve) => { polls.push(resolve); }) : new Response(null, { status: 204 }));
  page.streamUp(false);
  await page.refresh();
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  await settle();
  expect(page.app.querySelector('.conflict')!.textContent).toContain('Mine');
  expect(page.app.querySelector('.conflict')!.textContent).toContain('refreshing');
  expect(carryButtons(page)).toEqual([]);
  // The poll that began before the rejection is not a fresh list.
  polls[0](new Response(JSON.stringify(view())));
  await settle();
  expect(carryButtons(page)).toEqual([]);
  polls.at(-1)!(new Response(JSON.stringify(view({ orders: ['Fresh', 'Other'], orderRevision: 8 }))));
  await settle();
  expect(page.app.querySelector('.conflict')!.textContent).not.toContain('refreshing');
  expect(carryButtons(page).length).toBe(2);
  expect(calls.filter(([method]) => method === 'PUT').length).toBe(1);
});

it("returns without a redraw on a repeat submit, so focus stays in the pending add input", async () => {
  const { page, type, submit } = bothLists([], [], () => new Promise<Response>(() => {}));
  const input = page.app.querySelector('#order-input')!;
  type('#order-input', 'Skip phone jobs');
  input.focus();
  submit('#order-input');
  submit('#order-input');
  expect(page.app.querySelector('#order-input')).toBe(input);
  expect(page.document.activeElement).toBe(input);
  type('#order-input', 'Skip phone jobs now');
  expect(input.listeners.input.length).toBeGreaterThan(0);
});

it.each([[false], [true]])("a delete above an open editor warns, and offers carry and the leave confirm only when typed (typed=%s)", async (typed) => {
  const { page, view, orderBlock, pencil, remove, type } = bothLists(['First', 'Second'], [], () => new Response(null, { status: 204 }));
  pencil(orderBlock, 1).listeners.click[0]({});
  if (typed) type('#order-edit', 'Second, edited');
  remove(orderBlock, 0).listeners.click[0]({});
  await settle();
  page.acceptView(view({ orders: ['Second'], orderRevision: 8 }));
  expect(page.app.querySelector('.conflict')).not.toBeNull();
  expect(carryButtons(page).length).toBe(typed ? 1 : 0);
  page.setDiscard(false);
  page.selectTab('timeline');
  expect(page.ui.tab).toBe(typed ? 'settings' : 'timeline');
});

// starter#211: a refused save is recorded by the shared draft rules, and a newer list reaches the page through the normal render.
const conflictBox = (page: { app: FakeNode }, one = 'order') => page.app.querySelector('.conflict[data-focus="' + one + '-conflict"]');
const focusIsDrawn = (page: { app: FakeNode; document: { activeElement: FakeNode | null } }) => nodes(page.app).includes(page.document.activeElement!);
const carryTo = (page: { app: FakeNode }, row: number) => carryButtons(page).find((node) => node.getAttribute('aria-label') === 'Use my edit on order ' + row)!;

it("with the stream up, a refused save offers no carry until a newer list arrives, then carries onto the new row", async () => {
  const answers = [() => conflictReply('orders changed; refresh'), () => new Response(null, { status: 204 })];
  const { page, calls, view, orderBlock, pencil, type, submit } = bothLists(['Old', 'Other'], [], () => answers.shift()!());
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  await settle();
  expect(page.app.querySelector('.conflict')!.textContent).toContain('refreshing');
  expect(carryButtons(page)).toEqual([]);
  page.acceptView(view({ orders: ['Fresh', 'Other', 'New'], orderRevision: 8 }));
  expect(page.app.querySelector('.conflict')!.textContent).not.toContain('refreshing');
  expect(carryButtons(page).length).toBe(3);
  carryTo(page, 3).listeners.click[0]({});
  submit('#order-edit');
  await settle();
  expect(calls.at(-1)).toEqual(['PUT', '/api/agents/shop/orders/2', { expect: 'New', text: 'Mine', revision: 8 }]);
});

it("offers carry at once when the shown list is already newer than the refused request", async () => {
  const { page, view, orderBlock, pencil, type, submit } = bothLists(['A', 'B'], [], () => conflictReply('orders changed; refresh'));
  pencil(orderBlock, 0).listeners.click[0]({});
  page.acceptView(view({ orders: ['A', 'B'], orderRevision: 8 }));
  type('#order-edit', 'Mine');
  submit('#order-edit');
  await settle();
  expect(page.app.querySelector('.conflict')!.textContent).not.toContain('refreshing');
  expect(carryButtons(page).length).toBe(2);
});

it("a second live list keeps a row-gone edit in the conflict box instead of showing it on another order", async () => {
  const { page, calls, view, orderBlock, pencil, type, submit } = bothLists(['A', 'B'], [], () => new Response(null, { status: 204 }));
  pencil(orderBlock, 1).listeners.click[0]({});
  type('#order-edit', 'B2');
  page.document.activeElement = null;
  page.acceptView(view({ orders: ['A'], orderRevision: 8 }));
  page.document.activeElement = null;
  page.acceptView(view({ orders: ['A', 'C'], orderRevision: 9 }));
  expect(page.app.querySelector('#order-edit')).toBeNull();
  expect(page.app.querySelector('.conflict')!.textContent).toContain('B2');
  expect(carryButtons(page).length).toBe(2);
  expect(calls).toEqual([]);
  carryTo(page, 2).listeners.click[0]({});
  submit('#order-edit');
  await settle();
  expect(calls).toEqual([['PUT', '/api/agents/shop/orders/1', { expect: 'C', text: 'B2', revision: 9 }]]);
});

it("Enter in an editor that a live list left conflicted sends nothing and moves focus to the conflict box", async () => {
  const { page, calls, view, orderBlock, pencil, type, submit } = bothLists(['A', 'B'], [], () => new Response(null, { status: 204 }));
  pencil(orderBlock, 1).listeners.click[0]({});
  type('#order-edit', 'B2');
  page.acceptView(view({ orders: ['A'], orderRevision: 8 }));
  page.acceptView(view({ orders: ['A', 'C'], orderRevision: 9 }));
  submit('#order-edit');
  await settle();
  expect(calls.filter(([method]) => method === 'PUT')).toEqual([]);
  expect(page.app.querySelector('.conflict')!.textContent).toContain('B2');
  expect(page.document.activeElement).toBe(conflictBox(page));
  expect(focusIsDrawn(page)).toBe(true);
});

it.each([['order', 'orders', 'orders changed; refresh'], ['note', 'notes', 'notes changed; refresh']])("focus after a refused %s edit goes to the conflict box, not to a row control", async (one, _list, error) => {
  const { page, noteBlock, orderBlock, pencil, type, submit } = bothLists(['O1', 'O2'], ['N1', 'N2'], () => conflictReply(error));
  pencil(one === 'order' ? orderBlock : noteBlock, 0).listeners.click[0]({});
  type('#' + one + '-edit', 'Mine');
  submit('#' + one + '-edit');
  await settle();
  expect(page.document.activeElement).toBe(conflictBox(page, one));
  expect(focusIsDrawn(page)).toBe(true);
});

it("a Use my edit button drawn for [A, B] is not focused after a live list [B, C], and its stale click writes nothing", async () => {
  const { page, calls, view, orderBlock, pencil, type, submit, notice } = bothLists(['A', 'B'], [], () => conflictReply('orders changed; refresh'));
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  await settle();
  page.acceptView(view({ orders: ['A', 'B'], orderRevision: 8 }));
  const old = carryTo(page, 2);
  old.focus();
  page.acceptView(view({ orders: ['B', 'C'], orderRevision: 9 }));
  expect(focusIsDrawn(page)).toBe(false);
  old.listeners.click[0]({});
  await settle();
  expect(calls.filter(([method]) => method === 'PUT')).toHaveLength(1);
  expect(notice().textContent).toBe('The list changed. Pick the row again.');
});

it("a live view redraws the header, notes and conflict box under a focused Resume button", async () => {
  const { page, view, orderBlock, noteBlock, pencil, type, submit } = bothLists(['A', 'B'], ['Old note'], () => conflictReply('orders changed; refresh'));
  pencil(orderBlock, 1).listeners.click[0]({});
  type('#order-edit', 'B2');
  submit('#order-edit');
  await settle();
  nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === 'Resume')!.focus();
  const next = view({ orders: ['A'], orderRevision: 9, notes: ['New note'] });
  next.operator.paused = false;
  page.acceptView(next);
  expect(nodes(page.app).some((node) => node.tagName === 'BUTTON' && node.textContent === 'Pause')).toBe(true);
  expect(nodes(page.app).some((node) => node.tagName === 'BUTTON' && node.textContent === 'Resume')).toBe(false);
  expect(noteBlock().textContent).toContain('New note');
  expect(page.app.querySelector('.conflict')!.textContent).toContain('B2');
});

it.each([['stream up', true], ['stream down', false]])("a newer order list keeps the Timeline composer element, text and selection (%s)", async (_name, up) => {
  const { page, view, orderBlock, remove } = bothLists(['A', 'B'], [], (method) => method === 'DELETE' ? conflictReply('orders changed; refresh') : method === 'GET' ? new Promise<Response>(() => {}) : new Response(null, { status: 204 }));
  page.streamUp(up);
  remove(orderBlock, 0).listeners.click[0]({});
  await settle();
  page.selectTab('timeline');
  const textarea = page.app.querySelector('form.composer textarea')!;
  page.document.activeElement = textarea;
  textarea.value = page.ui.draft = 'Typing a message';
  textarea.selectionStart = 2; textarea.selectionEnd = 6;
  page.acceptView(view({ orders: ['B'], orderRevision: 8 }));
  expect(page.app.querySelector('form.composer textarea')).toBe(textarea);
  expect([textarea.value, textarea.selectionStart, textarea.selectionEnd]).toEqual(['Typing a message', 2, 6]);
});

// starter#211 round 2.
it.each([
  ['a server error', () => new Response(JSON.stringify({ error: 'boom' }), { status: 500 })],
  ['a network error', () => Promise.reject(new TypeError('network down'))],
])("a failed save (%s) after a live update removed its row shows the draft in the conflict box", async (_name, fail) => {
  let release: (r: Promise<Response> | Response) => void = () => {};
  const { page, view, orderBlock, pencil, type, submit } = bothLists(['A', 'B'], [], (method) => method === 'PUT' ? new Promise<Response>((resolve) => { release = resolve; }) : new Response(null, { status: 204 }));
  pencil(orderBlock, 1).listeners.click[0]({});
  type('#order-edit', 'B mine');
  submit('#order-edit');
  page.acceptView(view({ orders: ['A'], orderRevision: 8 }));
  release(fail());
  await settle();
  expect(conflictBox(page)!.textContent).toContain('B mine');
});

it("a second refusal at an older revision keeps the higher refused revision, so no carry until a newer list", async () => {
  const polls: ((response: Response) => void)[] = [];
  const { page, calls, view, orderBlock, pencil, remove, type, submit } = bothLists(['A', 'B', 'C'], [], (method) => method === 'GET' ? new Promise<Response>((resolve) => { polls.push(resolve); }) : conflictReply('orders changed; refresh'));
  page.streamUp(false);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  page.acceptView(view({ orders: ['A', 'B', 'C'], orderRevision: 8 }));
  page.document.activeElement = null;
  page.render();
  remove(orderBlock, 2).listeners.click[0]({});
  await settle();
  submit('#order-edit');
  await settle();
  expect(carryButtons(page)).toEqual([]);
  page.acceptView(view({ orders: ['A', 'B', 'C'], orderRevision: 8 }));
  expect(carryButtons(page)).toEqual([]);
  page.acceptView(view({ orders: ['A', 'B', 'C'], orderRevision: 9 }));
  expect(carryButtons(page).length).toBe(3);
});

// starter#211 round 3
it("an Add that succeeds locally is not a newer list: no Use my edit until the host sends one", async () => {
  const { page, view, orderBlock, pencil, type, submit } = bothLists(['Old', 'Other'], [], (method) => method === 'PUT' ? conflictReply('orders changed; refresh') : method === 'POST' ? new Response(null, { status: 204 }) : new Promise<Response>(() => {}));
  page.streamUp(false);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  await settle();
  expect(carryButtons(page)).toEqual([]);
  type('#order-input', 'New job');
  submit('#order-input');
  await settle();
  expect(carryButtons(page)).toEqual([]);
  expect(conflictBox(page)!.textContent).toContain('refreshing');
  page.document.activeElement = null;
  page.acceptView(view({ orders: ['Fresh', 'Other', 'New job'], orderRevision: 9 }));
  expect(carryButtons(page).length).toBe(3);
});

it("typing in Add order, a live update, then Tab and Enter on Add still sends the order", async () => {
  const { page, calls, view, orderBlock, pencil, type, submit } = bothLists(['Old', 'Other'], [], (method) => method === 'PUT' ? conflictReply('orders changed; refresh') : method === 'POST' ? new Response(null, { status: 204 }) : new Promise<Response>(() => {}));
  page.streamUp(false);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  await settle();
  const input = page.app.querySelector('#order-input')!;
  type('#order-input', 'Typing');
  input.focus();
  page.acceptView(view({ orders: ['Fresh', 'Other'], orderRevision: 8 }));
  const add = input.closest('form')!;
  page.document.activeElement = null;
  page.events.get('focusout')?.({});
  await settle();
  expect(page.app.querySelector('#order-input')).toBe(input);
  add.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(calls.filter(([method]) => method === 'POST').length).toBe(1);
});

// starter#219: a render skipped under a focused Settings input runs on the next poll tick once focus has left every control.
const refusedWithFocusedAdd = async () => {
  const set = bothLists(['Old', 'Other'], [], (method) => method === 'PUT' ? conflictReply('orders changed; refresh') : method === 'POST' ? new Response(null, { status: 204 }) : new Promise<Response>(() => {}));
  const { page, view, orderBlock, pencil, type, submit } = set;
  page.streamUp(false);
  pencil(orderBlock, 0).listeners.click[0]({});
  type('#order-edit', 'Mine');
  submit('#order-edit');
  await settle();
  const input = page.app.querySelector('#order-input')!;
  type('#order-input', 'Typing');
  input.focus();
  page.acceptView(view({ orders: ['Fresh', 'Other'], orderRevision: 8 }));
  return { ...set, input, add: input.closest('form')! };
};

it("shows Use my edit on the next poll tick after focus leaves Add order, with no second live update", async () => {
  const { page, input } = await refusedWithFocusedAdd();
  expect(carryButtons(page)).toEqual([]);
  expect(conflictBox(page)!.textContent).toContain('refreshing');
  page.tick();
  await settle();
  expect(page.app.querySelector('#order-input')).toBe(input);
  expect(carryButtons(page)).toEqual([]);
  page.document.activeElement = null;
  page.tick();
  await settle();
  expect(carryButtons(page).length).toBe(2);
  expect(conflictBox(page)!.textContent).not.toContain('refreshing');
});

it("a poll tick after Tab onto Add keeps that button, and Enter on it still sends the order", async () => {
  const { page, calls, input, add } = await refusedWithFocusedAdd();
  const button = add.querySelector('button')!;
  button.focus();
  page.tick();
  await settle();
  expect(page.app.querySelector('#order-input')).toBe(input);
  expect(add.querySelector('button')).toBe(button);
  expect(page.document.activeElement).toBe(button);
  add.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(calls.filter(([method]) => method === 'POST').length).toBe(1);
});

it("the poll tick render rebuilds the whole page, never only the list", async () => {
  const { page } = await refusedWithFocusedAdd();
  const header = page.app.querySelector('header');
  const orders = page.app.querySelectorAll('.reads-block')[2];
  page.tick();
  await settle();
  expect(page.app.querySelector('header')).toBe(header);
  page.document.activeElement = null;
  page.tick();
  await settle();
  expect(page.app.querySelector('header')).not.toBe(header);
  expect(page.app.querySelectorAll('.reads-block')[2]).not.toBe(orders);
});

// starter#223 R1: a poll tick never redraws under a pointer press in progress.
it("a poll tick between mousedown and mouseup on Add, with focus on no control, keeps Add and sends exactly one request", async () => {
  const { page, calls, add } = await refusedWithFocusedAdd();
  const button = add.querySelector('button')!;
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({});
  page.tick();
  await settle();
  expect(page.app.contains(button)).toBe(true);
  page.events.get('pointerup')?.({});
  add.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(calls.filter(([method]) => method === 'POST').length).toBe(1);
  page.tick();
  await settle();
  expect(carryButtons(page).length).toBeGreaterThan(0);
});

it("a poll tick during a press on the poll interval label keeps the field, which takes focus after release", async () => {
  const { page } = await refusedWithFocusedAdd();
  const label = page.app.querySelector('#poll-interval')!.parentElement!;
  const field = label.querySelector('#poll-interval')!;
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({});
  page.tick();
  await settle();
  expect(page.app.querySelector('#poll-interval')).toBe(field);
  page.events.get('pointerup')?.({});
  field.focus();
  expect(page.document.activeElement).toBe(field);
  page.tick();
  await settle();
  expect(page.app.querySelector('#poll-interval')).toBe(field);
});

it("a cancelled press releases the deferral, so the next tick draws Use my edit", async () => {
  const { page } = await refusedWithFocusedAdd();
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({});
  page.tick();
  await settle();
  expect(carryButtons(page)).toEqual([]);
  page.events.get('pointercancel')?.({});
  page.tick();
  await settle();
  expect(carryButtons(page).length).toBe(2);
});

// starter#223 R2: pressed pointers are tracked by id, and a text selection holds the redraw.
it("a second pointer's tap does not release a held press on the poll interval label", async () => {
  const { page } = await refusedWithFocusedAdd();
  const field = page.app.querySelector('#poll-interval')!;
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({ pointerId: 1 });
  page.events.get('pointerdown')?.({ pointerId: 2 });
  page.events.get('pointerup')?.({ pointerId: 2 });
  page.tick();
  await settle();
  expect(page.app.querySelector('#poll-interval')).toBe(field);
  page.events.get('pointerup')?.({ pointerId: 1 });
  field.focus();
  expect(page.document.activeElement).toBe(field);
  page.tick();
  await settle();
  expect(page.app.querySelector('#poll-interval')).toBe(field);
});

it("a text selection inside the page holds the deferred redraw until it clears", async () => {
  const { page, orderBlock } = await refusedWithFocusedAdd();
  const row = orderBlock().querySelectorAll('li')[0];
  page.document.activeElement = null;
  page.document.selected = row;
  page.tick();
  await settle();
  expect(carryButtons(page)).toEqual([]);
  expect(page.app.contains(row)).toBe(true);
  page.document.selected = null;
  page.tick();
  await settle();
  expect(carryButtons(page).length).toBe(2);
});

// starter#223 R3: a release the page never saw is cleared by the next pointermove with no buttons down.
it("a press whose release was missed stops holding the redraw once a pointermove reports no buttons", async () => {
  const { page } = await refusedWithFocusedAdd();
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({ pointerId: 1 });
  page.tick();
  await settle();
  expect(carryButtons(page)).toEqual([]);
  page.events.get('pointermove')?.({ pointerId: 1, buttons: 1 });
  page.tick();
  await settle();
  expect(carryButtons(page)).toEqual([]);
  page.events.get('pointermove')?.({ pointerId: 1, buttons: 0 });
  page.tick();
  await settle();
  expect(carryButtons(page).length).toBe(2);
});

// starter#223 R4: a touch release holds the redraw until its click arrives, or 500 ms pass.
it("a poll tick between a touch release and its click on Add keeps Add and sends exactly one request", async () => {
  const { page, calls, add } = await refusedWithFocusedAdd();
  const button = add.querySelector('button')!;
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({ pointerId: 1, pointerType: 'touch', target: button });
  page.events.get('pointerup')?.({ pointerId: 1, pointerType: 'touch', target: button });
  page.tick();
  await settle();
  expect(page.app.contains(button)).toBe(true);
  page.events.get('click')?.({ target: button });
  add.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(calls.filter(([method]) => method === 'POST').length).toBe(1);
  page.tick();
  await settle();
  expect(carryButtons(page).length).toBeGreaterThan(0);
});

// starter#224: only the tap's own click releases the hold; an unrelated click must not.
it("a click elsewhere between a touch release on Add and its delayed click keeps Add, and exactly one request is sent", async () => {
  const { page, calls, add } = await refusedWithFocusedAdd();
  const button = add.querySelector('button')!;
  const elsewhere = page.app.querySelector('header')!;
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({ pointerId: 1, pointerType: 'touch', target: button });
  page.events.get('pointerup')?.({ pointerId: 1, pointerType: 'touch', target: button });
  page.events.get('click')?.({ target: elsewhere });
  page.tick();
  await settle();
  expect(page.app.contains(button)).toBe(true);
  page.events.get('click')?.({ target: button });
  add.listeners.submit[0]({ preventDefault() {} });
  await settle();
  expect(calls.filter(([method]) => method === 'POST').length).toBe(1);
});

it("a mouse click on the padding of the form around Add does not release the touch hold", async () => {
  const { page, calls, add } = await refusedWithFocusedAdd();
  const button = add.querySelector('button')!;
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({ pointerId: 1, pointerType: 'touch', target: button });
  page.events.get('pointerup')?.({ pointerId: 1, pointerType: 'touch', target: button });
  page.events.get('click')?.({ target: add, pointerId: 9, pointerType: 'mouse' });
  page.events.get('click')?.({ target: add });
  page.tick();
  await settle();
  expect(page.app.contains(button)).toBe(true);
  page.events.get('click')?.({ target: button, pointerId: 1, pointerType: 'touch' });
  page.tick();
  await settle();
  expect(page.app.contains(button)).toBe(false);
  expect(calls.filter(([method]) => method === 'POST').length).toBe(0);
});

it("a touch release with no click stops holding the redraw after the timeout", async () => {
  const { page } = await refusedWithFocusedAdd();
  const now = vi.spyOn(Date, 'now');
  const start = Date.now();
  now.mockReturnValue(start);
  page.document.activeElement = null;
  page.events.get('pointerdown')?.({ pointerId: 1, pointerType: 'touch', target: page.app });
  page.events.get('pointerup')?.({ pointerId: 1, pointerType: 'touch', target: page.app });
  now.mockReturnValue(start + 499);
  page.tick();
  await settle();
  expect(carryButtons(page)).toEqual([]);
  now.mockReturnValue(start + 600);
  page.tick();
  await settle();
  expect(carryButtons(page).length).toBe(2);
  now.mockRestore();
});

// Slice 7: the list of conversations, the selected one and `c` in the address. Each fake answers only the requests
// the rule allows and records any other, and each test asserts that record is empty.
describe("console page with many conversations", () => {
  const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  type Row = { id: number; kind: string; title: string; state: string; createdAt: string; activityAt: string; taskId?: string; side?: string; jobState?: string; jobStateAt?: string; needs?: { kind: string; text: string; options?: string[]; at: string }; place?: number; done?: { at: string; reason?: string }; archivable?: boolean };
  const row = (id: number, over: Partial<Row> = {}): Row => ({ id, kind: "job", title: "Job " + id, state: "idle", createdAt: at(600), activityAt: at(id), taskId: "3a7f9c02-0000-4000-8000-00000000000" + (id % 10), side: "work", jobState: "assigned", jobStateAt: at(12), ...over });
  const asked = row(7, { title: "Translate restaurant menu EN to ES", state: "needs-you", needs: { kind: "question", text: "Translate the names only, or ask the poster?", options: ["Names only", "Ask the poster"], at: at(4) } });
  const stopped = row(8, { title: "Fact-check newsletter issue 48", state: "needs-you", needs: { kind: "refused", text: "Escrow refused: $12.00 more would pass your $50.00 daily limit.", at: at(11) } });
  const uncertain = row(9, { title: "Convert PDF price list to CSV", state: "needs-you", needs: { kind: "uncertain", text: "submit: the command may have reached the server.", at: at(38) } });
  const chat = row(20, { kind: "operator", title: "Why so many bids on copyediting today?", state: "running", archivable: true, taskId: undefined, side: undefined, jobState: undefined, jobStateAt: undefined });
  const crm = row(21, { title: "Clean 2,000-row CRM export", state: "running" });
  const grant = row(22, { title: "Proofread 40-page grant report", state: "running", jobState: "in review" });
  const transcribe = row(23, { title: "Transcribe 22-minute interview", state: "waiting", place: 1, jobState: "bid placed" });
  const overview = (over: Record<string, unknown> = {}) => ({
    revision: 12, default: 7,
    counts: { needs: 3, active: 243, doneToday: 58, running: 3, waiting: 1 },
    // Scrambled on purpose: the server counts states in the order it meets them.
    byState: { chats: 4, posted: 9, "in review": 14, delivered: 0, settling: 6, "bid placed": 168, disputed: 1, assigned: 21 },
    needs: [asked, stopped, uncertain], slots: { limit: 3, running: [chat, grant, crm] }, line: { total: 1, rows: [transcribe] }, ...over,
  });
  const listView = (selected: Row = crm, over: Record<string, unknown> = {}) => ({ ...demoView(), operator: { ...demoView().operator, paused: false, orderRevision: 0 }, notesRevision: 0, id: "shop", selected, conversations: overview(), ...over });
  type Req = { method: string; path: string; body?: Record<string, unknown> };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const page50 = { rows: [chat, grant, crm, transcribe], counts: { needs: 3, active: 243, doneToday: 58, doneEarlier: 2914 }, byState: {} };
  // A host for agent "shop": the roster, the view by `c`, and whatever `answer` handles. The stream is down, so the page polls.
  // The root, the conversation a view without c shows.
  const root = row(1, { kind: "operator", title: "Earlier conversation", taskId: undefined, side: undefined, jobState: undefined, jobStateAt: undefined, activityAt: at(900) });
  function host(answer: (req: Req) => Response | Promise<Response> | undefined, views: Record<string, unknown> = { "": listView(root), "?c=7": listView(asked) }) {
    const requests: Req[] = [], unexpected: Req[] = [];
    const fetch = async (path: unknown, options?: unknown) => {
      const init = options as { method?: string; body?: string } | undefined;
      const req: Req = { method: init?.method ?? "GET", path: String(path), ...(init?.body ? { body: JSON.parse(init.body) } : {}) };
      requests.push(req);
      if (req.method === "GET" && req.path === "/api/agents") return json({ env: "local", agents: [{ id: "shop", role: "worker", state: "ready", generation: 0 }] });
      if (req.method === "GET" && /^\/api\/agents\/shop\/stream(\?c=\d+)?$/.test(req.path)) return new Response(null, { status: 503 });
      const view = req.method === "GET" ? /^\/api\/agents\/shop(\?c=\d+)?$/.exec(req.path) : null;
      if (view) return (view[1] ?? "") in views ? json(views[view[1] ?? ""]) : json({ error: "no conversation " + view[1]?.slice(3) }, 404);
      const handled = await answer(req);
      if (handled) return handled;
      unexpected.push(req);
      return json({ error: "unexpected request" }, 500);
    };
    return { fetch, requests, unexpected, writes: () => requests.filter((req) => req.method !== "GET") };
  }
  const activePage = (req: Req) => req.method === "GET" && req.path.startsWith("/api/agents/shop/conversations?") ? json(page50) : undefined;
  const boot = (fake: ReturnType<typeof host>, url = "/agents/shop") => bootPage(fake.fetch, url, { token: "a".repeat(64) });
  const text = (node: FakeNode) => node.textContent;
  // The fake DOM's selectors read no digits in tag names, so find the heading by walking.
  const heading = (root: FakeNode) => nodes(root).find((node) => node.tagName === "H1")?.textContent;
  const buttonNamed = (root: FakeNode, name: string) => nodes(root).find((node) => node.tagName === "BUTTON" && node.textContent === name);

  it("AGENTS.md console links: a link without c opens the default conversation (newest Needs you) and sends no write", async () => {
    const fake = host(activePage);
    const page = boot(fake);
    await settle(); await settle();
    expect(page.location.search).toBe("?c=7");
    expect(page.history.length).toBe(1);
    expect(fake.requests.filter((req) => /^\/api\/agents\/shop(\?|$)/.test(req.path)).map((req) => req.path)).toEqual(["/api/agents/shop", "/api/agents/shop?c=7"]);
    expect(heading(page.app)).toBe("Translate restaurant menu EN to ES");
    expect(fake.writes()).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });

  it("AGENTS.md console links: a link without c keeps its address when the view without c already shows the default", async () => {
    const fake = host(activePage, { "": listView(root, { conversations: overview({ default: 1 }) }) });
    const page = boot(fake);
    await settle(); await settle();
    expect(page.location.search).toBe("");
    expect(heading(page.app)).toBe("Earlier conversation");
    expect(fake.requests.filter((req) => /^\/api\/agents\/shop(\?|$)/.test(req.path)).map((req) => req.path)).toEqual(["/api/agents/shop"]);
    expect(fake.writes()).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });

  it("AGENTS.md console links: a later view with a new default leaves the address and the selection alone", async () => {
    const fake = host(activePage, { "": listView(root, { conversations: overview({ default: 1 }) }) });
    const page = boot(fake);
    await settle(); await settle();
    page.acceptView(listView(root, { conversations: overview({ default: 7, revision: 13 }) }));
    await settle();
    expect(page.location.search).toBe("");
    expect(heading(page.app)).toBe("Earlier conversation");
    expect(fake.requests.some((req) => req.path === "/api/agents/shop?c=7")).toBe(false);
    expect(fake.unexpected).toEqual([]);
  });

  it("AGENTS.md console links: selecting a row pushes c, keeps the list while the conversation opens, and keeps focus on the row", async () => {
    let release = (_: Response) => {};
    const fake = host(activePage, { "?c=21": listView(crm) });
    const inner = fake.fetch;
    fake.fetch = async (path, init) => String(path) === "/api/agents/shop?c=20" ? (fake.requests.push({ method: "GET", path: String(path) }), new Promise<Response>((resolve) => { release = resolve; })) : inner(path, init);
    const page = bootPage(fake.fetch, "/agents/shop?c=21", { token: "a".repeat(64) });
    await settle(); await settle();
    const link = page.app.querySelector('.row[data-focus="conv:active:20"]')!;
    link.focus();
    link.listeners.click[0]({ preventDefault() {} });
    await settle();
    expect(page.location.search).toBe("?c=20");
    expect(page.history.length).toBe(2);
    expect(page.app.querySelector("section.convs")).not.toBeNull();
    expect(page.app.textContent).toContain("Opening the conversation…");
    expect(page.app.querySelector("form.composer")).toBeNull();
    expect(page.document.activeElement?.getAttribute("data-focus")).toBe("conv:active:20");
    release(json(listView(chat)));
    await settle();
    expect(heading(page.app)).toBe(chat.title);
    expect(fake.writes()).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });

  it("AGENTS.md console links: a link with c opens that conversation, not the default", async () => {
    const fake = host(activePage, { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    expect(page.location.search).toBe("?c=21");
    expect(fake.requests.some((req) => req.path === "/api/agents/shop" || req.path === "/api/agents/shop?c=7")).toBe(false);
    expect(heading(page.app)).toBe("Clean 2,000-row CRM export");
    expect(page.app.querySelector('.convs .row[aria-current="true"]')?.getAttribute("href")).toBe("/agents/shop?c=21");
    expect(fake.writes()).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });

  it("AGENTS.md console links: a conversation the agent's list does not name (404) shows a notice and a link to the default, never another conversation", async () => {
    const fake = host(activePage, { "": listView(root), "?c=7": listView(asked) });
    const page = boot(fake, "/agents/shop?c=99");
    await settle(); await settle();
    expect(page.app.textContent).toContain("This conversation is not in this agent's list");
    const link = page.app.querySelector("a.default-conversation")!;
    expect(link.getAttribute("href")).toBe("/agents/shop");
    expect(page.app.querySelector(".convhead")).toBeNull();
    expect(fake.requests.filter((req) => /^\/api\/agents\/shop(\?|$)/.test(req.path)).map((req) => req.path)).toEqual(["/api/agents/shop?c=99"]);
    // The notice stops asking: the poll does not fetch the missing conversation again.
    page.tick(); await settle();
    expect(fake.requests.filter((req) => req.path === "/api/agents/shop?c=99")).toHaveLength(1);
    link.listeners.click[0]({ preventDefault() {} });
    await settle(); await settle();
    expect(page.location.search).toBe("?c=7");
    expect(heading(page.app)).toBe("Translate restaurant menu EN to ES");
    expect(fake.writes()).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });

  const shownRows = (page: ReturnType<typeof boot>, band: string) => page.app.querySelectorAll(".convs .row").map((node) => node.getAttribute("data-focus")!).filter((key) => key.startsWith("conv:" + band + ":")).map((key) => Number(key.split(":")[2]));
  const press = (page: ReturnType<typeof boot>, key: string) => page.app.querySelector('[data-focus="' + key + '"]')!.listeners.click[0]({});

  it("gh#362: Show 50 more pressed while a newer list loads does not hide the newer rows", async () => {
    const A = "/api/agents/shop/conversations?section=active", held: ((response: Response) => void)[] = [];
    let firsts = 0;
    const fake = host((req) => req.method !== "GET" ? undefined
      : req.path === A ? (++firsts === 1 ? json({ ...page50, rows: [crm], next: "n1" }) : new Promise<Response>((resolve) => held.push(resolve)))
      : req.path === A + "&cursor=n1" ? json({ ...page50, rows: [transcribe] }) : undefined, { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    expect(shownRows(page, "active")).toEqual([21]);
    page.acceptView(listView(crm, { conversations: overview({ revision: 13 }) }));
    press(page, "more:active");
    await settle();
    held[0](json({ ...page50, rows: [grant, crm], next: "n2" }));
    await settle();
    expect(shownRows(page, "active")).toEqual([22, 21]);
    expect(fake.unexpected).toEqual([]);
  });

  it("gh#362: Done today closed and opened again after the list changed shows the job that finished meanwhile", async () => {
    const DONE = "/api/agents/shop/conversations?section=done";
    const paid = row(40, { state: "done", done: { at: at(60), reason: "paid" } }), newer = row(41, { state: "done", done: { at: at(1), reason: "paid" } });
    let done = [paid];
    const fake = host((req) => req.method === "GET" && req.path === DONE ? json({ ...page50, rows: done }) : activePage(req), { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    const toggle = async (open: boolean) => { page.app.querySelectorAll("details.fold")[0].listeners.toggle[0]({ target: { open } }); await settle(); };
    await toggle(true);
    expect(shownRows(page, "done-today")).toEqual([40]);
    await toggle(false);
    done = [newer, paid];
    page.acceptView(listView(crm, { conversations: overview({ revision: 13 }) }));
    await settle();
    await toggle(true);
    expect(shownRows(page, "done-today")).toEqual([41, 40]);
    expect(fake.unexpected).toEqual([]);
  });

  // Two agents, each with its own view and list. Generations can move.
  function twoAgents() {
    const generations = { shop: 1, other: 1 }, lists: string[] = [], unexpected: string[] = [], token = { refused: false };
    // The roster's row for shop, and the list replies the test holds back.
    const target = { state: "ready" as "ready" | "stopped" | "missing" }, hold = { on: false, replies: [] as ((response: Response) => void)[] };
    const fetch = async (path: unknown, options?: unknown) => {
      const url = String(path), method = (options as { method?: string } | undefined)?.method ?? "GET", agent = /^\/api\/agents\/(shop|other)(\?c=21|\/stream(\?c=21)?|\/conversations\?.*)?$/.exec(url);
      if (method === "GET" && url === "/api/agents") return json({ env: "local", agents: Object.entries(generations).filter(([id]) => id !== "shop" || target.state !== "missing").map(([id, generation]) => ({ id, role: "worker", generation, ...(id === "shop" && target.state === "stopped" ? { state: "stopped", reason: "down" } : { state: "ready" }) })) });
      if (method === "GET" && agent?.[2]?.startsWith("/stream")) return new Response(null, { status: 503 });
      if (method === "GET" && agent?.[2]?.startsWith("/conversations?")) { lists.push(url.replace("/api/agents/", "")); if (hold.on) return new Promise<Response>((resolve) => hold.replies.push(resolve)); return token.refused ? json({ error: "unauthorized" }, 401) : json(page50); }
      if (method === "GET" && agent) return json({ ...listView(crm, { conversations: overview({ default: 21 }) }), id: agent[1] });
      unexpected.push(method + " " + url);
      return json({ error: "unexpected request" }, 500);
    };
    return { page: bootPage(fetch, "/agents/shop?c=21", { token: "a".repeat(64) }), generations, lists, unexpected, token, target, hold };
  }
  // The search delay and every other timeout run only when the test says. A tick of 0 lets the replies land.
  const onFakeTimers = async (steps: (tick: (ms?: number) => Promise<unknown>) => Promise<void>) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try { await steps((ms = 0) => vi.advanceTimersByTimeAsync(ms)); } finally { vi.useRealTimers(); }
  };
  const type = (page: ReturnType<typeof boot>, value: string) => page.app.querySelector('input[type="search"]')!.listeners.input[0]({ target: { value } });
  const box = (page: ReturnType<typeof boot>) => page.app.querySelector('input[type="search"]')!.getAttribute("value");
  const SHOP_ACTIVE = "shop/conversations?section=active", OTHER_ACTIVE = "other/conversations?section=active";
  const SHOP_CRM = ["shop/conversations?section=needs&q=crm", "shop/conversations?section=active&q=crm"];

  it("gh#362: a search typed just before an agent switch does not filter the next agent's list", async () => {
    const { page, lists, unexpected } = twoAgents();
    await settle(); await settle();
    await onFakeTimers(async (tick) => {
      type(page, "crm");
      await tick(249);
      expect(lists).toEqual([SHOP_ACTIVE]);
      page.selectAgent("other");
      await tick();
      expect(box(page)).toBe("");
      expect(lists).toEqual([SHOP_ACTIVE, OTHER_ACTIVE]);
      await tick(1);
      expect(lists).toEqual([SHOP_ACTIVE, OTHER_ACTIVE]);
      await tick(1000);
      expect(lists).toEqual([SHOP_ACTIVE, OTHER_ACTIVE]);
    });
    expect(unexpected).toEqual([]);
  });

  it("gh#362: a search stays in its box and on its list when the agent opens again", async () => {
    const { page, generations, lists, unexpected } = twoAgents();
    await settle(); await settle();
    await onFakeTimers(async (tick) => {
      type(page, "crm");
      await tick(249);
      expect(lists).toEqual([SHOP_ACTIVE]);
      await tick(1);
      expect(lists).toEqual([SHOP_ACTIVE, ...SHOP_CRM]);
      lists.length = 0;
      generations.shop = 2;
      await page.refresh(); await tick();
      expect(box(page)).toBe("crm");
      expect(lists).toEqual(SHOP_CRM);
    });
    expect(unexpected).toEqual([]);
  });

  it.each(["stopped", "missing"] as const)("gh#362: a search typed just before the roster row is %s is not sent, and is read once when the agent is ready again", async (gone) => {
    const { page, lists, unexpected, target } = twoAgents();
    await settle(); await settle();
    lists.length = 0;
    await onFakeTimers(async (tick) => {
      type(page, "crm");
      await tick(249);
      target.state = gone;
      await page.refresh(); await tick();
      await tick(1);
      expect(lists).toEqual([]);
      await tick(1000);
      expect(lists).toEqual([]);
      target.state = "ready";
      await page.refresh(); await tick();
      expect(box(page)).toBe("crm");
      expect(lists).toEqual(SHOP_CRM);
      await page.refresh(); await tick(1000);
      expect(lists).toEqual(SHOP_CRM);
    });
    expect(unexpected).toEqual([]);
  });

  it.each([["stopped", "reply"], ["stopped", "error"], ["missing", "reply"], ["missing", "error"]] as const)("gh#362: a list reply or error held across an unready agent changes nothing (%s row, late %s)", async (gone, late) => {
    const { page, lists, unexpected, target, hold } = twoAgents();
    await settle(); await settle();
    lists.length = 0;
    await onFakeTimers(async (tick) => {
      hold.on = true;
      type(page, "crm");
      await tick(250);
      expect(lists).toEqual(SHOP_CRM);
      const old = hold.replies.splice(0);
      target.state = gone;
      await page.refresh(); await tick();
      for (const reply of old) reply(late === "reply" ? json({ ...page50, rows: [row(99, { title: "STALE ROW" })] }) : json({ error: "boom" }, 500));
      await tick();
      // The fresh reads stay held, so whatever the old ones changed is still on screen.
      target.state = "ready";
      await page.refresh(); await tick();
      expect(page.app.textContent).not.toContain("STALE ROW");
      expect(page.app.textContent).not.toContain("Could not load the list.");
      expect(lists).toEqual([...SHOP_CRM, ...SHOP_CRM]);
      for (const reply of hold.replies.splice(0)) reply(json({ ...page50, rows: [crm] }));
      await tick();
      expect(page.app.querySelectorAll(".convs .row").length).toBeGreaterThan(0);
    });
    expect(unexpected).toEqual([]);
  });

  it("gh#362: a token pasted after the host refused a list read asks for the list again", async () => {
    const { page, lists, unexpected, token } = twoAgents();
    await settle(); await settle();
    lists.length = 0;
    token.refused = true;
    page.app.querySelectorAll("details.fold")[0].listeners.toggle[0]({ target: { open: true } });
    await settle();
    token.refused = false;
    page.app.querySelector('input[type="password"]')!.listeners.input[0]({ target: { value: "b".repeat(64) } });
    page.app.querySelector("form")!.listeners.submit[0]({ preventDefault() {} });
    await settle(); await settle();
    expect(lists).toEqual(["shop/conversations?section=done", "shop/conversations?section=active"]);
    expect(page.app.textContent).not.toContain("Could not load the list.");
    expect(unexpected).toEqual([]);
  });

  // A page that follows conversation 21 of shop, whose next view reads and streams the test holds. The stream is down at first.
  async function followed(steps: (at: { page: ReturnType<typeof boot>; generations: Record<string, number>; row: { state: string }; refused: { list: boolean }; streams: (() => Response)[]; land: () => Promise<void>; holdRead: () => Promise<(reply: Response) => void>; tick: (ms: number) => Promise<unknown>; reads: string[] }) => Promise<void>, orderRevision = 0) {
    const generations = { shop: 1, other: 1 }, row = { state: "ready" }, refused = { list: false }, streams: (() => Response)[] = [], reads: string[] = [], unexpected: string[] = [];
    let holding = false;
    const held: ((reply: Response) => void)[] = [];
    const token = "a".repeat(64);
    // The whole request must match: GET, these paths and queries, the console token as its only header and no body.
    const views: Record<string, string> = { "/api/agents/shop?c=21": "FIRST CHAT", "/api/agents/shop?c=22": "SECOND CHAT", "/api/agents/other": "OTHER AGENT" };
    const streamPaths = ["/api/agents/shop/stream?c=21", "/api/agents/shop/stream?c=22", "/api/agents/other/stream"];
    const listPaths = ["/api/agents/shop/conversations?section=active", "/api/agents/shop/conversations?section=done", "/api/agents/other/conversations?section=active"];
    const fetch = async (path: unknown, options?: unknown) => {
      const url = String(path), init = (options ?? {}) as { method?: string; headers?: Record<string, string>; body?: unknown };
      const whole = (init.method ?? "GET") === "GET" && init.body === undefined && JSON.stringify(init.headers) === JSON.stringify({ authorization: "Bearer " + token });
      if (whole && url === "/api/agents") return json({ env: "local", agents: Object.entries(generations).filter(([id]) => id !== "shop" || row.state !== "missing").map(([id, generation]) => ({ id, role: "worker", generation, ...(id === "shop" && row.state === "stopped" ? { state: "stopped", reason: "halted" } : { state: "ready" }) })) });
      if (whole && streamPaths.includes(url)) return streams.shift()?.() ?? new Response(null, { status: 503 });
      if (whole && listPaths.includes(url)) return refused.list ? json({ error: "unauthorized" }, 401) : json(page50);
      if (whole && Object.hasOwn(views, url)) {
        reads.push(url);
        if (holding) return new Promise<Response>((resolve) => held.push(resolve));
        return json({ ...titled(views[url], revised(orderRevision)), id: url.startsWith("/api/agents/other") ? "other" : "shop" });
      }
      unexpected.push(`${init.method ?? "GET"} ${url} ${JSON.stringify(init.headers)} ${String(init.body)}`);
      return json({ error: "unexpected request" }, 500);
    };
    // Every reply that can land has landed after a few turns of the event loop. No timer runs.
    const land = async () => { for (let n = 0; n < 20; n++) await new Promise((done) => setImmediate(done)); };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const page = bootPage(fetch, "/agents/shop?c=21", { token });
      await land();
      expect(heading(page.app)).toBe("FIRST CHAT");
      await steps({ page, generations, row, refused, streams, reads, land, tick: (ms) => vi.advanceTimersByTimeAsync(ms), holdRead: async () => { holding = true; await page.refresh(); await land(); holding = false; expect(held).toHaveLength(1); return held[0]; } });
    } finally { vi.useRealTimers(); }
    expect(unexpected).toEqual([]);
  }
  const revised = (orderRevision: number) => ({ operator: { ...demoView().operator, paused: false, orderRevision } });
  const titled = (title: string, over: Record<string, unknown> = {}) => listView({ ...crm, title }, { conversations: overview({ default: 21 }), ...over });
  const LATE = { view: () => json(titled("STALE CHAT")), error: () => json({ error: "late boom" }, 500), "no conversation": () => new Response(JSON.stringify({ error: "gone" }), { status: 404, headers: { "x-console-refusal": "no_conversation" } }) };
  const pushed = (title: string) => () => new Response(body(["event: view\ndata: " + JSON.stringify(titled(title)) + "\n\n"], true));

  const ENDS: Record<string, { then: string; act: (at: Parameters<Parameters<typeof followed>[0]>[0]) => unknown }> = {
    "another conversation": { then: "SECOND CHAT", act: ({ page }) => page.openConversation(22) },
    "another agent": { then: "OTHER AGENT", act: ({ page }) => page.selectAgent("other") },
    "a new generation": { then: "FIRST CHAT", act: ({ page, generations }) => { generations.shop = 2; return page.refresh(); } },
    "a stopped agent": { then: "Agent stopped", act: ({ page, row }) => { row.state = "stopped"; return page.refresh(); } },
    "a roster row that is gone": { then: "Agent unavailable", act: ({ page, row }) => { row.state = "missing"; return page.refresh(); } },
    "a refused token": { then: "Console token", act: ({ page, refused }) => { refused.list = true; page.app.querySelectorAll("details.fold")[0].listeners.toggle[0]({ target: { open: true } }); } },
  };
  it.each(Object.keys(ENDS).flatMap((end) => (Object.keys(LATE) as (keyof typeof LATE)[]).map((late) => [end, late] as const)))("gh#362: after %s, a late %s of the conversation left changes nothing", async (end, late) => {
    await followed(async (at) => {
      const reply = await at.holdRead();
      await ENDS[end].act(at); await at.land();
      expect(at.page.app.textContent).toContain(ENDS[end].then);
      reply(LATE[late]()); await at.land(); await at.page.tick(); await at.land();
      expect(at.page.app.textContent).toContain(ENDS[end].then);
      for (const wrong of ["STALE CHAT", "late boom", "not in this agent's list"]) expect(at.page.app.textContent).not.toContain(wrong);
    });
  });

  it.each(Object.keys(LATE) as (keyof typeof LATE)[])("gh#362: once the stream is back, a late %s of an earlier poll changes nothing", async (late) => {
    await followed(async (at) => {
      const reply = await at.holdRead();
      at.streams.push(pushed("LIVE CHAT"));
      await at.tick(5000); await at.land();
      expect(heading(at.page.app)).toBe("LIVE CHAT");
      reply(LATE[late]()); await at.land(); await at.page.tick(); await at.land();
      expect(heading(at.page.app)).toBe("LIVE CHAT");
      expect(at.page.app.textContent).not.toContain("late boom");
    });
  });

  it("gh#362: an older pushed view leaves the read that is on its way to bring the newer one", async () => {
    await followed(async (at) => {
      const reply = await at.holdRead();
      at.streams.push(() => new Response(body(["event: view\ndata: " + JSON.stringify(titled("OLD CHAT", revised(4))) + "\n\n"], true)));
      await at.tick(5000); await at.land();
      expect(at.streams).toHaveLength(0);
      expect(heading(at.page.app)).toBe("FIRST CHAT");
      reply(json(titled("NEW CHAT", revised(6)))); await at.land();
      expect(heading(at.page.app)).toBe("NEW CHAT");
    }, 5);
  });

  // A host that answers only the list URLs it is given, whole. Any other URL is recorded as unexpected.
  const LIST = "/api/agents/shop/conversations?section=";
  const sectioned = (pages: Record<string, Row[]>) => (req: Req) => req.method === "GET" && Object.hasOwn(pages, req.path) ? json({ ...page50, rows: pages[req.path] }) : undefined;
  // Types into the search box and runs its 250 ms debounce on a controlled timer.
  const search = async (page: ReturnType<typeof boot>, value: string) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      page.app.querySelector('input[type="search"]')!.listeners.input[0]({ target: { value } });
      await vi.advanceTimersByTimeAsync(250);
    } finally { vi.useRealTimers(); }
    await settle();
  };
  const openFolds = async (page: ReturnType<typeof boot>) => {
    for (const fold of page.app.querySelectorAll("details.fold")) fold.listeners.toggle[0]({ target: { open: true } });
    await settle(); await settle();
  };

  it("starter#356: a finished row shows its finish time, not its last activity", async () => {
    // Made up: today's host stores one time in both fields.
    const finished = row(40, { state: "done", activityAt: at(60), done: { at: at(180), reason: "paid" } });
    const fake = host(sectioned({ [LIST + "active"]: page50.rows, [LIST + "done"]: [finished] }), { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    await openFolds(page);
    const when = page.app.querySelector('.row[data-focus="conv:done-today:40"] .when')!;
    expect(when.textContent).toBe("3h");
    expect(when.getAttribute("title")).toBe(new Date(finished.done!.at).toLocaleString());
    expect(fake.unexpected).toEqual([]);
  });

  it("starter#356: the page and the terminal UI list the same rows in the same order", async () => {
    const paid = row(40, { state: "done", activityAt: at(60), done: { at: at(60), reason: "paid" } });
    const old = row(41, { state: "done", activityAt: at(3000), done: { at: at(3000), reason: "paid" } });
    const view = listView(crm, { conversations: overview({ line: { total: 3, rows: [transcribe] } }) });
    const filteredPages = { needs: [stopped], active: [crm, transcribe], done: [old] };
    const fake = host(sectioned({
      [LIST + "active"]: page50.rows, [LIST + "done"]: [paid, old],
      [LIST + "needs&q=crm"]: filteredPages.needs, [LIST + "active&q=crm"]: filteredPages.active, [LIST + "done&q=crm"]: filteredPages.done,
    }), { "?c=21": view });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    await openFolds(page);
    // Each row as section:id, with its running or waiting mark.
    const onPage = () => page.app.querySelectorAll(".convs .row").map((node) => {
      const wait = node.querySelector(".wait")?.textContent.replace("Waiting", "wait");
      return node.getAttribute("data-focus")!.replace("conv:", "") + (node.querySelector(".run") ? " run" : wait ? " " + wait : "");
    });
    const inTerminal = (q: string, loaded: Record<string, Row[]>) => listing(view as unknown as ConsoleView, {
      pages: Object.fromEntries(Object.entries(loaded).map(([name, rows]) => [name, { ...page50, rows }])) as Pages,
      q, state: "", folds: { today: true, earlier: true }, focused: false,
    }).flatMap((item) => item.kind !== "row" ? [] : [item.key + (item.right === "● run" ? " run" : item.right.startsWith("wait") ? " " + item.right : "")]);
    const open = ["needs:7", "needs:8", "needs:9", "slots:20 run", "slots:22 run", "slots:21 run", "line:23 wait #1",
      "active:20 run", "active:22 run", "active:21 run", "active:23 wait #1", "done-today:40", "done-earlier:41"];
    expect(onPage()).toEqual(open);
    expect(inTerminal("", { active: page50.rows, done: [paid, old] })).toEqual(open);
    // A search drops the slot and line bands and reads every section by page.
    await search(page, "crm");
    const found = ["needs:8", "active:21 run", "active:23 wait #1", "done-earlier:41"];
    expect(onPage()).toEqual(found);
    expect(inTerminal("crm", filteredPages)).toEqual(found);
    expect(fake.unexpected).toEqual([]);
  });

  // Finding 1 of review round 1: a Done earlier count for the old search must not show under no search.
  it.each(["needs", "done"])("starter#356: a late %s reply to a cleared search shows no Done earlier count", async (section) => {
    const release = new Map<string, (doneEarlier: number) => void>();
    const urls = [LIST + "active", LIST + "active&q=crm", LIST + "needs&q=crm", LIST + "done&q=crm"];
    const fake = host((req) => req.method === "GET" && urls.includes(req.path)
      ? new Promise<Response>((resolve) => release.set(req.path, (doneEarlier) => resolve(json({ ...page50, rows: [], counts: { ...page50.counts, doneEarlier } }))))
      : undefined, { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    const earlier = () => page.app.querySelectorAll("details.fold summary").map(text)[1];
    release.get(LIST + "active")!(2914);
    await settle();
    expect(earlier()).toBe("Done earliersearch to find" + (2914).toLocaleString());
    await search(page, "crm");
    // A closed fold is not reloaded, so a Done reply can outlive the search that asked for it.
    if (section === "done") for (const open of [true, false]) page.app.querySelector("details.fold")!.listeners.toggle[0]({ target: { open } });
    await settle();
    await search(page, "");
    release.get(LIST + section + "&q=crm")!(5);
    await settle();
    expect(earlier()).toBe("Done earliersearch to find");
    release.get(LIST + "active")!(2914);
    await settle();
    expect(earlier()).toBe("Done earliersearch to find" + (2914).toLocaleString());
    expect(fake.unexpected).toEqual([]);
  });

  // Review round 2: a switch to another agent and back clears the search, so what was asked before belongs to no list.
  it.each([["needs", "reply"], ["done", "reply"], ["needs", "failure"]])("starter#356: a filtered %s %s from before an agent switch does not reach the fresh list", async (section, outcome) => {
    const held = new Map<string, (response: Response) => void>();
    const counted = (doneEarlier: number) => json({ ...page50, rows: [], counts: { ...page50.counts, doneEarlier } });
    // Every request the case expects, by whole URL. Each is a GET with no body and only the console token; any other is recorded and fails the case.
    const routes: Record<string, () => Response | Promise<Response>> = {
      "/api/agents": () => json({ env: "local", agents: ["shop", "other"].map((id) => ({ id, role: "worker", state: "ready", generation: 0 })) }),
      "/api/agents/shop": () => json(listView(crm, { conversations: overview({ default: 21 }) })),
      "/api/agents/shop/stream": () => new Response(null, { status: 503 }),
      // The second agent's view never arrives.
      "/api/agents/other": () => new Promise<Response>(() => {}),
      "/api/agents/other/stream": () => new Response(null, { status: 503 }),
    };
    for (const url of [LIST + "active", LIST + "active&q=crm", LIST + "needs&q=crm", LIST + "done&q=crm"]) routes[url] = () => new Promise<Response>((resolve) => held.set(url, resolve));
    const unexpected: unknown[] = [], token = "a".repeat(64);
    const fetch = async (path: unknown, init?: unknown) => {
      const { method = "GET", body, headers } = (init ?? {}) as { method?: string; body?: string; headers?: Record<string, string> };
      if (method === "GET" && body === undefined && JSON.stringify(headers) === JSON.stringify({ authorization: "Bearer " + token }) && Object.hasOwn(routes, String(path))) return routes[String(path)]();
      unexpected.push({ method, path: String(path), body, headers });
      return json({ error: "unexpected request" }, 500);
    };
    const page = bootPage(fetch, "/agents/shop", { token });
    await settle(); await settle();
    const earlier = () => page.app.querySelectorAll("details.fold summary").map(text)[1];
    held.get(LIST + "active")!(counted(2914));
    await settle();
    await search(page, "crm");
    if (section === "done") for (const open of [true, false]) page.app.querySelector("details.fold")!.listeners.toggle[0]({ target: { open } });
    await settle();
    const late = held.get(LIST + section + "&q=crm")!;
    page.selectAgent("other"); await settle();
    page.selectAgent("shop"); await settle(); await settle();
    expect(earlier()).toBe("Done earliersearch to find");
    late(outcome === "failure" ? json({ error: "the old search failed" }, 500) : counted(5));
    await settle();
    expect(earlier()).toBe("Done earliersearch to find");
    expect(page.app.querySelector(".convs .error")).toBeNull();
    held.get(LIST + "active")!(counted(2914));
    await settle();
    expect(earlier()).toBe("Done earliersearch to find" + (2914).toLocaleString());
    expect(unexpected).toEqual([]);
  });

  // Finding 2 of review round 1: the words come from the projected status, in both clients.
  it("starter#356: a refused job's row shows the refusal and its heading the job state, in both clients, as the projection says", async () => {
    const refused = { ...stopped, jobState: "working" };
    const view = listView(refused, { conversations: overview({ needs: [refused] }) });
    const fake = host(activePage, { "?c=8": view });
    const page = boot(fake, "/agents/shop?c=8");
    await settle(); await settle();
    // The row's status words, then the heading's.
    const onPage = () => [page.app.querySelector('.row[data-focus="conv:needs:8"] .jstate')!.textContent, page.app.querySelector(".titleline .tag")!.textContent];
    const inTerminal = () => {
      const item = listing(view as unknown as ConsoleView, { pages: {}, q: "", state: "", folds: { today: false, earlier: false }, focused: false, width: 120 }).find((entry) => entry.kind === "row" && entry.key === "needs:8");
      const title = terminalHeading(view.selected as never, 100).title;
      return [(item as { sub: string }).sub.trim().split(" · ").slice(0, 2).join(" · "), /\[(.*)\]/.exec(title)![1]];
    };
    expect(onPage()).toEqual(["Rule stopped it", "Working"]);
    expect(inTerminal()).toEqual(["RULE STOPPED IT · " + stopped.needs!.text, "WORKING"]);
    // The same case under a projection that says the opposite: the row takes the job state and the heading what waits.
    const changed = (real: ReturnType<typeof consoleProjection>["conversationList"]): typeof real => (c, input) => {
      const built = real(c, input);
      return { ...built, sections: built.sections.map((entry) => ({ ...entry, rows: entry.rows?.map((item) => item.row.jobState ? { ...item, status: { from: "state" as const } } : item) })) };
    };
    page.projection.conversationList = changed(page.projection.conversationList);
    page.projection.headingStatus = () => ({ from: "needs" });
    const terminalList = changed(terminalProjection.conversationList);
    const spies = [vi.spyOn(terminalProjection, "conversationList").mockImplementation(terminalList), vi.spyOn(terminalProjection, "headingStatus").mockReturnValue({ from: "needs" })];
    try {
      page.render();
      expect(onPage()).toEqual(["Working", "Rule stopped it"]);
      expect(inTerminal()).toEqual(["JOB · WORKING", "RULE STOPPED IT"]);
    } finally { for (const spy of spies) spy.mockRestore(); }
    expect(fake.unexpected).toEqual([]);
  });

  it("plan 7.12 list: renders Needs you, slots, the waiting line, Active and Done with their counts, and chips only for states with a count", async () => {
    const fake = host(activePage, { "?c=21": listView(crm, { conversations: overview({ line: { total: 3, rows: [transcribe] } }) }) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    const list = page.app.querySelector("section.convs")!;
    const bands = list.querySelectorAll(".band").map(text);
    expect(bands).toEqual(["Needs youholds until you answer3", "Model slots3 of 3 running", "Waiting linestarts as a slot frees3", "Active3 running · 1 waiting243"]);
    expect(list.querySelectorAll(".chip").map(text)).toEqual(["All246", "Bid placed168", "Assigned21", "In review14", "Settling6", "Disputed1", "Posted9", "Chats4"]);
    const needs = list.querySelectorAll(".row.attn");
    expect(needs.map((node) => node.querySelector(".title")!.textContent)).toEqual([asked.title, stopped.title, uncertain.title]);
    expect(needs.map((node) => node.querySelector(".jstate")!.textContent)).toEqual(["Asked you", "Rule stopped it", "Uncertain"]);
    expect(needs[1].querySelector(".why")!.textContent).toBe(stopped.needs!.text);
    expect(list.querySelector('.row[data-focus="conv:line:23"] .wait')!.textContent).toBe("Waiting #1");
    expect(list.querySelector('.row[data-focus="conv:active:20"] .run')!.textContent).toBe("Running");
    expect(list.querySelector('.row[data-focus="conv:active:21"]')!.getAttribute("aria-current")).toBe("true");
    expect(list.querySelector(".more")!.textContent).toContain("Showing 4 of 243");
    expect(list.querySelectorAll("details.fold summary").map(text)).toEqual(["Done todaypaid, rejected or closed · last 24 hours58", "Done earliersearch to find2,914"]);
    // No amount or due time is stored, so none is shown.
    expect(list.querySelectorAll(".meta").map(text).join(" ")).not.toMatch(/\$|due /);
    // Broken precondition: no one waits, so the slot and line bands go.
    page.acceptView(listView(crm, { conversations: overview({ counts: { needs: 3, active: 243, doneToday: 58, running: 3, waiting: 0 }, line: { total: 0, rows: [] } }) }));
    expect(page.app.querySelectorAll("section.convs .band").map(text)).toEqual(["Needs youholds until you answer3", "Active3 running · 0 waiting243"]);
    expect(fake.unexpected).toEqual([]);
  });

  it("plan 7.12 list: the Model slots and Waiting line bands show only when the waiting line is at least as big as the slot cap", async () => {
    const bandsAt = async (total: number) => {
      const fake = host(activePage, { "?c=21": listView(crm, { conversations: overview({ line: { total, rows: total ? [transcribe] : [] } }) }) });
      const page = boot(fake, "/agents/shop?c=21");
      await settle(); await settle();
      expect(fake.unexpected).toEqual([]);
      return page.app.querySelectorAll("section.convs .band").map((node) => node.querySelector(".band-title span")!.textContent);
    };
    // Passing example: the backlog equals the cap (3).
    expect(await bandsAt(3)).toEqual(["Needs you", "Model slots", "Waiting line", "Active"]);
    // Broken precondition: one below the cap, then nobody waiting.
    expect(await bandsAt(2)).toEqual(["Needs you", "Active"]);
    expect(await bandsAt(0)).toEqual(["Needs you", "Active"]);
  });

  it("plan 7.12 list: the Done earlier count shows from any loaded section without opening the fold", async () => {
    const fake = host(activePage, { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    const earlier = () => page.app.querySelectorAll("details.fold summary").map(text)[1];
    // Only the active section is loaded (the fold is closed).
    expect(earlier()).toBe("Done earliersearch to find" + (2914).toLocaleString());
    // Broken precondition: a search is active, so the unfiltered count does not apply.
    page.app.querySelector('input[type="search"]')!.listeners.input[0]({ target: { value: "crm" } });
    await new Promise((done) => setTimeout(done, 300)); await settle();
    expect(earlier()).toBe("Done earliersearch to find");
  });

  it("plan 7.12 search: sends q in the list request, never in the address, and drops a stale answer", async () => {
    const held: Record<string, (response: Response) => void> = {};
    const fake = host((req) => {
      if (req.method !== "GET" || !req.path.startsWith("/api/agents/shop/conversations?")) return undefined;
      const q = new URLSearchParams(req.path.split("?")[1]).get("q");
      if (!q) return json(page50);
      return new Promise<Response>((resolve) => { held[q + " " + new URLSearchParams(req.path.split("?")[1]).get("section")] = resolve; });
    }, { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    const input = page.app.querySelector('input[type="search"]')!;
    page.document.activeElement = input;
    input.listeners.input[0]({ target: { value: "CRM" } });
    await new Promise((done) => setTimeout(done, 300));
    input.listeners.input[0]({ target: { value: "CRM export" } });
    await new Promise((done) => setTimeout(done, 300));
    const lists = fake.requests.filter((req) => req.path.includes("/conversations?")).map((req) => Object.fromEntries(new URLSearchParams(req.path.split("?")[1])));
    expect(lists).toContainEqual({ section: "active", q: "CRM" });
    expect(lists).toContainEqual({ section: "needs", q: "CRM export" });
    expect(lists).toContainEqual({ section: "active", q: "CRM export" });
    expect(page.location.search).toBe("?c=21");
    held["CRM export active"](json({ ...page50, rows: [crm] }));
    held["CRM export needs"](json({ ...page50, rows: [] }));
    await settle();
    held["CRM active"](json({ ...page50, rows: [chat, grant] }));
    await settle();
    const active = page.app.querySelectorAll('.convs .row').filter((node) => node.getAttribute("data-focus")?.startsWith("conv:active:"));
    expect(active.map((node) => node.querySelector(".title")!.textContent)).toEqual([crm.title]);
    // The search box was never rebuilt under the typing.
    expect(page.app.contains(input)).toBe(true);
    expect(fake.writes()).toEqual([]);
    expect(fake.unexpected).toEqual([]);
  });

  it("plan 7.12 chips: a chip sends its job state as state and is never put in the address", async () => {
    const fake = host(activePage, { "?c=21": listView(crm) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    buttonNamed(page.app, "Assigned21")!.listeners.click[0]({});
    await settle();
    const last = fake.requests.filter((req) => req.path.includes("/conversations?")).map((req) => Object.fromEntries(new URLSearchParams(req.path.split("?")[1]))).slice(-2);
    expect(last).toEqual([{ section: "needs", state: "assigned" }, { section: "active", state: "assigned" }]);
    expect(page.app.querySelector('.chip[aria-pressed="true"]')!.textContent).toBe("Assigned21");
    expect(page.location.search).toBe("?c=21");
    expect(fake.unexpected).toEqual([]);
  });

  it("README Console, New conversation: sends one request ID per attempt, a retry of the same words reuses it, and selects the new conversation", async () => {
    let fail = true;
    const fake = host((req) => {
      if (req.method === "POST" && req.path === "/api/agents/shop/conversations") return fail ? json({ error: "link dropped" }, 502) : json({ id: 30 }, 201);
      return activePage(req);
    }, { "?c=21": listView(crm), "?c=30": listView(row(30, { kind: "operator", title: "Pause bids?", jobState: undefined, taskId: undefined, side: undefined })) });
    const page = boot(fake, "/agents/shop?c=21");
    await settle(); await settle();
    buttonNamed(page.app, "New conversation")!.listeners.click[0]({});
    const form = page.app.querySelector("form.new-chat")!;
    page.app.querySelector("#new-chat-text")!.listeners.input[0]({ target: { value: "Pause bids on translation" } });
    form.listeners.submit[0]({ preventDefault() {} });
    await settle();
    expect(page.app.querySelector("form.new-chat .error")!.textContent).toContain("keeps its request ID");
    fail = false;
    page.app.querySelector("form.new-chat")!.listeners.submit[0]({ preventDefault() {} });
    await settle(); await settle();
    const posts = fake.writes();
    expect(posts.map((req) => req.body)).toEqual([{ requestId: posts[0].body!.requestId, text: "Pause bids on translation" }, { requestId: posts[0].body!.requestId, text: "Pause bids on translation" }]);
    expect(page.location.search).toBe("?c=30");
    expect(page.app.querySelector("form.new-chat")).toBeNull();
    // Broken precondition: different words are a new attempt with a new ID.
    buttonNamed(page.app, "New conversation")!.listeners.click[0]({});
    page.app.querySelector("#new-chat-text")!.listeners.input[0]({ target: { value: "Something else" } });
    page.app.querySelector("form.new-chat")!.listeners.submit[0]({ preventDefault() {} });
    await settle();
    expect(fake.writes()[2].body!.requestId).not.toBe(posts[0].body!.requestId);
    expect(fake.unexpected).toEqual([]);
  });

  it.each([
    ["Archive", () => listView(chat), (root: FakeNode) => buttonNamed(root, "Archive")!, { action: "archive", revision: 12 }, 20],
    ["an answer option", () => listView(asked), (root: FakeNode) => buttonNamed(root, "Names only")!, { action: "answer", text: "Names only", revision: 12 }, 7],
    ["Mark checked", () => listView(stopped), (root: FakeNode) => root.querySelector('[data-focus="checked:8"]')!, { action: "checked", revision: 12 }, 8],
  ])("AGENTS.md console API: %s sends the revision the page rendered, and a stale one (409) shows the refresh notice", async (_name, made, control, body, id) => {
    const sent: Req[] = [];
    const fake = host((req) => {
      if (req.method !== "POST" || req.path !== "/api/agents/shop/conversations/" + id) return undefined;
      sent.push(req);
      return sent.length === 1 ? new Response(null, { status: 204 }) : json({ error: "conversations changed; refresh" }, 409);
    });
    const page = bootPage(fake.fetch);
    page.setView(made()); page.render();
    const first = control(page.app);
    // A later push moves the revision; the control still sends the one it was drawn with.
    page.setView({ ...made(), conversations: overview({ revision: 13 }) });
    // A double click sends once.
    first.listeners.click[0]({}); first.listeners.click[0]({});
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject(body);
    if (body.action === "answer") expect(sent[0].body!.requestId).toMatch(/^[0-9a-f-]{36}$/);
    page.render();
    control(page.app).listeners.click[0]({});
    await settle();
    expect(sent[1].body).toMatchObject({ ...body, revision: 13 });
    expect(page.app.querySelector(".action-error")!.textContent).toContain("The conversation list changed first");
    expect(fake.unexpected).toEqual([]);
  });

  it("console API contract (archive answers 409 for the root): Archive shows only when the view marks the selected conversation archivable", () => {
    const page = bootPage();
    page.setView(listView(chat)); page.render();
    expect(buttonNamed(page.app, "Archive")).toBeTruthy();
    // Broken precondition: the root is an operator conversation the host never archives.
    page.setView(listView(root)); page.render();
    expect(page.app.querySelector(".convhead")).not.toBeNull();
    expect(buttonNamed(page.app, "Archive")).toBeFalsy();
    // Broken precondition: an operator chat the view does not mark archivable.
    page.setView(listView({ ...chat, archivable: false })); page.render();
    expect(buttonNamed(page.app, "Archive")).toBeFalsy();
  });

  it("AGENTS.md console readiness: a message names the selected conversation, and Steer now and Withdraw are tracked under it", async () => {
    const queued = { requestId: "q-1", text: "Pause bids on translation jobs until Monday.", mode: "followUp" };
    const fake = host((req) => req.method === "POST" && (req.path === "/api/agents/shop/messages" || req.path === "/api/agents/shop/steer/q-1") ? new Promise<Response>(() => {}) : undefined);
    const page = bootPage(fake.fetch);
    page.setView(listView(chat, { queuedMessages: [queued] })); page.render();
    page.ui.draft = "Also skip anything over 3,000 words";
    void page.submitMessage("followUp");
    await settle();
    expect(fake.writes()[0].body).toMatchObject({ text: "Also skip anything over 3,000 words", conversation: 20 });
    const steer = buttonNamed(page.app, "Steer now")!;
    expect(buttonNamed(page.app, "Withdraw")!.getAttribute("class")).toBe("queue-withdraw");
    steer.listeners.click[0]({});
    await settle();
    expect(fake.writes()[1].path).toBe("/api/agents/shop/steer/q-1");
    // The row tracks the steer under this conversation, so the row drawn for it shows it in flight.
    expect(page.app.querySelector(".queue-promote")!.textContent).toBe("Steering…");
    expect(fake.unexpected).toEqual([]);
  });

  it("AGENTS.md console readiness: Withdraw is tracked under the selected conversation", async () => {
    const queued = { requestId: "q-2", text: "Skip long jobs.", mode: "followUp" };
    const fake = host((req) => req.method === "DELETE" && req.path === "/api/agents/shop/messages/q-2" ? new Promise<Response>(() => {}) : undefined);
    const page = bootPage(fake.fetch);
    page.setView(listView(chat, { queuedMessages: [queued] })); page.render();
    buttonNamed(page.app, "Withdraw")!.listeners.click[0]({});
    await settle();
    expect(fake.writes().map((req) => req.method + " " + req.path)).toEqual(["DELETE /api/agents/shop/messages/q-2"]);
    expect(page.app.querySelector(".queue-withdraw")!.textContent).toBe("Withdrawing…");
    expect(fake.unexpected).toEqual([]);
  });

  it("plan 7.12 status pill: one .tag on the title line, PAID uses .tag.ok, and its title says last seen from events and tool results", () => {
    const page = bootPage();
    page.setView(listView(row(22, { title: "Proofread 40-page grant report", jobState: "paid" }))); page.render();
    const pills = page.app.querySelector(".titleline")!.querySelectorAll(".tag");
    expect(pills).toHaveLength(1);
    expect(pills[0].getAttribute("class")).toBe("tag ok");
    expect(pills[0].textContent).toBe("Paid");
    expect(pills[0].getAttribute("title")).toMatch(/^Last seen .*, from events and tool results; not a live server read$/);
    expect(page.app.querySelector(".convhead .facts")!.textContent).toContain("status last seen 12m ago");
    expect(page.app.querySelector(".convhead a")!.getAttribute("href")).toContain("/tasks/");
    // Broken precondition: a job still working has the plain pill.
    page.setView(listView(row(22, { jobState: "assigned" }))); page.render();
    expect(page.app.querySelector(".titleline")!.querySelector(".tag")!.getAttribute("class")).toBe("tag");
  });

  it("plan 7.12 Needs you cards: Asked you offers the agent's options as primary buttons, Rule stopped it offers Open and Mark checked", () => {
    const page = bootPage();
    page.setView(listView(asked)); page.render();
    const ask = page.app.querySelector("section.ask")!;
    expect(ask.querySelector(".q")!.textContent).toBe(asked.needs!.text);
    expect(nodes(ask).filter((node) => node.tagName === "BUTTON").map((node) => [node.textContent, node.getAttribute("class")])).toEqual([["Names only", "primary"], ["Ask the poster", "primary"], ["Write my own answer…", null]]);
    expect(page.app.querySelector("form.composer textarea")!.getAttribute("placeholder")).toBe("Answer the agent");
    // Another conversation's stopped write shows on its own conversation, not here.
    expect(page.app.querySelectorAll("section.card.attn")).toHaveLength(0);
    page.setView(listView(stopped)); page.render();
    const cards = page.app.querySelectorAll("section.card.attn");
    expect(cards.map((card) => card.querySelector(".tag")!.textContent)).toEqual(["Rule stopped it"]);
    expect(cards[0].querySelector(".tag")!.getAttribute("class")).toBe("tag bad");
    expect(nodes(cards[0]).filter((node) => node.tagName === "BUTTON").map((node) => [node.textContent, node.getAttribute("class")])).toEqual([["Mark checked", null]]);
    page.setView(listView(uncertain)); page.render();
    expect(page.app.querySelectorAll("section.card.attn").map((card) => card.querySelector(".tag")!.textContent)).toEqual(["Uncertain"]);
    page.setView(listView(stopped)); page.render();
    expect(cards[0].textContent).toContain(stopped.needs!.text);
    // Broken precondition: a conversation without a question has no Asked you card.
    page.setView(listView(crm)); page.render();
    expect(page.app.querySelector("section.ask")).toBeNull();
  });

  it("plan 7.12 new chat: shows the folded open-work card and the chat note, and a waiting chat shows its place in line", () => {
    const page = bootPage();
    page.setView(listView({ ...chat, state: "waiting", place: 1, startedWith: { bytes: 1843, max: 4096 } } as Row)); page.render();
    expect(page.app.querySelector("details.seed summary")!.textContent).toBe("It started fresh, with shared memory and open work · 1.8 KB of 4 KB");
    expect(page.app.querySelector("details.seed")!.hasAttribute("open")).toBe(false);
    expect(page.app.textContent).toContain("This chat runs beside the jobs. A bid placed here opens its own job conversation.");
    expect(page.app.querySelector(".notice-wait")!.textContent).toContain("Waiting for a model slot · first in line.");
    expect(page.app.querySelectorAll("aside .slot").map(text)).toEqual(["RunningWhy so many bids on copyediting today?", "RunningProofread 40-page grant report", "RunningClean 2,000-row CRM export"]);
  });

  it("README Settings: saves conversations.running and keepDays through PUT /spec and omits a blank field", async () => {
    const fake = host((req) => req.method === "PUT" && req.path === "/api/agents/shop/spec" ? new Response(null, { status: 204 }) : undefined);
    const page = bootPage(fake.fetch, "/agents/shop?tab=settings");
    page.setView(listView(crm, { spec: { ...demoView().spec, limits: { perJobUsd: 20, dailyUsd: 50 } } })); page.ui.tab = "settings"; page.render();
    const save =() => buttonNamed(page.app, "Save & reopen")!.listeners.click[0]({});
    page.app.querySelector("#conversations-running")!.listeners.change[0]({ target: { value: "5" } });
    page.app.querySelector("#conversations-keep-days")!.listeners.change[0]({ target: { value: "" } });
    save(); await settle();
    expect(fake.writes()[0].body!.conversations).toEqual({ running: 5 });
    page.ui.specDraft = null; page.render();
    page.app.querySelector("#conversations-keep-days")!.listeners.change[0]({ target: { value: "30" } });
    save(); await settle();
    expect(fake.writes()[1].body!.conversations).toEqual({ keepDays: 30 });
    page.ui.specDraft = null; page.render();
    page.app.querySelector("#conversations-running")!.listeners.change[0]({ target: { value: "" } });
    save(); await settle();
    expect("conversations" in fake.writes()[2].body!).toBe(false);
    // Broken precondition: a value outside the spec's range is refused before anything is sent.
    page.ui.specDraft = null; page.render();
    page.app.querySelector("#conversations-running")!.listeners.change[0]({ target: { value: "33" } });
    save(); await settle();
    expect(fake.writes()).toHaveLength(3);
    expect(page.ui.error).toContain("from 1 to 32");
    expect(fake.unexpected).toEqual([]);
  });
});

// AGENTS.md "The console uses its own styles": colors come from the existing tokens. Regenerate the list by running the
// regex below over PAGE's <style> block at the base commit (47f1e13) and pasting the sorted unique matches.
const BASE_COLORS = ["#000000", "#0B0B0B", "#131311", "#14532D", "#17191c", "#1C1C19", "#1D4ED8", "#1D6B34", "#2A2D31", "#2B2000", "#2E5E8C", "#3A2E10", "#3D0E0C", "#3D3D38", "#4A4E55", "#56D364", "#5E5E56", "#7AA8FF", "#7C3AED", "#7F1D1D", "#A3A298", "#B3261E", "#B45309", "#B794F6", "#C9C8BE", "#D29922", "#E9E7DC", "#F2C14E", "#F2F1EA", "#F2F2EF", "#F85149", "#FDF3E3", "#FFCC00", "#FFF", "#FFFFFF", "rgba(11,11,11,.28)", "rgba(11,11,11,.72)", "rgba(242,241,234,.5)", "rgba(255,255,255,.28)"];
const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\([^)]*\)/g;
// CSS named colors (red, rebeccapurple, ...) are colors too: any bare word in a color-bearing declaration that is not a keyword or unit.
const COLOR_DECL = /(?:^|[;{\s])(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?(?:-color)?|outline(?:-color)?|fill|stroke|box-shadow)\s*:\s*([^;}]+)/g;
const NOT_A_COLOR = new Set(["px", "em", "rem", "solid", "dashed", "dotted", "none", "transparent", "inherit", "currentcolor", "inset"]);
const namedColors = (css: string) => [...css.matchAll(COLOR_DECL)].flatMap((m) => (m[1].replace(/(?:var|rgba?|hsla?)\([^)]*\)|#[0-9a-fA-F]+/g, "").match(/[a-zA-Z]+/g) ?? []).filter((w) => !NOT_A_COLOR.has(w.toLowerCase())));
it("AGENTS.md console styles: the page adds no color outside the existing tokens", () => {
  const style = PAGE.slice(PAGE.indexOf("<style>"), PAGE.indexOf("</style>"));
  expect([...new Set(style.match(COLOR))].filter((color) => !BASE_COLORS.includes(color))).toEqual([]);
  expect(namedColors(style)).toEqual([]);
  // Broken precondition: a named color in a new rule is found, while keywords and tokens are not.
  expect(namedColors(style + "\n.convs .x { color: red; }")).toEqual(["red"]);
  expect(namedColors(".a { color: inherit; background: transparent; border: 1px solid currentColor; border-top: none; fill: var(--x); outline: 2px dashed #fff; }")).toEqual([]);
  // The one new color rule PAID needs is a token.
  expect(style).toContain(".convhead .titleline .tag.ok { background: var(--ok); }");
});

it("shows the next step on a failed refund card when the model writes no text after it", () => {
  const next = "Nothing was sent. Fix the error, then call escrow_refund with attempt 1.";
  const page = bootPage(); page.setView(demoView()); page.render();
  const turn = { id: "refund-turn", kind: "poll", at: 123, text: "Check", replies: [{ text: "", calls: [{ id: "f", name: "escrow_refund", arguments: {}, outcome: "failed", error: "keystore: locked", note: next }], tasks: [] }] };
  page.acceptView({ ...demoView(), timeline: [turn] });
  nodes(page.app).find((node) => node.getAttribute("class")?.split(" ").includes("calls-chip"))!.listeners.click![0]!({});
  expect(page.app.textContent).toContain("keystore: locked");
  expect(page.app.textContent).toContain(next);
});

it("gh#284: the page and the terminal show no refund warning after the refund is confirmed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "refund-cleared-"));
  const spec = { ...parseAgentSpec(example("brisk-poster")), model: "faux:test" };
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const expected: Array<[string[], CliResult]> = [
    [["me"], { outcome: "ok", data: { profile: { id: "33333333-3333-4333-8333-333333333333" } } }],
    [["escrow", "refund", "--", payoutTask], { outcome: "uncertain", error: "server: receipt not seen", sentTx: `0x${"cd".repeat(32)}`, sentStep: "execute" }],
    [["escrow", "refund", "--dry-run", "--", payoutTask], { outcome: "ok", data: { action: "already_refunded" } }],
    [["escrow", "refund", "--", payoutTask], { outcome: "ok", data: { action: "already_refunded" } }],
  ];
  const runtime = { env: "local" as const, configPath: join(dir, "config.json") };
  // A listed request answers only at its place in the list, so a repeat or another order is also unexpected.
  const fake = strictCli(runtime, expected.map(([argv]) => [argv, () => {
    const next = expected.shift();
    if (next && JSON.stringify(next[0]) === JSON.stringify(argv)) return next[1];
    fake.unexpected.push({ argv, next: next?.[0] });
    return { outcome: "failed", error: `validation: unexpected ${argv.join(" ")}` };
  }]));
  onTestFinished(() => cleanThenCheck(async () => {}, () => fake.unexpected));
  let agent: MarketplaceAgent | undefined;
  try {
    agent = await openMarketplaceAgent({ storePath: join(dir, "state.sqlite"), runtime, spec, models, command: fake.command });
    const refund = async (attempt: number) => {
      faux.setResponses([fauxAssistantMessage([fauxToolCall("escrow_refund", { task_id: payoutTask, attempt }, { id: `c${attempt}` })], { stopReason: "toolUse" }), fauxAssistantMessage("Done.")]);
      await agent!.operator.message({ requestId: `refund-${attempt}`, text: "Get the deposit back." });
      await agent!.waitForIdle();
    };
    const shown = async () => {
      const live = await view("local", { id: "shop", spec, agent: agent! });
      const page = bootPage();
      page.setView(live);
      page.render();
      return { cards: page.app.querySelectorAll(".card.attn").length, alerts: screen(live, 120).attention.length, needs: live.conversations.counts.needs };
    };
    await refund(1);
    expect(await shown()).toEqual({ cards: 2, alerts: 1, needs: 1 });
    await refund(2);
    expect(expected).toEqual([]);
    expect(await shown()).toEqual({ cards: 0, alerts: 0, needs: 0 });
  } finally {
    await agent?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it("starter#359: a changing request with a wrong path or a wrong body fails a case whose fake only records it", async () => {
  const page = bootPage(); page.setView({ ...demoView(), operator: { ...demoView().operator, orders: ['Old'] } }); page.ui.tab = 'settings'; page.render();
  void page.withdrawMessage('only', 'gone');
  await expect(acceptedByConsole()).rejects.toThrow(/DELETE \/api\/agents\/gone\/messages\/only 404 /);
  removeSquares(page)[0].listeners.click[0]({});
  await expect(acceptedByConsole()).rejects.toThrow(/orders\/0 400 invalid_request .*revision must be the current orders revision/);
  await expect(acceptedByConsole()).resolves.toBeUndefined();
});

it("starter#359: a dismissed Archive refusal does not come back with a later error after Resume", async () => {
  const selected = { id: 20, kind: 'operator', title: 'Plan the launch', state: 'idle', archivable: true, createdAt: '2026-10-13T00:00:00Z', activityAt: '2026-10-13T00:00:00Z' };
  const shown = { ...demoView(), selected, conversations: { revision: 12, default: 20, counts: { needs: 0, active: 1, doneToday: 0, running: 0, waiting: 0 }, byState: {}, needs: [], slots: { limit: 3, running: [] }, line: { total: 0, rows: [] } } };
  const archive = { method: 'POST', url: '/api/agents/shop/conversations/20', authorization: 'Bearer test', body: { action: 'archive', revision: 12 } };
  const resume = { method: 'POST', url: '/api/agents/shop/paused', authorization: 'Bearer test', body: { value: false } };
  const writes: unknown[] = [];
  let offline = false;
  const page = bootPage(async (path, init) => {
    const request = init as RequestInit;
    if (request.method && request.method !== 'GET') {
      const sent = { method: request.method, url: String(path), authorization: (request.headers as Record<string, string>).authorization, body: request.body === undefined ? undefined : JSON.parse(String(request.body)) as unknown };
      writes.push(sent);
      if (isDeepStrictEqual(sent, archive)) return refusedBy(409, 'not_archivable', 'Not sent yet.');
      return new Response(null, { status: isDeepStrictEqual(sent, resume) ? 204 : 500 });
    }
    if (offline) throw new Error('roster offline');
    return new Response(JSON.stringify(path === '/api/agents' ? rosterOf({ id: 'shop', role: 'poster', state: 'ready', generation: 0 }) : shown));
  }, '/agents/shop?c=20');
  page.setView(shown); page.render();
  const click = (name: string) => nodes(page.app).find((node) => node.tagName === 'BUTTON' && node.textContent === name)!.listeners.click[0]({});
  const refusal = () => page.app.querySelector('.convhead .refused')?.textContent;
  click('Archive'); await settle();
  expect(writes).toEqual([archive]);
  expect(refusal()).toBe('Not sent yet.');
  click('Resume'); await settle();
  expect(refusal()).toBeUndefined();
  offline = true; await page.refresh(); await settle();
  expect(page.app.querySelector('.action-error')!.textContent).toContain('roster offline');
  expect(refusal()).toBeUndefined();
  expect(writes).toEqual([archive, resume]);
});

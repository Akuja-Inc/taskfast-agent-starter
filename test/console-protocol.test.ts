import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import type { ConversationId } from "@earendil-works/pi-durable";
import { agentHost } from "../cloudflare/src/host.js";
import { CapabilityError } from "../src/capabilities.js";
import { consoleDrafts, type DraftList } from "../src/console-drafts.js";
import { consoleProtocol, type RefusalName } from "../src/console-protocol.js";
import { consoleSession } from "../src/console-session.js";
import { handleConsole, reply, startConsole, type ConsoleAgent, type ConsoleHandlerOptions, type ConsoleOptions } from "../src/console.js";
import { NoConversation } from "../src/core/conversations.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { specError } from "../src/tui/keys.js";
import { stubAgent, stubConversations } from "./agent-stub.js";
import { example } from "./example.js";

const RULE = "console refusals (AGENTS.md, Every console refusal has a name)";
const protocol = consoleProtocol();
const TOKEN = "ab".repeat(32);
const spec = parseAgentSpec({ ...example("brisk-poster"), limits: { dailyUsd: 50 } });
const closers: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

// @ts-expect-error a refusal goes through `refuse`, which names it
export const nameless = () => reply(409, { error: "a refusal with no name" });

type Handle = ReturnType<typeof stubAgent>;
const item = (operator: Partial<Handle["operator"]> = {}, over: Partial<Handle> = {}): ConsoleAgent =>
  ({ id: "a", spec, agent: stubAgent({ ...over, operator: { ...stubAgent().operator, ...operator } }), saveSpec: async () => {} });
const ready = { id: "a", role: "poster" as const, state: "ready" as const, generation: 0 };
const options = (one: ConsoleAgent, over: Partial<ConsoleHandlerOptions> = {}): ConsoleHandlerOptions => ({ token: TOKEN, env: "local", agents: () => [one], ...over });
// A roster whose agent reopens between any two reads.
const reopening = () => { let generation = 0; return () => [{ ...ready, generation: generation++ }]; };

type Seen = [number, string | null | undefined, unknown];
async function handled(o: ConsoleHandlerOptions, method: string, path: string, body?: unknown, authorization = `Bearer ${TOKEN}`): Promise<Seen> {
  const [rawPath, search] = path.split("?");
  const result = await handleConsole(o, { method, rawPath, search, authorization, body: async () => body, signal: new AbortController().signal });
  if ("stream" in result) throw new Error(`a stream, not a refusal: ${path}`);
  return [result.status, result.headers[protocol.HEADER], (JSON.parse(result.text) as { error: unknown }).error];
}

async function serve(one: ConsoleAgent, over: Partial<ConsoleOptions> = {}) {
  const server = await startConsole({ port: 0, token: TOKEN, env: "local", agents: () => [one], ...over });
  closers.push(() => server.close());
  return server;
}
// `node:http`, because fetch does not send a foreign Host.
const raw = (port: number, path: string, headers: Record<string, string> = {}, method = "GET") => new Promise<Seen>((resolve, reject) => {
  httpRequest({ host: "127.0.0.1", port, path, method, headers: { authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
    let text = "";
    res.on("data", (chunk) => { text += chunk; });
    res.on("end", () => resolve([res.statusCode!, res.headers[protocol.HEADER] as string | undefined, (JSON.parse(text) as { error: unknown }).error]));
  }).on("error", reject).end();
});

it(`${RULE}: each refusal carries its name, status and sentence`, async () => {
  const seen = new Set<string | null | undefined>();
  const check = async (actual: Promise<Seen>, status: number, name: RefusalName, sentence: string, label: string) => {
    const answer = await actual;
    seen.add(answer[1]);
    expect(answer, label).toEqual([status, name, sentence]);
  };
  const ID = "requestId must be 1-100 letters, digits, - or _";
  const TEXT = "text must be 1-4000 characters";
  const REOPENED = "agent lifecycle changed; refresh before trying again";
  const PLACED = "The agent already has this message.";
  const GONE = "Queued message not found.";
  const message = { requestId: "m-1", text: "Hello" };
  const chat = { action: "archive", revision: 1 };
  const note = { expect: "old", text: "new", revision: 1 };
  let parsed = "";
  try { parseAgentSpec({}); } catch (error) { parsed = (error as Error).message; }

  const plain = options(item());
  const roster = options(item(), { roster: () => [ready], startup: () => false });
  const starting = options(item(), { roster: () => [{ ...ready, state: "starting", phase: "opening" }] });
  const moved = () => options(item(), { roster: reopening() });
  const capability = (fail: () => never) => options(item(), { capabilities: () => ({ view: async () => fail(), command: async () => fail() }) });
  const operator = (over: Partial<Handle["operator"]>) => options(item(over));
  const conversation = (result: "not_found" | "changed" | "not_archivable") =>
    options(item({}, { conversations: stubConversations({ archive: async () => result }) }));
  const badPage = options(item({}, { conversations: stubConversations({ page: async () => { throw new RangeError("cursor is not a list cursor"); } }) }));

  const rows: [ConsoleHandlerOptions, string, string, unknown, number, RefusalName, string][] = [
    [{ ...plain, token: "" }, "GET", "/api/agents", undefined, 500, "no_console_token", "console token secret is missing or malformed"],
    [plain, "GET", "/api/agents/a/../a", undefined, 404, "not_found", "not found"],
    [plain, "GET", "/api/agents/other", undefined, 404, "not_found", "not found"],
    [roster, "POST", "/api/agents/a/startup/retry", {}, 400, "invalid_request", "generation must be a nonnegative safe integer"],
    [roster, "POST", "/api/agents/a/startup/retry", { generation: 0 }, 409, "startup_changed", "agent startup changed; refresh before trying again"],
    [plain, "GET", "/api/agents/a/capabilities", undefined, 404, "capabilities_unavailable", "capability management is unavailable"],
    [capability(() => { throw new Error("unused"); }), "DELETE", "/api/agents/a/capabilities", undefined, 404, "not_found", "not found"],
    [capability(() => { throw new CapabilityError("That skill is not installed.", 422); }), "GET", "/api/agents/a/capabilities", undefined, 422, "capability_refused", "That skill is not installed."],
    [capability(() => { throw new Error("private bytes"); }), "GET", "/api/agents/a/capabilities", undefined, 500, "internal", "Capability management failed. Check this agent's folder permissions and try again."],
    [starting, "GET", "/api/agents/a", undefined, 409, "not_ready", "agent is not ready"],
    [plain, "GET", "/api/agents/a?c=nine", undefined, 400, "invalid_request", "c must be a conversation number"],
    [plain, "GET", "/api/agents/a?c=99", undefined, 404, "no_conversation", "no conversation 99"],
    [plain, "GET", "/api/agents/a/conversations?section=all", undefined, 400, "invalid_request", "section must be needs, active or done"],
    [plain, "GET", `/api/agents/a/conversations?section=active&state=${"s".repeat(41)}`, undefined, 400, "invalid_request", "state must be at most 40 characters"],
    [plain, "GET", `/api/agents/a/conversations?section=active&q=${"q".repeat(201)}`, undefined, 400, "invalid_request", "q must be at most 200 characters"],
    [badPage, "GET", "/api/agents/a/conversations?section=active", undefined, 400, "invalid_request", "cursor is not a list cursor"],
    [plain, "DELETE", "/api/agents/a/messages/a.b", undefined, 400, "invalid_request", ID],
    [operator({ withdraw: async () => "already_placed" }), "DELETE", "/api/agents/a/messages/m-1", undefined, 409, "message_placed", PLACED],
    [plain, "DELETE", "/api/agents/a/messages/m-1", undefined, 404, "message_not_found", GONE],
    [plain, "POST", "/api/agents/a/steer/a.b", undefined, 400, "invalid_request", ID],
    [operator({ steer: async () => "already_placed" }), "POST", "/api/agents/a/steer/m-1", undefined, 409, "message_placed", PLACED],
    [plain, "POST", "/api/agents/a/steer/m-1", undefined, 404, "message_not_found", GONE],
    [plain, "PUT", "/api/agents/a/notes/x", note, 400, "invalid_request", "note index must be a whole number"],
    [plain, "PUT", "/api/agents/a/notes/0", {}, 400, "invalid_request", "expect must be the current note text"],
    [plain, "PUT", "/api/agents/a/notes/0", { expect: "old" }, 400, "invalid_request", "revision must be the current notes revision"],
    [plain, "POST", "/api/agents/a/notes", {}, 400, "invalid_request", TEXT],
    [moved(), "PUT", "/api/agents/a/notes/0", note, 409, "lifecycle_changed", REOPENED],
    [operator({ changeNote: async () => "not ready" }), "PUT", "/api/agents/a/notes/0", note, 409, "lifecycle_changed", REOPENED],
    [operator({ changeNote: async () => "changed" }), "PUT", "/api/agents/a/notes/0", note, 409, "notes_changed", "notes changed; refresh"],
    [plain, "DELETE", "/api/agents/a/orders/x", note, 400, "invalid_request", "order index must be a whole number"],
    [plain, "PUT", "/api/agents/a/orders/0", {}, 400, "invalid_request", "expect must be the current order text"],
    [plain, "PUT", "/api/agents/a/orders/0", { expect: "old" }, 400, "invalid_request", "revision must be the current orders revision"],
    [plain, "PUT", "/api/agents/a/orders/0", { expect: "old", revision: 1 }, 400, "invalid_request", TEXT],
    [moved(), "PUT", "/api/agents/a/orders/0", note, 409, "lifecycle_changed", REOPENED],
    [operator({ replaceOrder: async () => "not ready" }), "PUT", "/api/agents/a/orders/0", note, 409, "lifecycle_changed", REOPENED],
    [operator({ replaceOrder: async () => "changed" }), "PUT", "/api/agents/a/orders/0", note, 409, "orders_changed", "orders changed; refresh"],
    [plain, "PUT", "/api/agents/a/spec", { expectLimits: 1 }, 400, "invalid_request", "expectLimits must be an object"],
    [plain, "PUT", "/api/agents/a/spec", {}, 400, "invalid_request", parsed],
    [moved(), "PUT", "/api/agents/a/spec", { ...spec }, 409, "lifecycle_changed", REOPENED],
    [plain, "PUT", "/api/agents/a/spec", { ...spec, expectLimits: { dailyUsd: 1 } }, 409, "limits_changed", "limits changed; refresh"],
    [plain, "PATCH", "/api/agents/a/spec", undefined, 404, "not_found", "not found"],
    [plain, "POST", "/api/agents/a/conversations/x", {}, 400, "invalid_request", "conversation must be a whole number"],
    [moved(), "POST", "/api/agents/a/conversations", message, 409, "lifecycle_changed", REOPENED],
    [plain, "POST", "/api/agents/a/conversations", {}, 400, "invalid_request", ID],
    [plain, "POST", "/api/agents/a/conversations", { requestId: "m-1" }, 400, "invalid_request", TEXT],
    [plain, "POST", "/api/agents/a/conversations", { ...message, title: 1 }, 400, "invalid_request", "title must be at most 200 characters or omitted"],
    [plain, "POST", "/api/agents/a/conversations/5", {}, 400, "invalid_request", "action must be archive, answer or checked"],
    [plain, "POST", "/api/agents/a/conversations/5", { action: "archive" }, 400, "invalid_request", "revision must be the current list revision"],
    [plain, "POST", "/api/agents/a/conversations/5", { action: "answer", revision: 1 }, 400, "invalid_request", ID],
    [plain, "POST", "/api/agents/a/conversations/5", { action: "answer", revision: 1, requestId: "m-1" }, 400, "invalid_request", TEXT],
    [conversation("not_found"), "POST", "/api/agents/a/conversations/5", chat, 404, "no_conversation", "no conversation 5"],
    [conversation("changed"), "POST", "/api/agents/a/conversations/5", chat, 409, "conversations_changed", "conversations changed; refresh"],
    [conversation("not_archivable"), "POST", "/api/agents/a/conversations/5", chat, 409, "not_archivable", "this conversation cannot be archived"],
    [options(item({}, { conversations: stubConversations({ clear: async () => "question" }) })), "POST", "/api/agents/a/conversations/5", { ...chat, action: "checked" }, 409, "question_open", "answer the question to clear it"],
    [plain, "POST", "/api/agents/a/paused/now", {}, 404, "not_found", "not found"],
    [moved(), "POST", "/api/agents/a/paused", { value: true }, 409, "lifecycle_changed", REOPENED],
    [plain, "POST", "/api/agents/a/paused", {}, 400, "invalid_request", "value must be true or false"],
    [plain, "POST", "/api/agents/a/messages", { text: "Hello" }, 400, "invalid_request", ID],
    [plain, "POST", "/api/agents/a/messages", { requestId: "m-1" }, 400, "invalid_request", TEXT],
    [plain, "POST", "/api/agents/a/messages", { ...message, steer: false }, 400, "invalid_request", "steer must be true or omitted"],
    [plain, "POST", "/api/agents/a/messages", { ...message, conversation: -1 }, 400, "invalid_request", "conversation must be a conversation ID or omitted"],
    [operator({ message: async () => { throw new NoConversation(7 as ConversationId); } }), "POST", "/api/agents/a/messages", { ...message, conversation: 7 }, 400, "no_conversation", "no conversation 7"],
    [plain, "POST", "/api/agents/a/orders", {}, 400, "invalid_request", TEXT],
    [plain, "POST", "/api/agents/a/checked", {}, 400, "invalid_request", "id is required"],
    [plain, "POST", "/api/agents/a/retry", {}, 400, "invalid_request", "eventId is required"],
    [plain, "POST", "/api/agents/a/nothing", {}, 404, "not_found", "not found"],
  ];
  for (const [o, method, path, body, status, name, sentence] of rows) await check(handled(o, method, path, structuredClone(body)), status, name, sentence, `${method} ${path} ${sentence}`);
  await check(handled(plain, "GET", "/api/agents", undefined, "Bearer wrong"), 401, "unauthorized", "missing or wrong console token", "wrong token");

  const local = await serve(item());
  await check(raw(local.port, "/api/agents", { host: "evil.example" }), 403, "unknown_host", "unknown host", "host");
  await check(raw(local.port, "/api/agents", {}, "OPTIONS"), 405, "cross_origin", "no cross-origin requests", "OPTIONS");
  await check(raw(local.port, "/api/agents", { origin: "https://evil.example" }), 403, "cross_origin", "unknown origin", "origin");
  const full = await serve(item(), { maxStreams: 0 });
  await check(raw(full.port, "/api/agents/a/stream"), 429, "too_many_streams", "too many open streams", "streams");
  const reopened = await serve(item(), { roster: reopening() });
  await check(raw(reopened.port, "/api/agents/a/stream"), 409, "lifecycle_changed", REOPENED, "stream reopen");
  const broken = await serve(item({}, { status: async () => { throw new Error("store closed"); } }));
  await check(raw(broken.port, "/api/agents/a"), 500, "internal", "store closed", "thrown error");
  const lost = await serve(item({}, { transcript: async () => { throw new NoConversation(3 as ConversationId); } }));
  await check(raw(lost.port, "/api/agents/a"), 500, "no_conversation", "no conversation 3", "lost transcript");

  const unused = async (): Promise<never> => { throw new Error("the host must not open"); };
  const cloudflare = (env: "staging" | undefined) => {
    const host = agentHost({ id: "a", token: TOKEN, env, load: unused, storage: unused, command: unused, folder: tmpdir() });
    return async (path: string, method = "GET"): Promise<Seen> => {
      const response = await host.fetch(new Request(`https://agent.example${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` } }));
      return [response.status, response.headers.get(protocol.HEADER), ((await response.json()) as { error: unknown }).error];
    };
  };
  await check(cloudflare("staging")("/api/agents", "POST"), 405, "read_only", "this console is read-only for now", "DO write");
  await check(cloudflare("staging")("/api/agents/other"), 404, "not_found", "not found", "DO unknown agent");
  await check(cloudflare(undefined)("/api/agents"), 503, "host_unavailable", "CLI_ENV must be one of prod, staging, local", "DO without CLI_ENV");

  // A missing or new name does not compile.
  const every: Record<RefusalName, true> = {
    invalid_request: true, not_found: true, no_conversation: true, message_not_found: true, message_placed: true, orders_changed: true, notes_changed: true,
    limits_changed: true, conversations_changed: true, lifecycle_changed: true, startup_changed: true, not_ready: true, not_archivable: true, question_open: true,
    read_only: true, too_many_streams: true, unauthorized: true, no_console_token: true, unknown_host: true, cross_origin: true, capabilities_unavailable: true,
    capability_refused: true, host_unavailable: true, internal: true,
  };
  expect([...seen].sort()).toEqual(Object.keys(every).sort());
  for (const name of seen) expect(name).toMatch(/^[a-z_]+$/);
});

it(`${RULE}: reworded sentences from a real host still make the session, drafts and limits recover`, async () => {
  let queue: "already_placed" | "not_found" = "not_found";
  const server = await serve(item({ steer: async () => queue, withdraw: async () => queue, replaceOrder: async () => "changed", changeNote: async () => "changed" }));
  const reworded: unknown[] = [];
  // A client's request, against the real host with every sentence reworded on the way back.
  const request = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    if (response.ok) return null;
    const refused = await protocol.read(new Response(JSON.stringify({ error: "reworded" }), { status: response.status, headers: response.headers }));
    reworded.push(refused.message);
    throw Object.assign(new Error(refused.message), refused);
  };
  let n = 0;
  const session = consoleSession({ request, id: () => `id-${++n}` });
  for (const answer of ["not_found", "already_placed"] as const) {
    queue = answer;
    expect((await session.steer("a", `steer-${answer}`)).status).toBe("late");
    expect((await session.withdraw("a", `withdraw-${answer}`)).status).toBe("late");
  }
  const drafts = consoleDrafts({ id: () => `draft-${++n}` });
  for (const list of ["orders", "notes"] as DraftList[]) {
    const draft = drafts.open("edit", { list, kind: "edit", target: { index: 0, expect: "old", revision: 1 }, text: "old" }, () => true)!;
    drafts.type(draft.id, "new");
    const sent = drafts.submit(draft.id)!;
    const refused = await request(sent.method, `/api/agents/a/${sent.path}`, sent.body).then(() => undefined, (error) => error);
    expect(drafts.ack(draft.id, { ok: false, status: refused.status, refusal: refused.refusal, message: refused.message })).toMatchObject({ conflicted: true });
    drafts.cancel(draft.id);
  }
  const limits = await request("PUT", "/api/agents/a/spec", { ...spec, expectLimits: { dailyUsd: 1 } }).then(() => undefined, (error) => error);
  expect(specError(limits.status, limits.message, limits.refusal)).toBe("Limits changed elsewhere. Esc drops this draft and shows the current limits.");
  expect(reworded).toEqual(Array(7).fill("reworded"));
});

const OLDER: [number, string, RefusalName][] = [
  [404, "Queued message not found.", "message_not_found"],
  [409, "The agent already has this message.", "message_placed"],
  [409, "orders changed; refresh", "orders_changed"],
  [409, "notes changed; refresh", "notes_changed"],
  [409, "limits changed; refresh", "limits_changed"],
  [409, "conversations changed; refresh", "conversations_changed"],
  [404, "no conversation 7", "no_conversation"],
];
const failed = (status: number, body: string, name?: string) => new Response(body, { status, headers: name === undefined ? {} : { [protocol.HEADER]: name } });

it(`${RULE}: a reply with no name matches only an older host's exact status and sentence`, async () => {
  for (const [status, sentence, name] of OLDER) {
    expect(await protocol.read(failed(status, JSON.stringify({ error: sentence })))).toEqual({ status, refusal: name, message: sentence });
    for (const [at, words] of [[500, sentence], [status, `x${sentence.slice(1)}`], [status, `${sentence} `]] as const) {
      expect((await protocol.read(failed(at, JSON.stringify({ error: words })))).refusal, `${at} ${words}`).toBeUndefined();
    }
  }
});

it(`${RULE}: an unknown name or an unreadable body matches no recovery`, async () => {
  const newer = await protocol.read(failed(409, JSON.stringify({ error: "orders changed; refresh" }), "future_name"));
  expect(newer).toEqual({ status: 409, refusal: "future_name", message: "orders changed; refresh" });
  expect(consoleDrafts({ id: () => "d" }).conflict({ ok: false, status: 409, refusal: newer.refusal, message: newer.message! })).toBe(false);
  for (const body of ["<html>Bad gateway</html>", "null", JSON.stringify({ error: 7 }), JSON.stringify({ error: "x".repeat(4097) })]) {
    expect(await protocol.read(failed(404, body)), body.slice(0, 40)).toEqual({ status: 404, refusal: undefined, message: undefined });
  }
  expect((await protocol.read(failed(404, JSON.stringify({ error: "x".repeat(4096) })))).message).toHaveLength(4096);
});

it(`${RULE}: the protocol factory built from its own source reads replies like the import`, async () => {
  const source = consoleProtocol.toString();
  expect(source).not.toMatch(/\bimport\b|<\/script/i);
  const built = (new Function(`return (${source})();`) as () => ReturnType<typeof consoleProtocol>)();
  const replies = () => [
    ...OLDER.map(([status, error]) => failed(status, JSON.stringify({ error }))),
    failed(409, JSON.stringify({ error: "reworded" }), "notes_changed"),
    failed(502, "<html>Bad gateway</html>"),
  ];
  const read = (module: ReturnType<typeof consoleProtocol>) => Promise.all(replies().map((response) => module.read(response)));
  expect(await read(built)).toEqual(await read(protocol));
  for (const [status, sentence, name] of OLDER) expect(built.older(status, sentence)).toBe(name);
});

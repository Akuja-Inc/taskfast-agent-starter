import { createHash } from "node:crypto";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ROOT_CONVERSATION_ID, type ConversationId } from "@earendil-works/pi-durable";
import type { HostFacts } from "../src/console.js";
import { openMarketplaceAgent, type MarketplaceAgent } from "../src/core/agent.js";
import { Conversations, Done, type ConversationRow, type DoneRow, type Needs } from "../src/core/conversation-list.js";
import { parseAgentSpec } from "../src/core/spec.js";
import { SUMMARY_OPENING } from "../src/core/summary.js";
import type { AgentSpec } from "../src/core/types.js";
import { cleanThenCheck, strictCli, type Reply } from "./agent-kit.js";
import { example } from "./example.js";

// A store shaped like the slice 7 mockups, on real SQLite and Pi stores with the faux provider: 3 Needs you,
// 243 Active (3 running and 1 waiting at a cap of 3), 58 Done today and 2,914 Done earlier. The bulk rows and the
// month archives are document writes; the timelines worth reading (a job from check-in to payment, a chat's first
// reply, an asked question) are faux model runs through the real policy, routing and run cap.
// ponytail: no live server; the strict CLI answers the listed requests, so nothing here proves CLI behavior. `close`
// rejects when a run sent any other request.
const context = BACKGROUND_CONTEXT;
const MIN = 60_000;
export const ME = "33333333-3333-4333-8333-333333333333";
// Task IDs chosen so their short forms read as the mockups do.
export const TASKS = {
  grant: "7c3e41aa-5d90-4c1e-8a11-0b5e7f2d9c01", crm: "3a7f9c02-1b44-4e8a-9c3d-6f0a2b7e5d12", menu: "5c1e88d0-2a6b-4f3c-8d9e-1a7b3c5d7e23",
  donor: "6d2f0b17-8e3a-4b5c-9d1e-2f4a6c8e0b34", transcribe: "8b4d2e60-3c5f-4a7b-8e9d-0c2e4a6b8d45", sauce: "9e6a4c31-7d2b-4e8f-a0b1-3d5f7a9c1e56",
  factCheck: "91ad3e72-4b6c-4d8e-9f0a-5b7d9e1f3a67", pdf: "0be47a93-6c8d-4f0e-a1b2-7c9e1f3a5b78",
};
const uuid = (seed: string) => {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const textOf = (message: Message | undefined): string => !message || message.role === "assistant" ? "" : typeof message.content === "string" ? message.content : message.content.flatMap((part) => part.type === "text" ? [part.text] : []).join("");
const say = (text: string) => fauxAssistantMessage(text);
const call = (text: string, name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxText(text), fauxToolCall(name, args)], { stopReason: "toolUse" });
const HOLD = Symbol("hold");
type Step = AssistantMessage | typeof HOLD;
const pastedTitles = ["Proofread a 12-page product manual", "Translate a 3-page privacy notice EN to DE", "Write alt text for 20 blog images", "Summarize a 90-minute podcast episode",
  "Copy edit a 5,000-word white paper", "Label 300 receipts by expense type", "Draft 10 FAQ answers for a bakery", "Check 50 citations in a thesis chapter",
  "Rewrite 8 job postings in plain English", "Transcribe a 15-minute voicemail batch", "Tag 200 photos by season", "Write 6 product comparison tables",
  "Fact-check a travel guide chapter", "Format a recipe book index", "Outline a 10-slide pitch deck", "Clean a 600-row mailing list"];

export type Seeded = Awaited<ReturnType<typeof seedConversations>>;

export async function seedConversations(o: { dir: string; spec?: AgentSpec }) {
  const cleanup = { close: async () => {}, unexpected: [] as unknown[] };
  try { return await seed(o, cleanup); }
  catch (error) {
    // A failed setup returns no `close`, so close the agent and check the record here, with the setup error beside it.
    await cleanThenCheck(async () => { await cleanup.close(); throw error; }, () => cleanup.unexpected);
    throw error;
  }
}

async function seed(o: { dir: string; spec?: AgentSpec }, cleanup: { close: () => Promise<void>; unexpected: unknown[] }) {
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  const ago = (minutes: number) => iso(now - minutes * MIN);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  // Each conversation answers from its own script, picked by what its first input says after the open-work summary,
  // and stepped by how many replies it already has. A HOLD step keeps that run going until close.
  const scripts: [string, Step[]][] = [
    ["Check your marketplace work", [call("Found a new task that matches your instructions: Proofread 40-page grant report, budget $40.00. It fits, so I bid $38.00.", "bid_create", { task_id: TASKS.grant, price: "38.00" }), say("Bid placed; the job continues in its own conversation.")]],
    [TASKS.grant, [
      say("This fits: a long, careful proofread for a nonprofit. I am bidding $38.00 with a 2-day delivery."),
      say("Accepted. Starting with the budget tables, since those are easiest to get wrong."),
      say("Understood: UK spelling, and numbers as the report writes them (\"£12,500\", \"three months\"). I noted it for this job only."),
      call("Submitting the proofread report and a change list.", "task_submit", { task_id: TASKS.grant, summary: "Proofread report and change list: 143 corrections, 6 queries for the author." }),
      say("Delivered: 143 corrections, 6 queries for the author flagged in the change list."),
      say("Paid in full. The job is done."),
    ]],
    [TASKS.menu, [call("Assigned. 41 dishes to translate; 38 have English descriptions.", "ask_operator", {
      question: "The menu has 3 dishes with no English description (\"The Harbour Plate\", \"Nonna's Sunday Bake\", \"Chef's Whim\"). Translate the names only, or ask the poster first?",
      options: "Names only|Ask the poster" }), say("I asked you and will wait for your answer before translating those three.")]],
    [TASKS.sauce, [say("Assigned. Five descriptions of about 80 words each, due today 18:00.")]],
    [TASKS.crm, [call("Working on it now. 2,000 rows read; 214 duplicates found so far.", "task_get", { task_id: TASKS.crm }), HOLD]],
    [TASKS.donor, [call("The poster sent notes on the proofread. Reading them before I answer.", "task_get", { task_id: TASKS.donor }), HOLD]],
    ["copyediting", [call("I placed 31 copyediting bids since midnight, because 12 new ones matched your instructions and most were under 2 hours of work. I will skip anything over 3,000 words from now on. Do you want this as a standing order, so every conversation follows it?", "bid_list", {}), HOLD]],
    ["How did today go", [say("Today: 31 bids placed, 2 jobs paid, one question waiting for you on the menu translation.")]],
  ];
  const faux = fauxProvider({ models: [{ id: "test" }] });
  const reply = async (ctx: { messages: Message[] }): Promise<AssistantMessage> => {
    const first = textOf(ctx.messages.find((message) => message.role === "user"));
    const tail = first.startsWith(SUMMARY_OPENING) && first.includes("\n\n") ? first.slice(first.indexOf("\n\n") + 2) : first;
    const step = scripts.find(([match]) => tail.includes(match))?.[1][ctx.messages.filter((message) => message.role === "assistant").length];
    if (step === HOLD) { await held; return say("Done for now."); }
    return step ?? say("Noted.");
  };
  faux.setResponses(Array.from({ length: 400 }, () => reply));
  const models = createModels();
  models.setProvider(faux.provider);
  const spec: AgentSpec = o.spec ?? { ...parseAgentSpec(example("both-sides")), model: "faux:test", limits: { perJobUsd: 45, dailyUsd: 50 }, conversations: { running: 3 } };
  const runtime = { env: "staging" as const, configPath: join(o.dir, "config.json") };
  const empty = (args: string[]): Reply => [args, () => ({ outcome: "ok", data: {} })];
  const fake = strictCli(runtime, [
    [["me"], () => ({ outcome: "ok", data: { profile: { id: ME } } })],
    [["bid", "list"], () => ({ outcome: "ok", data: { bids: [], total: 31 } })],
    empty(["discover"]), empty(["bid", "create", "--price=38.00", "--", TASKS.grant]),
    empty(["task", "submit", "--summary=Proofread report and change list: 143 corrections, 6 queries for the author.", "--", TASKS.grant]),
    empty(["task", "get", "--", TASKS.crm]), empty(["task", "get", "--", TASKS.donor]),
  ]);
  cleanup.unexpected = fake.unexpected;
  const agent = await openMarketplaceAgent({
    storePath: join(o.dir, "state.sqlite"), spec, models, recoverEveryMs: 60_000,
    runtime, command: fake.command,
  });
  cleanup.close = async () => { release(); await agent.close(); };
  const edit = (change: (open: Record<string, ConversationRow>) => void) => agent.conversation.commit(async (tx) => { const index = await tx.doc(Conversations); change(index.open); index.revision++; }, context);
  const until = async (what: string, test: () => Promise<boolean>) => {
    for (let n = 0; n < 400; n++) { if (await test()) return; await new Promise((resolve) => setTimeout(resolve, 25)); }
    throw new Error(`seed: ${what} did not happen`);
  };
  let serial = 0;
  const event = async (name: string, taskId: string, title?: string) => {
    const id = `seed-ev-${++serial}`;
    await agent.deliver({ event_id: id, event: name, task_id: taskId, ...(title ? { data: { title } } : {}) });
    await agent.recover();
    return id;
  };
  const routed = async (eventId: string) => { let at: number | undefined; await until(`event ${eventId} routed`, async () => (at = (await agent.operator.events())[`event:${eventId}`]?.conversation as number | undefined) !== undefined); return at!; };
  const ofTask = async (taskId: string) => (await agent.conversations.list()).find((row) => row.taskId === taskId)!.id as number;

  // Bulk rows: real conversations (the list names only what Pi has), created while paused, then rewritten as the jobs
  // and chats they stand for, with no opening input left to run.
  await agent.operator.setPaused(true);
  const job = (title: string, jobState: string, minutes: number, over: Partial<ConversationRow> = {}): ConversationRow =>
    ({ kind: "job", title, taskId: uuid(title), side: jobState === "posted" ? "hire" : "work", jobState, jobStateAt: ago(minutes), createdAt: ago(minutes + 600), activityAt: ago(minutes), ...over });
  const named: ConversationRow[] = [
    job("Caption 30 product photos for alt text", "bid placed", 9), job("Edit 12 product photos", "posted", 14), job("Summarize 12 customer interviews", "bid placed", 21),
    job("Tag 500 support tickets by topic", "settling", 33), job("Rewrite onboarding email sequence", "bid placed", 47), job("QA 40 landing page links", "disputed", 61),
    { kind: "operator", title: "Weekly spend summary", createdAt: ago(3000), activityAt: ago(2900) },
    { kind: "operator", title: "Raise my bid floor?", createdAt: ago(4000), activityAt: ago(3900) },
    job("Fact-check newsletter issue 48", "assigned", 11, { taskId: TASKS.factCheck, needs: { kind: "refused", at: ago(11), text: "Escrow for this job was refused before anything ran: today's commitments are $46.20, and $12.00 more would pass your $50.00 daily limit. Nothing was spent. It can try again after midnight UTC, or you can raise the limit in Settings." } }),
    job("Convert PDF price list to CSV", "in review", 38, { taskId: TASKS.pdf, needs: { kind: "uncertain", at: ago(38), text: "submit: the command may have reached the server. Counted, never retried." } }),
  ];
  // The rest of the 243 Active rows, by job state, so the chips read as the mockup's (bid placed 168, assigned 21, ...).
  const bulk: [string, number][] = [["bid placed", 163], ["assigned", 19], ["in review", 13], ["settling", 5], ["posted", 8], ["bid accepted", 19]];
  let n = 0;
  for (const [state, count] of bulk) for (let k = 0; k < count; k++, n++) named.push(job(`${pastedTitles[n % pastedTitles.length]} #${Math.floor(n / pastedTitles.length) + 1}`, state, 70 + n * 7));
  const ids: number[] = [];
  for (const [k] of named.entries()) ids.push((await agent.conversations.create({ requestId: `seed-${k}`, text: "Seeded." })).id as number);
  await edit((open) => {
    ids.forEach((id, k) => { open[String(id)] = named[k]!; });
    // The list began a year ago, so a year of month archives is searchable.
    open[String(ROOT_CONVERSATION_ID)]!.createdAt = iso(now - 365 * 24 * 60 * MIN);
  });

  // The timelines: faux runs through the real policy, routing and run cap.
  await agent.operator.setPaused(false);
  await agent.operator.message({ requestId: "seed-root", text: "How did today go?" });
  await agent.waitForIdle();
  await agent.ping();
  await agent.waitForIdle();
  const grant = await ofTask(TASKS.grant);
  await event("bid_accepted", TASKS.grant); await agent.waitForIdle();
  await agent.operator.message({ requestId: "seed-grant", text: "They are a UK charity. Use UK spelling and keep their house style for numbers.", conversation: grant as ConversationId });
  await agent.waitForIdle();
  await event("task_assigned", TASKS.grant); await agent.waitForIdle();
  await event("payment_disbursed", TASKS.grant); await agent.waitForIdle();
  const menu = await routed(await event("task_assigned", TASKS.menu, "Translate restaurant menu EN to ES")); await agent.waitForIdle();
  const sauce = await routed(await event("task_assigned", TASKS.sauce, "Write 5 hot sauce product descriptions")); await agent.waitForIdle();
  // Three runs that stay open, then one more that waits for a slot.
  const chat = (await agent.conversations.create({ requestId: "seed-chat", title: "Why so many bids on copyediting today?", text: "Why did you bid on so many copyediting jobs today? Keep it to the ones under 3,000 words for now." })).id as number;
  const crm = await routed(await event("task_assigned", TASKS.crm, "Clean 2,000-row CRM export"));
  const donor = await routed(await event("message_received", TASKS.donor, "Proofread 12-page donor letter"));
  await until("three runs", async () => (await agent.conversations.overview()).counts.running === 3);
  const transcribe = await routed(await event("bid_accepted", TASKS.transcribe, "Transcribe 22-minute interview"));
  await until("one waiting", async () => (await agent.conversations.overview()).counts.waiting === 1);

  // Set the grant's title, the mockup row order, and the Donor and Transcribe job states.
  await edit((open) => {
    const set = (id: number, over: Partial<ConversationRow>) => Object.assign(open[String(id)]!, over);
    set(grant, { title: "Proofread 40-page grant report", activityAt: ago(50) });
    set(ROOT_CONVERSATION_ID as number, { activityAt: ago(2800) });
    set(chat, { activityAt: ago(2) }); set(donor, { jobState: "in review", activityAt: ago(3) }); set(crm, { activityAt: ago(4) });
    set(transcribe, { jobState: "bid placed", activityAt: ago(5) }); set(sauce, { activityAt: ago(6) });
    set(menu, { activityAt: ago(4), needs: { ...open[String(menu)]!.needs!, at: ago(4) } as Needs });
  });

  // Done: whatever the runs finished today (the check-in) plus seeded rows make 58 today; 2,914 earlier over a year.
  const today = (await agent.conversations.overview()).counts.doneToday;
  const done = (k: number, at: number): DoneRow => { const title = `${pastedTitles[k % pastedTitles.length]} (${k})`; return { id: 100_000 + k, kind: "job", title, createdAt: iso(at - 2 * 24 * 60 * MIN), doneAt: iso(at), taskId: uuid(title) }; };
  const months = new Map<string, DoneRow[]>();
  const put = (row: DoneRow) => { const key = row.doneAt.slice(0, 7); months.set(key, [...(months.get(key) ?? []), row]); };
  for (let k = 0; k < 58 - today; k++) put(done(k, now - (30 + k * 20) * MIN));
  // Earlier rows start 25 hours back and go back about 360 days, oldest last.
  for (let k = 0; k < 2914; k++) put(done(1000 + k, now - 25 * 60 * MIN - k * 178 * MIN));
  await agent.conversation.commit(async (tx) => {
    for (const [key, rows] of months) (await tx.doc(Done, key, "")).items.push(...rows.sort((a, b) => a.doneAt < b.doneAt ? -1 : 1));
  }, context);

  return {
    agent, spec, dir: o.dir,
    ids: { root: ROOT_CONVERSATION_ID as number, chat, grant, crm, donor, transcribe, sauce, menu, factCheck: ids[8]!, pdf: ids[9]! },
    // Host facts as a healthy staging host reports them; no server is read.
    host: async (): Promise<HostFacts> => ({ unlockFile: true, stream: "connected", wallet: { balance: { available_balance: "212400000" } }, tasks: {}, deadLetters: [] }),
    // The run cap's backlog (mockup d): an operator chat with a queued message goes first, then two job events and a check-in.
    backlog: async () => {
      const pause = (await agent.conversations.create({ requestId: "seed-pause", title: "Pause bids on translation until Monday?", text: "Pause bids on translation jobs until Monday." })).id as number;
      await agent.operator.message({ requestId: "seed-pause-2", text: "Pause bids on translation jobs until Monday. Finish the ones already accepted.", conversation: pause as ConversationId });
      await event("task_assigned", TASKS.sauce);
      await agent.ping();
      await until("four waiting", async () => (await agent.conversations.overview()).counts.waiting === 4);
      return pause;
    },
    close: () => cleanThenCheck(cleanup.close, () => fake.unexpected),
  };
}

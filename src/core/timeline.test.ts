import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it } from "vitest";
import { consoleProjection } from "../console-projection.js";
import { foldPolls } from "../console-polling.js";
import { buildTimeline } from "./timeline.js";

const task = "11111111-1111-4111-8111-111111111111";
const user = (content: string, timestamp: number): Message => ({ role: "user", content, timestamp });
const result = (toolCallId: string, toolName: string, text: string): ToolResultMessage => ({ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError: false, timestamp: 0 });

// foo's first development run, then an operator message that posts, then a worker's message.
const transcript: Message[] = [
  user("Check your marketplace work in your poster role and pursue your current goals: get small jobs done fast at a fair price.", 1000),
  fauxAssistantMessage([fauxText("I'll check my current state first."), fauxToolCall("me", {}, { id: "c1" }), fauxToolCall("wallet_balance", {}, { id: "c2" })], { stopReason: "toolUse" }),
  result("c1", "me", '{"profile":{"id":"33333333-3333-4333-8333-333333333333"}}'),
  result("c2", "wallet_balance", '{"balance":{"available_balance":"0x0"}}'),
  fauxAssistantMessage([fauxToolCall("task_list", { kind: "poster" }, { id: "c3" }), fauxToolCall("task_list", { kind: "posted" }, { id: "c4" })], { stopReason: "toolUse" }),
  result("c3", "task_list", '{"error":"Command failed: invalid value \'poster\' for \'--kind <KIND>\'"}'),
  result("c4", "task_list", '{"kind":"posted","tasks":[]}'),
  fauxAssistantMessage("Wallet unfunded, so I can't post until it's funded."),
  user("Message from your operator:\nThe wallet is funded now. Post one job under $15.", 2000),
  fauxAssistantMessage([fauxToolCall("post_task", { title: "Edit a page", description: "Copy edit it.", budget: "15.00", pickup_deadline_hours: 24 }, { id: "c5" })], { stopReason: "toolUse" }),
  result("c5", "post_task", JSON.stringify({ task: { id: task, status: "open" } })),
  fauxAssistantMessage("Posted it."),
  user(`Marketplace event:\n${JSON.stringify({ event_id: "e1", event: "message_received", task_id: task })}`, 3000),
  fauxAssistantMessage([fauxToolCall("message_send", { task_id: task, content: "About 1,500 words." }, { id: "c6" })], { stopReason: "toolUse" }),
  result("c6", "message_send", '{"uncertain":"timed out"}'),
  fauxAssistantMessage("Answered."),
];

it("marks only a successful final model reply as a completed turn", () => {
  for (const stopReason of ["stop", "toolUse", "length", "error", "aborted"] as const) {
    const messages: Message[] = [user("Check your marketplace work", 1000), fauxAssistantMessage("Checked.", { stopReason })];
    expect(buildTimeline(messages)[0].complete).toBe(stopReason === "stop");
    expect(buildTimeline([...messages, fauxAssistantMessage([], { stopReason: "toolUse" })])[0].complete).toBe(false);
  }
  expect(buildTimeline([user("Check your marketplace work", 1000)])[0].complete).toBe(false);
});

it("allows comparison only for an unambiguous successful single-text result", () => {
  const check = (content: ToolResultMessage["content"], isError = false) => buildTimeline([
    user("Check your marketplace work", 1000),
    fauxAssistantMessage([fauxToolCall("task_list", {}, { id: "read" })], { stopReason: "toolUse" }),
    { ...result("read", "task_list", ""), content, isError },
    fauxAssistantMessage("No changes."),
  ])[0].replies[0].calls[0];
  expect(check([{ type: "text", text: '{"tasks":[]}' }]).comparable).toBe(true);
  expect(check([{ type: "text", text: '{"tasks":[]}' }, { type: "text", text: "[warn] Output truncated" }]).comparable).toBe(false);
  expect(check([{ type: "text", text: '{"tasks":[]}' }], true).comparable).toBe(false);
  expect(check([{ type: "text", text: '{"error":"refused"}' }]).comparable).toBe(false);
});

it("README Timeline: never folds identical incomplete wallet polls", () => {
  const history = (freeNowUsd: string) => buildTimeline([1000, 2000].flatMap((at) => [
    user("Check your marketplace work", at),
    fauxAssistantMessage([fauxToolCall("wallet_balance", {}, { id: `read-${at}` })], { stopReason: "toolUse" }),
    result(`read-${at}`, "wallet_balance", JSON.stringify({ balance: { available_balance: "0x989680" }, planning: { freeNowUsd } })),
    fauxAssistantMessage("Checked the wallet."),
  ]));
  expect(foldPolls(history("10")).map((row) => row.kind)).toEqual(["turn", "unchanged"]);
  const incomplete = history("unknown");
  expect(foldPolls(incomplete).map((row) => row.kind)).toEqual(["turn", "turn"]);
  expect(incomplete[0].replies[0].calls[0]).toMatchObject({ outcome: "ok", result: expect.stringContaining("0x989680") });
});

it("groups a transcript into turns by what started them, with each reply's tool calls and tasks", () => {
  const turns = buildTimeline(transcript);
  expect(turns.map((turn) => [turn.kind, turn.at])).toEqual([["poll", 1000], ["operator", 2000], ["event", 3000]]);
  expect(turns[1].text).toBe("The wallet is funded now. Post one job under $15.");
  expect(turns[2].event).toEqual({ event_id: "e1", event: "message_received", task_id: task });

  const [checked, listed, reported] = turns[0].replies;
  expect(checked.text).toBe("I'll check my current state first.");
  expect(checked.calls.map((call) => [call.name, call.outcome])).toEqual([["me", "ok"], ["wallet_balance", "ok"]]);
  expect(listed.text).toBe("");
  expect(listed.calls.map((call) => [call.name, call.outcome])).toEqual([["task_list", "failed"], ["task_list", "ok"]]);
  expect(listed.calls[0].error).toContain("invalid value 'poster'");
  expect(reported).toMatchObject({ text: "Wallet unfunded, so I can't post until it's funded.", calls: [], tasks: [] });

  expect(turns[1].replies[0].tasks).toEqual([{ id: task, via: "post_task" }]);
  expect(turns[2].replies[0].tasks).toEqual([{ id: task, via: "message_send" }]);
  expect(turns[2].replies[0].calls[0].outcome).toBe("uncertain");
});

it("docs/payout-approval-posted: one reply that reads and repairs shows one card and one Posted entry", () => {
  const tool = "escrow_payout_approval";
  const body = { action: "payout_approval_recorded" };
  const id = "4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b";
  for (const spelling of [id, id.toUpperCase()]) {
    const messages = [user("Check the task, then act.", 1),
      fauxAssistantMessage([fauxToolCall("task_get", { task_id: id }, { id: "read" }), fauxToolCall(tool, { task_id: spelling }, { id: "act" })], { stopReason: "toolUse" }),
      result("read", "task_get", JSON.stringify({ task: { id } })), result("act", tool, JSON.stringify(body)),
      fauxAssistantMessage([fauxToolCall(tool, { task_id: id }, { id: "again" })], { stopReason: "toolUse" }), result("again", tool, JSON.stringify(body)),
    ];
    const before = structuredClone(messages);
    const timeline = buildTimeline(messages);
    const ref = { id, via: tool };
    expect(timeline[0].replies[0].tasks).toEqual([{ id, via: "task_get" }]);
    expect(consoleProjection().taskGroups({ timeline })).toEqual({ POSTED: [ref], BIDDING: [], "WORKING ON": [] });
    expect(messages).toEqual(before);
  }
});

it("keeps opaque turn IDs stable as replies arrive, the transcript window shifts and stored messages reload", () => {
  const input = user("Message from your operator:\nprivate navigation input /?#", 2000);
  const messages: Message[] = [user("Earlier input", 1000), fauxAssistantMessage("Earlier reply"), input];
  const id = buildTimeline(messages)[1].id;
  expect(id).toMatch(/^[a-f0-9]{64}$/);
  expect(id).toBe("87e4e674615983446a1a0d230e2048211ad4579ff63e094c33ba4cad4c0aa319");
  expect(id).not.toContain("private navigation input");

  messages.push(fauxAssistantMessage([fauxToolCall("me", {}, { id: "stable-call" })], { stopReason: "toolUse" }));
  expect(buildTimeline(messages)[1].id).toBe(id);
  messages.push(result("stable-call", "me", '{"profile":{}}'), fauxAssistantMessage("Finished"));
  expect(buildTimeline(messages)[1].id).toBe(id);
  expect(buildTimeline(messages.slice(2))[0].id).toBe(id);
  expect(buildTimeline(structuredClone(messages))[1].id).toBe(id);
  expect(buildTimeline([input])[0].id).toBe(id);
});

it("uses the originating timestamp and full input, preserving duplicate identities rather than adding an index", () => {
  const input = "Message from your operator:\nSame display text";
  const turns = buildTimeline([
    user(input, 1000),
    user(input, 2000),
    user(`${input}!`, 1000),
    user("Same display text", 1000),
    user(input, 1000),
  ]);
  expect(new Set(turns.slice(0, 4).map((turn) => turn.id)).size).toBe(4);
  expect(turns[0].text).toBe(turns[3].text);
  expect(turns[4].id).toBe(turns[0].id);
});

it("includes non-text content in the identity even when the displayed text is unchanged", () => {
  const turns = buildTimeline([
    { role: "user", timestamp: 1000, content: [{ type: "text", text: "Look at this" }, { type: "image", mimeType: "image/png", data: "aW1hZ2Ux" }] },
    { role: "user", timestamp: 1000, content: [{ type: "text", text: "Look at this" }, { type: "image", mimeType: "image/png", data: "aW1hZ2Uy" }] },
  ]);
  expect(turns[0].text).toBe(turns[1].text);
  expect(turns[0].id).not.toBe(turns[1].id);
  for (const turn of turns) {
    expect(turn.id).toMatch(/^[a-f0-9]{64}$/);
    expect(turn.id).not.toContain("Look at this");
    expect(turn.id).not.toContain("aW1hZ2U");
  }
});

it("shows a skipped repeat of an uncertain write as uncertain, while a skipped repeat of a done write stays ok", () => {
  const turns = buildTimeline([
    user("Check your marketplace work", 1000),
    fauxAssistantMessage([
      fauxToolCall("post_task", { title: "Edit a page" }, { id: "c1" }),
      fauxToolCall("post_task", { title: "Edit another page" }, { id: "c2" }),
    ], { stopReason: "toolUse" }),
    result("c1", "post_task", JSON.stringify({ skipped: "outcome unknown; read the current state", at: "2026-10-13T12:00:00.000Z" })),
    result("c2", "post_task", JSON.stringify({ skipped: "already done", at: "2026-10-13T12:00:00.000Z" })),
  ]);
  const [unknown, done] = turns[0].replies[0].calls;
  expect(unknown.outcome).toBe("uncertain");
  expect(unknown.error).toBe("outcome unknown; read the current state");
  expect(done.outcome).toBe("ok");
  expect(done.error).toBeUndefined();
});

it("parses the tool's JSON when the stored result carries a second diagnostics text part", () => {
  const body = JSON.stringify({ task: { id: task, status: "open" } });
  const stored: ToolResultMessage = {
    role: "toolResult", toolCallId: "c1", toolName: "post_task", isError: false, timestamp: 0,
    content: [{ type: "text", text: body }, { type: "text", text: "[warn] Output truncated to its beginning: 0 lines, 4 bytes dropped" }],
  };
  const turns = buildTimeline([
    user("Message from your operator:\nPost it.", 1000),
    fauxAssistantMessage([fauxToolCall("post_task", { title: "Edit a page" }, { id: "c1" })], { stopReason: "toolUse" }),
    stored,
  ]);
  const call = turns[0].replies[0].calls[0];
  expect(call.outcome).toBe("ok");
  expect(call.result).toBe(body);
  expect(turns[0].replies[0].tasks).toEqual([{ id: task, via: "post_task" }]);
});

it("keeps a refused or failed write's note with its next step beside the error", () => {
  const next = "Nothing was sent. Fix the error, then call escrow_refund with attempt 1.";
  const calls = buildTimeline([
    user("Check your marketplace work", 1000),
    fauxAssistantMessage([fauxToolCall("escrow_refund", { task_id: task, attempt: 1 }, { id: "f" })], { stopReason: "toolUse" }),
    result("f", "escrow_refund", JSON.stringify({ failed: "keystore: locked", note: next })),
  ])[0]!.replies[0]!.calls;
  expect(calls).toMatchObject([{ outcome: "failed", error: "keystore: locked", note: next }]);
});

it("gh#283: a read and a successful refund in one reply give one task card under Posted", () => {
  const timeline = buildTimeline([
    user("Check the cancelled task.", 1),
    fauxAssistantMessage([fauxToolCall("task_get", { task_id: task }, { id: "r1" }), fauxToolCall("escrow_refund", { task_id: task, attempt: 1 }, { id: "r2" })], { stopReason: "toolUse" }),
    result("r1", "task_get", JSON.stringify({ task: { id: task } })),
    result("r2", "escrow_refund", JSON.stringify({ action: "refund_submitted" })),
  ]);
  expect(timeline[0].replies[0].tasks).toHaveLength(1);
  expect(consoleProjection().taskGroups({ timeline }).POSTED.map(({ id }) => id)).toEqual([task]);
});

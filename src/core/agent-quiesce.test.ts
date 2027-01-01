import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { expect, it, vi } from "vitest";
import { openAgentKit, type Reply } from "../../test/agent-kit.js";

vi.setConfig({ testTimeout: 30_000 });

function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}
const event = { event_id: "11111111-1111-4111-8111-111111111111", event: "task_created", task_id: "22222222-2222-4222-8222-222222222222" };
const claim = (answer: Reply[1]): Reply => [["task", "claim", "--", event.task_id], answer];

it("holds new scheduling while a write finishes, keeps durable admission and the owner's latest pause", async (test) => {
  const writing = gate();
  const dispatched = vi.fn();
  const { agent, faux } = await openAgentKit(test, { replies: [claim(async () => { dispatched(); await writing.promise; return { outcome: "ok" }; })] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("task_claim", { task_id: event.task_id })], { stopReason: "toolUse" }),
    fauxAssistantMessage("Claim finished."), fauxAssistantMessage("Received new work."),
  ]);
  let releaseHold: (() => Promise<void>) | undefined;
  try {
    await agent.ping();
    await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(1));
    let idle = false;
    const held = agent.quiesce(new AbortController().signal).then((release) => { idle = true; releaseHold = release; });
    await agent.deliver(event);
    await agent.operator.message({ requestId: "while-waiting", text: "Check my next job." });
    await agent.operator.setPaused(true);
    await agent.ping();
    expect(idle).toBe(false);
    expect((await agent.operator.events())[`event:${event.event_id}`]?.kind).toBe("admitted");
    writing.release();
    await held;
    expect(Object.values((await agent.status()).actions).map(({ status }) => status)).toEqual(["done"]);
    expect(faux.state.callCount).toBe(2);
    expect((await agent.operator.queued()).map(({ requestId }) => requestId)).toEqual(["while-waiting"]);
    await releaseHold?.();
    expect((await agent.operator.state()).paused).toBe(true);
    expect((await agent.operator.events())[`event:${event.event_id}`]?.kind).toBe("admitted");
    await agent.operator.setPaused(false);
    await agent.waitForIdle();
    expect(faux.state.callCount).toBeGreaterThan(2);
    expect(dispatched).toHaveBeenCalledTimes(1);
  } finally { writing.release(); await releaseHold?.(); }
});

it("cancels a wait without aborting the current model run or leaving scheduling held", async (test) => {
  const model = gate();
  const { agent, faux } = await openAgentKit(test);
  faux.setResponses([async () => { await model.promise; return fauxAssistantMessage("Current run finished."); }, fauxAssistantMessage("Next run finished.")]);
  const cancel = new AbortController();
  try {
    await agent.ping();
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    const held = agent.quiesce(cancel.signal);
    await agent.deliver(event);
    cancel.abort();
    await expect(held).rejects.toThrow();
    model.release();
    await agent.waitForIdle();
    await agent.recover();
    await agent.waitForIdle();
    expect(faux.state.callCount).toBeGreaterThanOrEqual(2);
    expect((await agent.operator.state()).paused).toBe(false);
  } finally { model.release(); }
});

it("opens a recovered event dormant until its new registry is committed and explicitly released", async (test) => {
  const old = await openAgentKit(test, { startHeld: true });
  await old.agent.deliver(event);
  await old.agent.close();
  const faux = fauxProvider({ models: [{ id: "test" }] });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("task_claim", { task_id: event.task_id })], { stopReason: "toolUse" }), fauxAssistantMessage("Completed after commit.")]);
  const writes = vi.fn();
  const { agent: replacement } = await openAgentKit(test, { dir: old.dir, faux, startHeld: true, replies: [claim(() => { writes(); return { outcome: "ok" }; })] });
  await replacement.ping();
  await replacement.recover();
  expect(faux.state.callCount).toBe(0);
  expect(writes).not.toHaveBeenCalled();
  expect((await replacement.operator.events())[`event:${event.event_id}`]?.kind).toBe("admitted");
  await replacement.releaseInitialHold();
  await replacement.waitForIdle();
  await replacement.releaseInitialHold();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(Object.values((await replacement.status()).actions).map(({ status }) => status)).toEqual(["done"]);
});

it("changeNote writes during a running turn without waiting, and writes nothing when cancelled or not ready", async (test) => {
  const model = gate();
  const { agent, faux } = await openAgentKit(test);
  faux.setResponses([async () => { await model.promise; return fauxAssistantMessage("Done."); }]);
  try {
    await agent.ping();
    await vi.waitFor(() => expect(faux.state.callCount).toBe(1));
    const order: string[] = [];
    expect(await agent.operator.changeNote(null, "Use US spelling.", { signal: new AbortController().signal, ready: () => { order.push("ready"); return true; } })).toBe("done");
    expect(order).toEqual(["ready"]);
    // The turn is still running: the write did not wait for it.
    expect(faux.state.callCount).toBe(1);
    expect((await agent.status()).memory).toEqual(["Use US spelling."]);
    model.release();
    expect(await agent.operator.changeNote(null, "Never written.", { signal: new AbortController().signal, ready: () => false })).toBe("not ready");
    const cancel = new AbortController();
    cancel.abort();
    await expect(agent.operator.changeNote(null, "Never written.", { signal: cancel.signal })).rejects.toThrow();
    expect((await agent.status()).memory).toEqual(["Use US spelling."]);
  } finally { model.release(); }
});

it("changeNote checks cancellation and readiness after the document read, not before it", async (test) => {
  const { agent } = await openAgentKit(test);
  const commit = agent.conversation.commit.bind(agent.conversation);
  for (const [name, cancelled] of [["cancelled", true], ["not ready", false]] as const) {
    const reading = gate();
    const entered = gate();
    vi.spyOn(agent.conversation, "commit").mockImplementationOnce(((work: (tx: object) => Promise<unknown>, ctx: never) => commit(async (tx) => work(new Proxy(tx, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (key !== "doc" || typeof value !== "function") return value;
        return async (...args: unknown[]) => { entered.release(); await reading.promise; return value.apply(target, args); };
      },
    })), ctx)) as never);
    const cancel = new AbortController();
    let stillReady = true;
    const outcome = agent.operator.changeNote(null, `Never written (${name}).`, { signal: cancel.signal, ready: () => stillReady }).then((result) => result, (error: unknown) => error);
    await entered.promise;
    if (cancelled) cancel.abort(); else stillReady = false;
    reading.release();
    const result = await outcome;
    expect(cancelled ? result instanceof Error : result).toBe(cancelled ? true : "not ready");
    expect((await agent.status()).memory).toEqual([]);
  }
});

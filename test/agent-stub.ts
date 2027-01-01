import { initialOperator } from "../src/core/operator.js";
import type { AgentHandle } from "../src/agent-slot.js";
import type { CapabilityView } from "../src/capability-types.js";
import type { ConsoleOptions } from "../src/console.js";
import type { ConversationControls, ListRow } from "../src/core/conversations.js";

// Conversation controls for an agent that has only its earlier conversation (ID 1) and changes nothing.
export function stubConversations(over: Partial<ConversationControls> = {}): ConversationControls {
  const root: ListRow = { id: 1, kind: "operator", title: "Earlier conversation", state: "idle", createdAt: "2026-10-13T00:00:00Z", activityAt: "2026-10-13T00:00:00Z" };
  const counts = { needs: 0, active: 1, doneToday: 0 };
  return {
    list: async () => [], open: async () => undefined, create: async () => { throw new Error("stub creates no conversation"); },
    archive: async () => "not_found", answer: async () => "not_found", clear: async () => "not_found", ofAction: async () => undefined,
    find: async (id) => id === 1 ? root : undefined,
    page: async ({ section }) => ({ rows: section === "active" ? [root] : [], counts: { ...counts, doneEarlier: 0 }, byState: { chats: 1 } }),
    overview: async (o) => ({ ...(o?.find === 1 ? { found: root } : {}), revision: 1, default: 1, counts: { ...counts, running: 0, waiting: 0 }, byState: { chats: 1 }, needs: [], slots: { limit: 3, running: [] }, line: { total: 0, rows: [] } }),
    ...over,
  };
}

// A complete AgentHandle. Override only what a test observes.
export function stubAgent(over: Partial<AgentHandle> = {}): AgentHandle {
  return {
    closed: new Promise(() => {}),
    deliver: async () => {},
    ping: async () => {},
    close: async () => {},
    quiesce: async () => async () => {},
    releaseInitialHold: async () => {},
    capabilityConnections: () => [],
    status: async () => ({ identity: { env: "local", agentId: "33333333-3333-4333-8333-333333333333" }, actions: {}, spend: {}, memory: [], memoryRevision: 0 }),
    transcript: async () => [],
    changes: () => () => {},
    conversations: stubConversations(),
    operator: {
      state: async () => initialOperator(), events: async () => ({}), queued: async () => [], steer: async () => "not_found", withdraw: async () => "not_found",
      setFrozen: async () => {}, setPaused: async () => {}, message: async () => {}, addOrder: async () => {}, removeOrder: async () => "done" as const, replaceOrder: async () => "done" as const, changeNote: async () => "done" as const, markChecked: async () => {}, retryEvent: async () => {},
    },
    ...over,
  };
}

export interface CapabilityCall { agent: string; action: string; body: Record<string, unknown>; shown: string }

export function stubCapabilities(
  views: Record<string, CapabilityView>,
  act: (call: CapabilityCall, view: CapabilityView) => void | Promise<void> = ({ action }) => { throw new Error("unexpected capability command " + action); },
) {
  const calls: CapabilityCall[] = [];
  const capabilities: NonNullable<ConsoleOptions["capabilities"]> = (agent) => {
    const view = views[agent];
    return view && {
      view: async () => view,
      command: async (action, body) => {
        const call = { agent, action, body: body as Record<string, unknown>, shown: view.revision };
        calls.push(call);
        await act(call, view);
        return view;
      },
    };
  };
  return { calls, capabilities };
}

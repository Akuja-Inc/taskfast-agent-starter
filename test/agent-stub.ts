import { initialOperator } from "../src/core/operator.js";
import type { AgentHandle } from "../src/agent-slot.js";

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
    operator: {
      state: async () => initialOperator(), events: async () => ({}), queued: async () => [], steer: async () => "not_found", withdraw: async () => "not_found",
      setFrozen: async () => {}, setPaused: async () => {}, message: async () => {}, addOrder: async () => {}, removeOrder: async () => "done" as const, replaceOrder: async () => "done" as const, changeNote: async () => "done" as const, markChecked: async () => {}, retryEvent: async () => {},
    },
    ...over,
  };
}

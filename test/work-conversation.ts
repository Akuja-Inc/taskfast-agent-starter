import type { ConversationId } from "@earendil-works/pi-durable";
import type { MarketplaceAgent } from "../src/core/agent.js";

// Check-ins and events run in conversations the kit opens after the root (id 1), and ids are shared with other records,
// so find the lowest existing id above `after`. A finished one leaves the list but stays openable.
export async function workId(agent: MarketplaceAgent, after = 1): Promise<ConversationId> {
  for (let id = after + 1; id < 80; id++) {
    const found = await agent.conversations.open(id as ConversationId);
    if (found) return found.id;
  }
  throw new Error("no conversation ran the work");
}

// The newest `limit` messages of the conversation the check-in or event ran in.
export async function workTranscript(agent: MarketplaceAgent, limit = 100, after = 1) {
  return agent.transcript(limit, await workId(agent, after));
}

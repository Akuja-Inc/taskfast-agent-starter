import type { AgentRosterEntry } from "../src/console-lifecycle.js";

export const roster = (...agents: AgentRosterEntry[]) => ({ env: "local" as const, agents });

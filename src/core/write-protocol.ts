import { exactCommand, type CliResult } from "./cli.js";
import type { HeldFact } from "./conversation-list.js";
import type { Action } from "./money.js";
import type { Json } from "./types.js";

export type Funding = NonNullable<Action["funding"]>;
export type Actions = Record<string, Action>;
export type Change = { done?: boolean; held?: HeldFact };

export const skipped = (prior: Action) => ({ skipped: prior.status === "done" ? "already done" : "outcome unknown; read the current state", at: prior.at });

export type ProtocolCall = {
  input: Readonly<Record<string, unknown>>;
  now(): Date;
  read(args: string[]): Promise<CliResult>;
};

export type Check = {
  proof?: "funded" | "unsent";
  funding?: Funding;
  held?: HeldFact;
  others?(actions: Actions): Record<string, Change>;
  reply?(action: Action): Json;
};

export type WriteProtocol = {
  before(prior: Action | undefined, actions: () => Actions): Promise<Check | undefined>;
  reserved(prior: Action | undefined, actions: () => Actions): Funding | Pick<Action, "unresolved"> | { refused: string };
  settled(funding: Funding | undefined, result: CliResult, actions: () => Actions): Pick<Action, "funding" | "unresolved" | "reusable"> & { held?: HeldFact; others?: Record<string, Change> };
  reply(result: CliResult, body: Json, action: Action, actions: () => Actions): Json;
};

const PROOF_READS = new Set(["task bids", "task get", "cast rpc"]);

export function proofRead(read: ProtocolCall["read"]): ProtocolCall["read"] {
  return async (args) => {
    const command = exactCommand(args);
    const end = args.indexOf("--");
    const dryRun = args.slice(0, end < 0 ? args.length : end).includes("--dry-run");
    const proof = command === "escrow sign" || command === "escrow refund" ? dryRun : command !== undefined && PROOF_READS.has(command);
    if (!proof) throw new Error(`a write protocol cannot send ${command ?? "an unknown command"}`);
    return read(args);
  };
}

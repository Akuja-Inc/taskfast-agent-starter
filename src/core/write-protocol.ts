import { exactCommand, type CliResult } from "./cli.js";
import type { HeldFact } from "./conversation-list.js";
import type { Action } from "./money.js";
import type { Json } from "./types.js";

export type Funding = NonNullable<Action["funding"]>;

export type ProtocolCall = {
  input: Readonly<Record<string, unknown>>;
  now(): Date;
  read(args: string[]): Promise<CliResult>;
};

export type Check = {
  proof?: "funded" | "unsent";
  funding?: Funding;
  held?: HeldFact;
  reply?(action: Action): Json;
};

export type WriteProtocol = {
  before(prior: Action | undefined): Promise<Check | undefined>;
  reserved(prior: Action | undefined): Funding;
  settled(funding: Funding | undefined, result: CliResult): { funding?: Funding; held?: HeldFact };
  reply(result: CliResult, body: Json, action: Action): Json;
};

const PROOF_READS = new Set(["task bids", "task get"]);

export function proofRead(read: ProtocolCall["read"]): ProtocolCall["read"] {
  return async (args) => {
    const command = exactCommand(args);
    const end = args.indexOf("--");
    const dryRun = args.slice(0, end < 0 ? args.length : end).includes("--dry-run");
    const proof = command === "escrow sign" ? dryRun : command !== undefined && PROOF_READS.has(command);
    if (!proof) throw new Error(`a write protocol cannot send ${command ?? "an unknown command"}`);
    return read(args);
  };
}

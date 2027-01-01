import type { ConversationId, Tx } from "@earendil-works/pi-durable";
import { exactCommand, type CliResult } from "./cli.js";
import type { HeldFact } from "./conversation-list.js";
import type { Action, Ledger } from "./money.js";
import type { NeedsLedger } from "./needs-you.js";
import { TOOLS } from "./tools.js";
import type { Json } from "./types.js";

export type LaneLedger = Ledger & NeedsLedger;

export type ProtocolCall = {
  tool: string;
  input: Record<string, unknown>;
  key: string;
  conversation: ConversationId;
  now(): Date;
  read(args: string[]): Promise<CliResult>;
  actions(): Promise<Readonly<Record<string, Action>>>;
  change<T>(write: (tx: Tx, ledger: LaneLedger) => Promise<T>): Promise<T>;
};

export type WriteProtocol = {
  before(prior: Action | undefined): Promise<Json | undefined>;
  reserved(tx: Tx, ledger: LaneLedger, prior: Action | undefined): Promise<void>;
  settled(tx: Tx, ledger: LaneLedger, result: CliResult): Promise<HeldFact | undefined>;
  reply(result: CliResult, body: Json): Promise<Json>;
};

const READS = new Set(["bid escrow-quote", "cast call", "cast rpc",
  ...Object.values(TOOLS).flatMap((tool) => tool.kind === "read" && tool.command ? [tool.command] : [])]);

export function proofRead(read: ProtocolCall["read"]): ProtocolCall["read"] {
  return async (args) => {
    const command = exactCommand(args);
    const end = args.indexOf("--");
    const dryRun = args.slice(0, end < 0 ? args.length : end).includes("--dry-run");
    if (!command || (!READS.has(command) && !dryRun)) throw new Error(`a write protocol cannot send ${command ?? "an unknown command"}`);
    return read(args);
  };
}

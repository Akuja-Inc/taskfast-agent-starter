import { MAX_TRIES, fundingNote, fundingState, nextCall } from "./funding.js";
import { moneyPreflight, type Action } from "./money.js";
import type { Json } from "./types.js";
import { settlement } from "./wallet.js";
import type { ProtocolCall, WriteProtocol } from "./write-protocol.js";

export function escrowRepeat({ input, now, read }: ProtocolCall): WriteProtocol {
  return {
    // escrow_sign alone may repeat after an unclear outcome, and only on proof (funding.ts). This runs in the
    // write lane, so two conversations cannot both act on one proof.
    async before(prior) {
      if (!prior || !(prior.status === "uncertain" || (prior.status === "failed" && prior.funding))) return;
      const target = { task: (input.task_id as string).toLowerCase(), bid: input.bid_id as string };
      const tries = prior.funding?.tries ?? 1;
      const held = (action: Action) => ({ skipped: "outcome unknown; read the current state", at: action.at, note: fundingNote({ ...action, funding: action.funding ?? { tries: 1 } }, now()) });
      if (now().getTime() < nextCall({ ...prior, funding: prior.funding ?? { tries: 1 } })) return { reply: () => held(prior) };
      // A failed try below the limit already has its proof. Anything else is checked first.
      if (prior.status !== "uncertain" && tries < MAX_TRIES) return;
      const check = fundingState(await read(["escrow", "sign", "--dry-run", "--", target.bid]), target);
      let funded = "funded" in check;
      if ("unreadable" in check) {
        // The server refuses the dry run once it has bound the escrow. The price read also ties the bid to the task.
        const price = await moneyPreflight("bidPrice", input, read);
        const payment = typeof price === "string" ? price : await settlement(read, target.task, BigInt(Math.round(price.amount * 1e6)));
        funded = typeof payment !== "string" && payment.funded;
      }
      if (funded) return { proof: "funded", reply: (action) => ({ skipped: "already done", at: action.at, note: "The escrow for this bid is funded. Nothing was sent by this call." }) };
      const action = { funding: { ...(prior.funding ?? { tries: 1 }) } };
      // Absent: nothing was sent, or the server moved the deadline, which it does only once the old one has
      // passed on chain with the funding key still empty.
      const absent = "openBy" in check && (action.funding.noSend === true || (action.funding.openBy !== undefined && check.openBy > action.funding.openBy));
      if (!absent && "openBy" in check) action.funding.openBy ??= check.openBy;
      action.funding.checkedAt = now().toISOString();
      const stuck = action.funding.tries >= MAX_TRIES;
      return {
        ...(absent ? { proof: "unsent" as const } : {}),
        funding: action.funding,
        ...(stuck ? { held: { task: target.task } } : {}),
        ...(absent && !stuck ? {} : { reply: held }),
      };
    },
    // Counted with the reservation, so a crash cannot lose it. A new try needs its own proof.
    reserved: (prior) => ({ tries: (prior?.funding?.tries ?? 0) + 1 }),
    settled(funding, result) {
      const action = { funding: funding && { ...funding } };
      // A success or a plain refusal ends the funding record; only an unclear or not-sent try keeps it.
      if (action.funding && (result.outcome === "ok" || (result.outcome === "failed" && !result.notSent))) delete action.funding;
      else if (action.funding && (result.noSend || result.notSent)) action.funding.noSend = true;
      const stuck = action.funding !== undefined && action.funding.tries >= MAX_TRIES;
      return { funding: action.funding, ...(result.outcome === "uncertain" || stuck ? { held: { task: input.task_id as string } } : {}) };
    },
    reply: (_result, body, action) => (action.funding ? { ...(body as Record<string, Json>), note: fundingNote(action, now()) } : body),
  };
}

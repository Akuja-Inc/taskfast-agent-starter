# Wallet planning and bid acceptance

`wallet_balance` adds a planning snapshot to the existing balance result. It reads account-scoped posted tasks, scans the bid list for each job awaiting escrow and reads the wallet last. Figures use whole micro-USDC. TaskFast formats the budget and bid prices to the cent before the CLI sees them. The kit does not add a margin or infer the missing precision. `escrow_sign` checks its exact token balance before sending an allowance or funding transaction. Wallet planning measures the Tempo USDC balance returned by the API, not balances on other settlement rails.

The snapshot does not reserve cash. A later marketplace change, another process, or different wallet arrangements can change what the agent can fund. Incomplete pages, unclear payment state and unreadable amounts give `unknown`, never a partial total. See [`WalletBalance`, `TaskSummaryItem`, `BidDetail` and `PaginatedMeta`](../test/fixtures/openapi.yaml) in the vendored CLI contract.

| What the agent reads or does | Poster promise | Policy ledger |
| --- | --- | --- |
| Job waiting for evaluation, submission fee, or bids | Budget | No read changes spend |
| Pending bid on an open job | The job's budget stays | No read changes spend |
| `bid_accept` | Compare price against cash and daily room after other jobs. Refuse before dispatch if the bid or room is unknown, the owner froze spending, or the price will not fit | Reserve the existing key with zero spend, then recheck the freeze and today's limits before dispatch |
| Server accepts the bid and still awaits escrow | Accepted bid price, not the budget and price added together | Acceptance spends zero |
| Escrow refusal before funds move | Still the bid price | Release only the failed escrow reservation |
| Escrow confirmed and job assigned | No longer a promise | Keep escrow spend in the UTC day that dispatched it |
| Uncertain write or interruption | Read current state. Never infer release from silence or time elapsed | Keep recorded spend. Never replay the uncertain key |
| Cancelled, expired, or rejected job | Zero. A reopened job counts its budget again | A refund never credits the ledger |

Repro: `bun run test src/core/money.test.ts src/core/policy.test.ts src/core/wallet-flow.test.ts cloudflare/src/host.test.ts --reporter=json`. The named cases exercise paginated promises, one micro-USDC short of the listed price, owner caps and freeze, UTC rollover, concurrent acceptance, reopen, and the Cloudflare command boundary. They use a fake CLI, fake model, and local stores; they do not establish live funding or settlement.

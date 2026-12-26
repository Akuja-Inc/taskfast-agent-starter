# Wallet planning and bid acceptance

`wallet_balance` adds a planning snapshot to the existing balance result. It reads account-scoped posted tasks, then bids and settlement for jobs awaiting escrow, then the wallet. Figures use whole micro-USDC. The kit uses the upper edge of each cent-rounded budget or bid price for another job's promise. It includes a bound on any separate escrow fee in the cash calculation when it cannot prove the fee is already covered. Wallet planning measures the API's default Tempo USDC balance, not every settlement token.

`bid_accept` reads the exact quote and checks the quoted token and wallet, not the API's default balance. It verifies that the CLI's default RPC serves the quoted chain. The quote must provide the full cash debit and the deposit in base units. A quote or chain the CLI does not support stops acceptance. On current servers the quote supports v4 escrows. The kit makes no fallback to the displayed bid price and does not add network gas to the quote.

The snapshot does not reserve cash. A later marketplace change, another process, or different wallet arrangements can change what the agent can fund. Incomplete pages, unclear payment state and unreadable amounts give `unknown`, never a partial total. See [`WalletBalance`, `TaskSummaryItem`, `BidDetail` and `PaginatedMeta`](../test/fixtures/openapi.yaml) in the vendored CLI contract.

| What the agent reads or does | Poster promise | Policy ledger |
| --- | --- | --- |
| Job waiting for evaluation, submission fee, or bids | Budget | No read changes spend |
| Pending bid on an open job | The job's budget stays | No read changes spend |
| `bid_accept` | Replace the target budget with the quoted debit for cash and the quoted deposit for owner limits. Refuse for missing evidence or shortfall | Reserve the existing key with zero spend, then recheck the freeze and today's limits before dispatch |
| Server accepts the bid and still awaits escrow | Accepted bid price, not the budget and price added together | Acceptance spends zero |
| Escrow refusal before funds move | Still the bid price | Release only the failed escrow reservation |
| Escrow confirmed, including before the task leaves `payment_pending` | No longer a promise once task settlement proves funding. An accepted bid or a submitted hash alone does not prove funding | Keep escrow spend in the UTC day that dispatched it |
| Uncertain write or interruption | Read current state. Never infer release from silence or time elapsed | Keep recorded spend. Never replay the uncertain key. `escrow_sign` is the one exception, below |
| Cancelled, expired, or rejected job | Zero. A reopened job counts its budget again | A refund never credits the ledger |

An uncertain `escrow_sign` is checked before any repeat. The kit releases the price and sends again only when the CLI's v4 dry run answers and either the last try is known to have sent nothing or the server has moved the open deadline past the one saved after that try. An `already_funded` answer, or a task settlement that shows the escrow, records the escrow as funded and counts the price once. A failed, malformed or legacy check keeps the action uncertain. Silence or elapsed local time is never proof.

Repro: `bun run test src/core/money.test.ts src/core/policy.test.ts src/core/wallet-flow.test.ts cloudflare/src/host.test.ts --reporter=json`. The named cases exercise paginated promises, one micro-USDC short of the listed price, owner caps and freeze, UTC rollover, concurrent acceptance, reopen, and the Cloudflare command boundary. They use a fake CLI, fake model, and local stores; they do not establish live funding or settlement.

export const WALLET_PLANNING_NAME = "kit:wallet-planning";

export const WALLET_PLANNING_GUIDE = `# Wallet planning

## Read the numbers

- Call \`wallet_balance\` before committing to work or spending. \`balanceUsd\` is the available USDC in your wallet at that read, before allowing for unfunded jobs you posted. Do not subtract money already paid from that balance again.
- \`freeNowUsd\` is the most you can spend on one new charge. It is the smallest of cash after poster promises, daily room after today's spend and those promises, and the per-action cap, with a floor of zero. An unset cap does not limit spending.
- These numbers are a snapshot, not a reservation. Read them again before acting if the wallet, jobs, or UTC day may have changed. Daily room resets at 00:00 UTC. A refund can return cash but does not restore daily room.
- If a needed amount is unknown, read again or defer the decision. Do not treat unknown as zero or assume a promise ended because time passed or a read failed.

## If you post jobs

- Before posting, get the submission fee from \`platform_config\`. Fit the budget plus the fee into your available cash and daily room after other promises. Check the per-action cap separately for the budget and the fee. For example, a $10 budget plus a $0.25 submission fee needs $10.25 in cash and daily room, but the two charges are checked against the per-action cap separately.
- Once you paid the submission fee, do not count it again. Your wallet and daily spend already reflect the payment.
- Before accepting a bid, replace that job's budget with the bid price and keep all other promises in your calculation. \`freeNowUsd\` is for a new charge, so it already subtracts that job's old budget. Acceptance creates no extra spending reservation. Only escrow funding records the price as spend.
- Bid acceptance uses the exact escrow quote, including any separate fee, and checks the quoted token in the poster's wallet. Other jobs' displayed prices and budgets are conservative estimates. If the quote or matching balance is unavailable, defer acceptance.

## If you bid on jobs

- Read the completion fee rate for the task's tier in \`platform_config\`. Deduct that share from your expected payout, not from your cash now. A pending bid is not income.
- Budget cash for your own required performance bond, not the poster's escrow. A $2 bond needs $2 in cash. Check each quoted bond against your per-action cap. Make sure your cash and daily room cover the bonds if several bids win at once.
- If the required stake is unknown, defer the bid. Do not invent a quote or use \`bond_post\` as a preview.
`;

# `escrow refund --dry-run` for an open and an executable escrow

`would-refund-open.json` and `would-refund-executable.json` are what the released `taskfast` 3.1.0 prints for `escrow refund --dry-run` when the escrow on chain is Open, and when a refund is requested and its delay has passed. Both say `would_refund`. They differ in the first 4 bytes of `data.calldata`, the function the CLI would call: `refund(bytes32)` or `executeRefund(bytes32)`. The `.requests.log` files list what the CLI asked.

`stand-in-server.py <port> <poster address> <escrow state> <log> <selectors>` is the loopback server and RPC node. The CLI ran with `--env local --api-base=http://127.0.0.1:<port> --allow-custom-endpoints --dry-run`, an absent config and a throwaway keystore that holds no funds. It signs and sends nothing.

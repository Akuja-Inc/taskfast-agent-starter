# Wallet quote captures

These JSON envelopes came from an offline source build of TaskFast CLI commit `35cf0d081c97278d225a2c3d38eeab5e5ecf3d3c`. This binary reports `taskfast 4.0.0`; it is not the 4.0.0 release binary. Its SHA-256 was `3ae5347a83f678ad171552147dec1166a6ff3f65b17ebf53976f6bf9c8c46f91`. The capture used `--env local`, an empty home, and a synthetic key. A loopback stand-in checked the method, path, auth and body for each request and refused unmatched calls. Nothing signed or unlocked a wallet.

| Capture | Response supplied by the stand-in |
| --- | --- |
| `posted-terminal-page.json`, `bids-terminal-page.json` | One row, `has_more: false`, `next_cursor: null`, `total_count: 1`. The CLI omits the cursor. |
| `quote-success.json`, `quote-validation-refusal.json` | An exact 8,000,001-unit quote and an HTTP 409 `escrow_quote_unavailable` refusal. |
| `cast-rpc-chain-id.json`, `cast-call-balance-of.json` | An authenticated loopback RPC proxy returns chain ID 42431 and the selected wallet's 10,000,001-unit balance. |

**Pending release re-capture:** all six files and the help and OpenAPI pins need a release refresh when the quote command ships in a released binary. Do not treat this source capture as a CLI minimum version or release validation. The terminal shapes were also reproduced independently with released CLI 3.1.0.

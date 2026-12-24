# Wallet quote captures

These are raw stdout envelopes from the [TaskFast CLI 4.1.0 Linux x86-64 release](https://github.com/Akuja-Inc/taskfast-cli/releases/tag/taskfast-cli-v4.1.0), at commit `3d30dc8ae6399f936cc6e911df771ae1df52a687`. The [capture record](provenance.json) gives the verified archive checksum, binary hash, exit codes, and requests. The capture used `--env local`, an empty home, and a synthetic key. The stand-in bound to an ephemeral loopback port, not port 4000. It checked the method, path, auth and body for each request and rejected unmatched calls. Nothing signed or unlocked a wallet.

| Capture | Response supplied by the stand-in |
| --- | --- |
| `posted-terminal-page.json`, `bids-terminal-page.json` | One row, `has_more: false`, `next_cursor: null`, `total_count: 1`. The CLI omits the cursor. |
| `quote-success.json`, `quote-validation-refusal.json` | An exact 8,000,001-unit quote and an HTTP 409 `escrow_quote_unavailable` refusal. |
| `cast-rpc-chain-id.json`, `cast-call-balance-of.json` | An authenticated loopback RPC proxy returns chain ID 42431 and the selected wallet's 10,000,001-unit balance. |

Refresh these envelopes from the released binary when these commands or their response shapes change. Capture each command's stdout against a loopback stand-in; do not edit the envelopes to match the kit's expectations.

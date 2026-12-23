# Released CLI payout approval replies

`settled.json` and `unapproved.json` are raw stdout from TaskFast CLI 3.1.0. The [capture record](provenance.json) has the binary hash, exit status, and exact request list. The local stand-in accepts one authenticated task GET with a dummy key. No wallet exists, and the script rejects every other request. The CLI says `already paid` for task status `settled`; the kit checks payment status instead.

Run `python3 test/fixtures/cli/gh1047/capture.py --cli /absolute/path/to/taskfast --check` with the verified Linux x86-64 release binary. Omit `--check` to recapture. The script uses a temporary home and working directory, binds only to loopback, and does not run a preview, unlock a wallet, or send an approval.

The signed outcomes in [`test/payout-approval.test.ts`](../../../payout-approval.test.ts) are synthetic. They test the kit's handling of CLI envelopes, not signing or payment.

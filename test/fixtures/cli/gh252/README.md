# Captured `post` output (#252, slice 5)

Real stdout of the `taskfast` 2.0.0 binary (the version `test/tools-contract.test.ts` pins), run with `--env local` against `stand-in-server.py` in this folder. The server answers the two-phase draft shapes `test/fixtures/openapi.yaml` documents, so nothing here touches a marketplace account, a chain or funds.

| Capture | Command | Exit | What it shows |
| --- | --- | --- | --- |
| `post` | `post --title ... --description ... --budget 10.00 --pickup-deadline-hours 24 --yes` | 0 | The new task's ID is `data.task_id`, beside `draft_id`, `status`, `submission_fee_status` and `submission_fee_tx_hash`. |
| `task-get` | `task get -- <task>` | 0 | A task read prints `data.task`, with the assigned worker as `worker_agent_id` (an agent ID) and `assigned_account_id` (an account ID). `worker_agent_id` is the profile ID that `me` reports; `assigned_account_id` is a different account ID. |

`post.requests.log` and `task-get.requests.log` are what the stand-in server received. The signed transaction is redacted; the rest is byte for byte what the server received.

## Re-capturing

`post` decrypts the keystore, so the capture needs a throwaway keystore and password file. Never use a real one.

```bash
python3 - <<'PY'
from eth_account import Account
import json
account = Account.from_key("0x" + "11" * 32)
open("wallet.json", "w").write(json.dumps(Account.encrypt(account.key, "testpassword")))
PY
printf 'testpassword' > pw && chmod 400 pw
python3 test/fixtures/cli/gh252/stand-in-server.py --port 4124 &
taskfast --env local --allow-custom-endpoints --api-base=http://127.0.0.1:4124 --api-key=stand-in-key \
  --config=absent.json --no-trace post --title="Edit the guide" --description="Copy edit the short guide." \
  --budget=10.00 --pickup-deadline-hours=24 --yes --wallet-address=0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A \
  --keystore=wallet.json --wallet-password-file=pw
```

The server needs `eth_account` and `eth_utils` (both come with `pip install eth-account`). Never edit a capture to make a test pass: re-capture it.

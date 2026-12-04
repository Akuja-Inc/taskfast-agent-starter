# Captured bid sample output (gh#3120)
Real stdout of the `taskfast` 2.0.0 binary (x86_64 linux release, sha256-checked), run with `--env local --allow-custom-endpoints` against `stand-in-server.py` in this folder. The stand-in answers the shapes `test/fixtures/openapi.yaml` documents and plays the object store itself, so nothing here touches a marketplace account.
| Capture | Command | Exit | What it shows |
|---|---|---|---|
| `bid-samples` | `bid create --price=40.00 --pitch="I can do this" --portfolio=https://example.com/work --sample=a.png --sample=b.png -- <task>` | 0 | The CLI starts and completes each upload in order, then creates the bid with both sample ids. `bid-samples.requests.log` lists the 7 requests, with the PUT body sizes (12 and 14 bytes). |
## Re-capturing
`a.png` and `b.png` are the 8-byte PNG signature followed by `AAAA` and `BBBBBB`. Start the stand-in, then run the CLI from the folder that holds them, with only `PATH` and `HOME` set:
```bash
python3 test/fixtures/cli/gh3120/stand-in-server.py --port 4125 > bid-samples.requests.log &
taskfast --env local --allow-custom-endpoints --api-base=http://127.0.0.1:4125 --config=./absent.json --no-trace --api-key=test-key bid create --price=40.00 --pitch="I can do this" --portfolio=https://example.com/work --sample=a.png --sample=b.png -- 4b7e9c1a-2f3d-4e5f-8a9b-0c1d2e3f4a5b
```
`test/cli-captures.test.ts` reads both files. Never edit a capture to make a test pass: re-capture it.

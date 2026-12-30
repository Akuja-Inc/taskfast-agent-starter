# Temporary: run the rerun steps from the capture README in CI. Reverted in the next commit.
set -euo pipefail
git fetch -q --unshallow origin
rm -rf /tmp/fee-shots
sed -n '/^```sh$/,/^```$/p' docs/fee-retry-capabilities/README.md | sed '1d;$d' | bash -euo pipefail
for file in /tmp/fee-shots/*.png; do
  echo "SHOT_BEGIN $(basename "$file") $(sha256sum "$file" | cut -d' ' -f1)"
  base64 -w 200 "$file"
  echo "SHOT_END"
done

# Temporary: capture the skill page in CI. Reverted in the next commit.
set -euo pipefail
for pair in before:ebc53a213a443022f8ca07f277ae19cbb840fb11 after:310d97faeff5d77ff6ecff40b30bd9620c0ebb71; do
  label=${pair%%:*}; sha=${pair#*:}
  git fetch -q --depth=1 origin "$sha"
  git worktree add -q --detach "/tmp/rev-$label" "$sha"
  ln -s "$PWD/node_modules" "/tmp/rev-$label/node_modules"
  (cd "/tmp/rev-$label" && bun run build)
  timeout 120 node docs/fee-retry-capabilities/capture.mjs "/tmp/rev-$label" "$label" /tmp/shots
done
for file in /tmp/shots/*.png; do
  echo "SHOT_BEGIN $(basename "$file") $(sha256sum "$file" | cut -d' ' -f1)"
  base64 -w 200 "$file"
  echo "SHOT_END"
done

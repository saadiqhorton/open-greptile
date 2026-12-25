#!/usr/bin/env bash
# Fast checks agents run before finishing. Full browser and Docker checks stay in CI.
set -u

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
cd "$ROOT" || exit 1
logs=$(mktemp -d)
cleanup() {
  node --input-type=module -e 'import { rm } from "node:fs/promises"; await rm(process.argv[1], { recursive: true, force: true });' "$logs" >/dev/null 2>&1 || true
}
trap cleanup EXIT

steps=(
  "bash tools/quality-gate/scripts/check-worktree.sh"
  "npm run check"
  "npm run lint"
  "npx vitest run --maxWorkers=4 --exclude '.claude/**'"
  "npm run build"
)
failed=0
index=0

for step in "${steps[@]}"; do
  printf '\n==> %s\n' "$step"
  log="$logs/step-$index.log"
  index=$((index + 1))
  if bash -c "$step" >"$log" 2>&1; then
    tail -n 8 "$log"
    printf 'PASS: %s\n' "$step"
  else
    status=$?
    tail -n 30 "$log" >&2
    printf 'FAIL: %s (exit %s)\n' "$step" "$status" >&2
    failed=1
  fi
done

exit "$failed"

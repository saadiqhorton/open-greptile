#!/usr/bin/env bash
# Docker compose smoke test (T03).
#
# Builds the image from compose.yaml, starts the worker in demo mode and checks that:
#   1. the dashboard answers on 127.0.0.1:4311 and reports demo mode,
#   2. the container and the worker process run as the `node` user,
#   3. the GitHub App key is mounted at the compose secret path, and the worker's
#      own config resolves to that path and reads the key as `node`.
#
# It uses a throwaway dummy key, a separate compose project and its own volumes,
# and removes them on exit. No real GitHub, Convex or model credentials are needed.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
project="${SMOKE_PROJECT:-open-greptile-smoke}"
secret_path=/run/secrets/github_app_key
url=http://127.0.0.1:4311

work="$(mktemp -d)"
key="$work/github-app.pem"
printf '%s\n' '-----BEGIN PRIVATE KEY-----' "smoke-test-dummy-key-$(date +%s)-$$" '-----END PRIVATE KEY-----' > "$key"
# Compose file secrets are bind mounts that keep host permissions, and the
# container's node user must be able to read the key.
chmod 0644 "$key"

# compose.yaml takes the secret source from GITHUB_PRIVATE_KEY_FILE.
export GITHUB_PRIVATE_KEY_FILE="$key"
compose=(docker compose --project-directory "$root" -p "$project" -f "$root/compose.yaml" -f "$root/scripts/compose.smoke.yaml")

cleanup() {
  local status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then
    echo "--- worker logs ---" >&2
    "${compose[@]}" logs --no-color worker >&2 || true
  fi
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT
# Signals must exit non-zero; the EXIT trap then runs cleanup with that status.
trap 'exit 130' INT
trap 'exit 143' TERM

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

echo "Building the image and starting the worker in demo mode (compose project $project)"
"${compose[@]}" up -d --build worker

# 1. The dashboard answers on 4311.
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "$url/" 2>/dev/null; then break; fi
  sleep 1
done
curl -fsS -o "$work/index.html" "$url/" || fail "dashboard did not answer on $url"
grep -qi '<html' "$work/index.html" || fail "dashboard at $url did not serve HTML"
pass "dashboard answers on $url"

history="$(curl -fsS "$url/api/history")" || fail "/api/history did not answer"
grep -q '"demo":true' <<<"$history" || fail "worker is not in demo mode: $history"
pass "worker reports demo mode"

# 2. The container runs as node.
user="$("${compose[@]}" exec -T worker id -un | tr -d '\r')"
[ "$user" = node ] || fail "container user is '$user', expected node"
pid1_user="$("${compose[@]}" exec -T worker stat -c %U /proc/1 | tr -d '\r')"
[ "$pid1_user" = node ] || fail "worker process runs as '$pid1_user', expected node"
pass "container and worker process run as node"

# 3. The GitHub key is read from the secret path.
env_path="$("${compose[@]}" exec -T worker printenv GITHUB_PRIVATE_KEY_FILE | tr -d '\r')"
[ "$env_path" = "$secret_path" ] || fail "GITHUB_PRIVATE_KEY_FILE is '$env_path', expected $secret_path"
if command -v sha256sum >/dev/null; then expected="$(sha256sum "$key")"; else expected="$(shasum -a 256 "$key")"; fi
expected="${expected%% *}"
# Load the worker's own config module as node, then read the key file it resolves to.
actual="$("${compose[@]}" exec -T -e GITHUB_APP_ID=1 -e GITHUB_INSTALLATION_ID=1 -e DATA_DIR=/tmp/smoke-config worker \
  node --experimental-strip-types --input-type=module -e "
    const { github } = await import('/app/src/worker/config.ts');
    const { readFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    if (!github.success) throw new Error('github config did not parse');
    if (github.data.privateKeyFile !== '$secret_path') throw new Error('privateKeyFile is ' + github.data.privateKeyFile);
    console.log(createHash('sha256').update(readFileSync(github.data.privateKeyFile)).digest('hex'));
  " | tr -d '\r' | tail -n 1)"
[ "$actual" = "$expected" ] || fail "key read from $secret_path does not match the mounted dummy key"
pass "worker config reads the GitHub key from $secret_path as node"

echo "Docker smoke test passed"

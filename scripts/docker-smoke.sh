#!/usr/bin/env bash
# Docker compose smoke test.
#
# Phase 1 runs `compose.yaml` as a newcomer would on a clean checkout: no `.env`,
# no GitHub App key, no Convex deployment, no model. It builds the image and
# checks that the dashboard answers on 127.0.0.1:4311 with demo fixtures, that
# no key is mounted, and that the container and worker run as `node`.
#
# Phase 2 layers `compose.live.yaml` on top with a throwaway dummy key and checks
# that the worker leaves demo mode (with no dashboard account it asks for
# first-run setup), that the live override mounts the key at the compose secret path and that the
# worker's own config resolves to that path and reads the key as `node`.
# scripts/compose.smoke.yaml drops `.env` for that phase, so a smoke run never
# talks to a real deployment.
#
# It uses a separate compose project and its own volumes, and on exit removes the
# containers, the volumes and the image this run built. No real GitHub, Convex or
# model credentials are needed.
# Needs Docker Compose 2.24 or newer for the !reset tag.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
project="${SMOKE_PROJECT:-open-greptile-smoke}"
secret_path=/run/secrets/github_app_key
host_port="${DASHBOARD_HOST_PORT:-4311}"
url="http://127.0.0.1:${host_port}"
# The worker accepts the in-container dashboard host. The alternate host port
# is only a local mapping, so preserve that Host header while testing forwarding.
request_host=127.0.0.1:4311

work="$(mktemp -d)"
key="$work/github-app.pem"
printf '%s\n' '-----BEGIN PRIVATE KEY-----' "smoke-test-dummy-key-$(date +%s)-$$" '-----END PRIVATE KEY-----' > "$key"
# Compose file secrets are bind mounts that keep host permissions, and the
# container's node user must be able to read the key.
chmod 0644 "$key"

# compose.yaml takes the secret source from GITHUB_PRIVATE_KEY_FILE.
export GITHUB_PRIVATE_KEY_FILE="$key"
compose_demo=(docker compose --project-directory "$root" -p "$project" -f "$root/compose.yaml")
compose_live=("${compose_demo[@]}" -f "$root/compose.live.yaml" -f "$root/scripts/compose.smoke.yaml")

fail() { echo "FAIL: $*" >&2; exit 1; }
pass() { echo "ok: $*"; }

wait_for_dashboard() {
  for _ in $(seq 1 60); do
    if curl -fsS -o /dev/null -H "Host: $request_host" "$url/" 2>/dev/null; then return 0; fi
    sleep 1
  done
  return 1
}

human_size() {
  awk -v bytes="$1" 'BEGIN { if (bytes >= 1e9) printf "%.2f GB", bytes / 1e9; else printf "%.0f MB", bytes / 1e6 }'
}

cleanup() {
  local status=$?
  trap - EXIT
  if [ "$status" -ne 0 ]; then
    echo "--- worker logs ---" >&2
    "${compose_live[@]}" logs --no-color worker >&2 || true
  fi
  local image_id image_bytes=""
  image_id="$("${compose_demo[@]}" images -q worker 2>/dev/null | head -n 1 || true)"
  if [ -n "$image_id" ]; then
    image_bytes="$(docker image inspect --format '{{.Size}}' "$image_id" 2>/dev/null || true)"
  fi
  "${compose_live[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  "${compose_demo[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  # `down --rmi local` covers the image in current Compose versions; remove it by
  # id as well so no 2.6 GB build is left behind if that changes.
  if [ -n "$image_id" ]; then
    docker image rm -f "$image_id" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
  if [ -n "$image_id" ] && docker image inspect "$image_id" >/dev/null 2>&1; then
    echo "FAIL: image $image_id was not removed" >&2
    [ "$status" -eq 0 ] && status=1
  elif [ -n "$image_id" ]; then
    echo "ok: removed the built image ${image_id:0:12} ($(human_size "${image_bytes:-0}")), its containers and its volumes"
    echo "ok: no image, container or volume from this run is left behind"
  fi
  exit "$status"
}
trap cleanup EXIT
# Signals must exit non-zero; the EXIT trap then runs cleanup with that status.
trap 'exit 130' INT
trap 'exit 143' TERM

# The published port is fixed, so a running worker would make this test answer
# from the wrong process (or fail with EADDRINUSE inside the container).
if curl -fsS -o /dev/null --max-time 2 "$url/" 2>/dev/null; then
  fail "something already answers on $url: stop it first or set DASHBOARD_HOST_PORT to a free host port"
fi

# 1. The clean-checkout run: no .env, no key, demo fixtures.
echo "1/2 dashboard-only demo run: compose.yaml, no .env and no credentials (compose project $project)"
"${compose_demo[@]}" up -d --build worker

wait_for_dashboard || fail "the demo dashboard did not answer on $url"
curl -fsS -o "$work/index.html" -H "Host: $request_host" "$url/" || fail "dashboard did not answer on $url"
grep -qi '<html' "$work/index.html" || fail "dashboard at $url did not serve HTML"
pass "dashboard answers on $url with no .env and no credentials"

history="$(curl -fsS -H "Host: $request_host" "$url/api/history")" || fail "/api/history did not answer"
grep -q '"demo":true' <<<"$history" || fail "worker is not in demo mode: $history"
pass "worker reports demo mode"

"${compose_demo[@]}" exec -T worker sh -c "! test -e $secret_path" \
  || fail "the demo run mounted a key at $secret_path; it needs no credentials"
pass "the demo run mounts no GitHub App key"

user="$("${compose_demo[@]}" exec -T worker id -un | tr -d '\r')"
[ "$user" = node ] || fail "container user is '$user', expected node"
pid1_user="$("${compose_demo[@]}" exec -T worker stat -c %U /proc/1 | tr -d '\r')"
[ "$pid1_user" = node ] || fail "worker process runs as '$pid1_user', expected node"
pass "container and worker process run as node"

# 2. The live override mounts the key where the worker expects it.
echo "2/2 live override: compose.yaml + compose.live.yaml with a dummy key"
"${compose_live[@]}" up -d worker

wait_for_dashboard || fail "the live worker did not answer on $url"
# A live worker with no dashboard account sends every visit to first-run setup and
# prints a one-time setup code in its log; the demo would answer the dashboard instead.
first_visit="$(curl -sS -o /dev/null -w '%{http_code} %{redirect_url}' -H "Host: $request_host" "$url/")" || fail "the live worker did not answer on $url"
case "$first_visit" in
  "303 "*/setup) ;;
  *) fail "the live override did not ask for first-run setup (still in demo mode?): $first_visit" ;;
esac
"${compose_live[@]}" logs worker 2>&1 | grep 'Dashboard setup code: ' >/dev/null \
  || fail "the live worker printed no dashboard setup code in its log"
pass "the live override drops demo mode and asks for first-run setup with a code from the log"

env_path="$("${compose_live[@]}" exec -T worker printenv GITHUB_PRIVATE_KEY_FILE | tr -d '\r')"
[ "$env_path" = "$secret_path" ] || fail "GITHUB_PRIVATE_KEY_FILE is '$env_path', expected $secret_path"
if command -v sha256sum >/dev/null; then expected="$(sha256sum "$key")"; else expected="$(shasum -a 256 "$key")"; fi
expected="${expected%% *}"
# Load the worker's own config module as node, then read the key file it resolves to.
actual="$("${compose_live[@]}" exec -T -e GITHUB_APP_ID=1 -e GITHUB_INSTALLATION_ID=1 -e DATA_DIR=/tmp/smoke-config worker \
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

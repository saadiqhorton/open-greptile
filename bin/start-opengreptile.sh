#!/usr/bin/env bash
# Starts the live OpenGreptile worker with Docker Compose: compose.yaml with
# compose.live.yaml layered on top, which adds .env and the GitHub App key.
# The demo run (`docker compose up -d --build`) needs none of this.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"

if [ ! -f .env ]; then
  echo "No .env found. Run: cp .env.example .env   and fill it in (see README, Connect GitHub and Convex)." >&2
  exit 1
fi

if [ -z "${GITHUB_PRIVATE_KEY_FILE:-}" ] && ! grep -q '^GITHUB_PRIVATE_KEY_FILE=.' .env; then
  echo "Set GITHUB_PRIVATE_KEY_FILE to the path of the GitHub App .pem, in .env or exported in this shell." >&2
  exit 1
fi

exec docker compose -f compose.yaml -f compose.live.yaml up -d --build

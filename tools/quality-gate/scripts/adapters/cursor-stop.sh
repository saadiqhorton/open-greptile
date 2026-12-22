#!/usr/bin/env bash
# cursor-stop.sh - Cursor stop hook adapter.
# Usage: cursor-stop.sh [GATE COMMAND]
# Cursor sends loop_count (auto follow-ups so far). If it is above 0, exit 0 so
# the hook does not loop. On a failing gate, or when no gate is configured,
# return {"followup_message": ...} once.
# Repo root: $GATE_ROOT, else git rev-parse --show-toplevel, else the cwd.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INPUT=$(cat)
COUNT=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" loop_count 2>/dev/null || true)
if [ -n "$COUNT" ] && [ "$COUNT" != "0" ]; then
  exit 0
fi
if [ -z "${GATE_ROOT:-}" ]; then
  GATE_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
fi
export GATE_ROOT
ERRF=$(mktemp)
if "$HERE/../run-gate.sh" "$@" >/dev/null 2>"$ERRF"; then
  rm -f "$ERRF"
  exit 0
fi
ERR=$(cat "$ERRF")
rm -f "$ERRF"
"$HERE/json-emit.sh" followup_message "$ERR"
exit 0

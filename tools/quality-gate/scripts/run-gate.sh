#!/usr/bin/env bash
# run-gate.sh - harness-neutral: run the one gate command and report pass or fail.
#
# Usage: run-gate.sh [GATE COMMAND]
#   The command comes from the argument, else $GATE_CMD, else the
#   first non-blank, non-comment line of .agent-gate in the repo root.
#   There is no built-in default. A blank or comment-only .agent-gate counts as missing.
#   Repo root: $GATE_ROOT, else git rev-parse --show-toplevel, else the cwd.
#
# Exit: the gate's own exit status (0 = pass); 3 = no gate configured.
# On failure, prints the last 40 output lines to stderr so the caller can feed
# them back to the agent.
set -uo pipefail

if [ -n "${GATE_ROOT:-}" ]; then
  ROOT=$GATE_ROOT
else
  ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
fi
cd "$ROOT" || { echo "run-gate.sh: cannot cd to $ROOT" >&2; exit 1; }

# First line of .agent-gate that is not blank and not a # comment, trimmed.
# Fails if there is none (blank or comment-only file).
gate_from_file() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}   # CRLF files
    line=${line#"${line%%[![:space:]]*}"}
    line=${line%"${line##*[![:space:]]}"}
    case "$line" in ''|'#'*) continue ;; esac
    printf '%s\n' "$line"
    return 0
  done < "$1"
  return 1
}

if [ "$#" -gt 0 ]; then
  GATE="$*"
elif [ -n "${GATE_CMD:-}" ]; then
  GATE=$GATE_CMD
elif [ -f .agent-gate ] && GATE=$(gate_from_file .agent-gate); then
  :
else
  echo "No gate configured: write the command to .agent-gate (step 1)" >&2
  exit 3
fi

if OUT=$(bash -c "$GATE" 2>&1); then
  printf '%s\n' "$OUT"
  exit 0
else
  status=$?
fi
echo "Gate failed: $GATE (exit $status)" >&2
printf '%s\n' "$OUT" | tail -n 40 >&2
exit "$status"

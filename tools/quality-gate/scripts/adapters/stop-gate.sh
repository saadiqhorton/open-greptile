#!/usr/bin/env bash
# stop-gate.sh - end-of-turn adapter for Claude Code (Stop), Codex (Stop),
# Gemini CLI (AfterAgent), and GitHub Copilot (agentStop).
#
# Usage: stop-gate.sh HARNESS [GATE COMMAND]
#   HARNESS: claude | codex | gemini | copilot
# Reads the hook JSON on stdin. If stop_hook_active is true, exits 0 (no loop).
# Otherwise runs run-gate.sh; on failure, or when no gate is configured, returns
# the harness's "keep going" decision with the reason (once per turn).
# Repo root: $GATE_ROOT, else git rev-parse --show-toplevel (from the hook cwd,
# or from the cwd field in the hook JSON), else $CLAUDE_PROJECT_DIR, else
# $GEMINI_PROJECT_DIR, else the current directory.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
HARNESS=${1:-}
shift || true
case "$HARNESS" in claude|codex|gemini|copilot) ;; *) echo "stop-gate.sh: HARNESS must be claude, codex, gemini, or copilot" >&2; exit 1 ;; esac

INPUT=$(cat)
ACTIVE=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" stop_hook_active 2>/dev/null || true)
if [ "$ACTIVE" = "true" ]; then
  exit 0
fi

if [ -z "${GATE_ROOT:-}" ]; then
  GATE_ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
  if [ -z "$GATE_ROOT" ]; then
    HOOK_CWD=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" cwd 2>/dev/null || true)
    if [ -n "$HOOK_CWD" ]; then
      GATE_ROOT=$(git -C "$HOOK_CWD" rev-parse --show-toplevel 2>/dev/null || true)
    fi
  fi
  [ -n "$GATE_ROOT" ] || GATE_ROOT=${CLAUDE_PROJECT_DIR:-${GEMINI_PROJECT_DIR:-.}}
fi
export GATE_ROOT

ERRF=$(mktemp)
if "$HERE/../run-gate.sh" "$@" >/dev/null 2>"$ERRF"; then
  rm -f "$ERRF"
  exit 0
fi
ERR=$(cat "$ERRF")
rm -f "$ERRF"

case "$HARNESS" in
  gemini) "$HERE/json-emit.sh" decision deny reason "$ERR" ;;
  *) "$HERE/json-emit.sh" decision block reason "$ERR" ;;
esac
exit 0

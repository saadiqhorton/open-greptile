#!/usr/bin/env bash
# codex-protect.sh - Codex PreToolUse adapter (matcher apply_patch).
# Codex passes the patch text in tool_input.command. Exit 2 blocks the patch.
# Fails closed: unreadable input, or input without tool_input.command, exits 2.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INPUT=$(cat)
if ! PATCH=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" tool_input command); then
  echo "Blocked: can't read hook input" >&2
  exit 2
fi
if [ -z "$PATCH" ]; then
  echo "Blocked: hook input has no tool_input.command" >&2
  exit 2
fi
printf '%s' "$PATCH" | "$HERE/../protect-tests.sh" --patch -
rc=$?
[ "$rc" -eq 0 ] && exit 0
exit 2

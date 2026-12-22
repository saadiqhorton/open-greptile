#!/usr/bin/env bash
# claude-protect.sh - Claude Code PreToolUse adapter (matcher Edit|Write).
# Reads the hook JSON on stdin, takes tool_input.file_path, and calls protect-tests.sh.
# Exit 2 blocks the edit; stderr is shown to Claude as the reason.
# Fails closed: unreadable input, or input without tool_input.file_path, exits 2.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INPUT=$(cat)
if ! FILE=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" tool_input file_path); then
  echo "Blocked: can't read hook input" >&2
  exit 2
fi
if [ -z "$FILE" ]; then
  echo "Blocked: hook input has no tool_input.file_path" >&2
  exit 2
fi
"$HERE/../protect-tests.sh" -- "$FILE"
rc=$?
[ "$rc" -eq 0 ] && exit 0
exit 2

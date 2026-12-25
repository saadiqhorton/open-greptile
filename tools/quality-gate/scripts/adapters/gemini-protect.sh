#!/usr/bin/env bash
# gemini-protect.sh - Gemini CLI BeforeTool adapter (matcher write_file|replace).
# Reads tool_input.file_path. On a protected path prints {"decision":"deny"} and exits 0.
# Fails closed: unreadable input, or input without tool_input.file_path, denies.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INPUT=$(cat)
deny() { "$HERE/json-emit.sh" decision deny reason "$1"; exit 0; }
if ! FILE=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" tool_input file_path); then
  deny "Blocked: can't read hook input"
fi
[ -z "$FILE" ] && deny "Blocked: hook input has no tool_input.file_path"
if MSG=$("$HERE/../protect-tests.sh" -- "$FILE" 2>&1); then exit 0; fi
deny "$MSG"

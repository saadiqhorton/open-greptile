#!/usr/bin/env bash
# copilot-protect.sh - GitHub Copilot preToolUse adapter (camelCase event name).
# toolArgs is documented as unknown. Handles:
#   - an object (or a JSON string holding an object) with path, filePath, or file_path;
#   - an apply_patch-style patch in toolArgs itself, or in its command, patch, or input field.
# Denies with {"permissionDecision":"deny","permissionDecisionReason":"..."} and exit 0.
# Fails closed: unreadable input denies. If no path or patch can be found, it does
# not block here; the pre-commit hook, CI, and CODEOWNERS still apply.
# Read-only tools (view, grep, glob, ...) are allowed even when they name a test.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
INPUT=$(cat)
deny() { "$HERE/json-emit.sh" permissionDecision deny permissionDecisionReason "$1"; exit 0; }

if ! printf '%s' "$INPUT" | "$HERE/json-field.sh" toolName >/dev/null; then deny "Blocked: can't read hook input"; fi
ARGS=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" toolArgs) || deny "Blocked: can't read hook input"

# Read-only tools can name a test path without changing it. Let them through.
TOOL=$(printf '%s' "$INPUT" | "$HERE/json-field.sh" toolName 2>/dev/null || true)
case "$TOOL" in
  view|read|grep|glob|search|list_dir|read_file|fetch|web_fetch|github_repo) exit 0 ;;
esac

# toolArgs may be a JSON string containing JSON; unwrap once.
case "$ARGS" in
  \{*|\[*|\"*)
    inner=$(printf '%s' "$ARGS" | "$HERE/json-field.sh" 2>/dev/null || true)
    if [ -n "$inner" ] && [ "$inner" != "$ARGS" ]; then ARGS_UNWRAPPED=$inner; else ARGS_UNWRAPPED=$ARGS; fi ;;
  *) ARGS_UNWRAPPED=$ARGS ;;
esac

FILE=""
for k in path filePath file_path; do
  FILE=$(printf '%s' "$ARGS_UNWRAPPED" | "$HERE/json-field.sh" "$k" 2>/dev/null || true)
  [ -n "$FILE" ] && break
done

# An allowed path does not end the check: the same arguments can also carry a
# patch that touches a protected file.
if [ -n "$FILE" ]; then
  MSG=$("$HERE/../protect-tests.sh" -- "$FILE" 2>&1) || deny "$MSG"
fi

PATCH=""
for k in command patch input; do
  PATCH=$(printf '%s' "$ARGS_UNWRAPPED" | "$HERE/json-field.sh" "$k" 2>/dev/null || true)
  [ -n "$PATCH" ] && break
done
if [ -z "$PATCH" ]; then
  case "$ARGS_UNWRAPPED" in *"*** "*" File: "*) PATCH=$ARGS_UNWRAPPED ;; esac
fi
if [ -n "$PATCH" ]; then
  if MSG=$(printf '%s' "$PATCH" | "$HERE/../protect-tests.sh" --patch - 2>&1); then exit 0; fi
  deny "$MSG"
fi
exit 0

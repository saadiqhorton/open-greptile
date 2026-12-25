#!/usr/bin/env bash
# json-emit.sh - print a small JSON object with proper escaping.
# Usage: json-emit.sh KEY VALUE [KEY VALUE]
# Uses jq when present, else python3, else a bash escaper.
set -uo pipefail
if command -v jq >/dev/null 2>&1; then
  if [ "$#" -eq 2 ]; then
    jq -n --arg a "$2" --arg k1 "$1" '{($k1): $a}'
  else
    jq -n --arg a "$2" --arg b "$4" --arg k1 "$1" --arg k2 "$3" '{($k1): $a, ($k2): $b}'
  fi
elif command -v python3 >/dev/null 2>&1; then
  python3 -c 'import json,sys
a=sys.argv[1:]
print(json.dumps(dict(zip(a[0::2], a[1::2]))))' "$@"
else
  esc() {
    local s=$1
    s=${s//\\/\\\\}
    s=${s//\"/\\\"}
    s=${s//$'\n'/\\n}
    s=${s//$'\t'/\\t}
    s=${s//$'\r'/\\r}
    printf '%s' "$s"
  }
  printf '{"%s": "%s"' "$1" "$(esc "$2")"
  if [ "$#" -eq 4 ]; then printf ', "%s": "%s"' "$3" "$(esc "$4")"; fi
  printf '}\n'
fi

#!/usr/bin/env bash
# json-field.sh - print one field from JSON on stdin. Usage: json-field.sh KEY [KEY...]
# Keys are nested object keys, e.g. `json-field.sh tool_input file_path`.
# Uses jq when present, else python3. Exits non-zero if the JSON cannot be parsed.
set -uo pipefail
INPUT=$(cat)
if command -v jq >/dev/null 2>&1; then
  printf '%s' "$INPUT" | jq -r --args '
    getpath($ARGS.positional) as $v
    | if $v == null then empty
      elif ($v | type) == "string" then $v
      else ($v | tostring) end' "$@"
  exit "${PIPESTATUS[1]}"
elif command -v python3 >/dev/null 2>&1; then
  printf '%s' "$INPUT" | python3 -c '
import json, sys
try:
    v = json.load(sys.stdin)
except Exception:
    sys.exit(1)
for k in sys.argv[1:]:
    v = v.get(k) if isinstance(v, dict) else None
if v is None:
    sys.exit(0)
if isinstance(v, bool):
    print("true" if v else "false")
elif isinstance(v, str):
    print(v)
else:
    print(json.dumps(v))
' "$@"
else
  echo "json-field.sh: install jq or python3" >&2
  exit 1
fi

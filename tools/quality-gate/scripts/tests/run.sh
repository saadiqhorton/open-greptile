#!/usr/bin/env bash
# run.sh - regression tests for the agent-verification scripts.
# Usage: bash scripts/tests/run.sh
# Needs git and bash; jq or python3 for the JSON adapters.
set -uo pipefail
SCRIPTS=$(cd "$(dirname "$0")/.." && pwd)
A="$SCRIPTS/adapters"
unset CLAUDE_PROJECT_DIR GEMINI_PROJECT_DIR GATE_ROOT GATE_CMD PROTECT_TESTS_PATTERNS ALLOW_PROTECTED_TEST_EDITS

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { pass=$((pass+1)); echo "ok   - $1"; }
bad() { fail=$((fail+1)); echo "FAIL - $1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }

# Repo whose parent folders are named "tests", to catch absolute-path matching bugs.
REPO="$TMP/home/u/tests/myapp"
mkdir -p "$REPO/src/deep" "$REPO/tests" "$REPO/spec" "$REPO/tools"
cd "$REPO" || exit 1
git init -q
git config user.email t@example.com; git config user.name t
echo 'export const x = 1;' > src/index.ts
echo 'test a' > tests/a.test.ts
echo 'spec' > spec/login_spec.rb
echo 'grep -qx OK state.txt' > .agent-gate
echo OK > state.txt
git add -A && git commit -qm init

# expect_exit NAME EXPECTED CMD...
expect_exit() {
  local name=$1 want=$2; shift 2
  local out rc
  out=$("$@" 2>&1); rc=$?
  if [ "$rc" -eq "$want" ]; then ok "$name"; else bad "$name" "exit $rc, want $want: $out"; fi
}
# expect_contains NAME NEEDLE CMD...  (stdin passes through)
expect_out() {
  local name=$1 needle=$2; shift 2
  local out
  out=$("$@" 2>&1)
  case "$out" in *"$needle"*) ok "$name" ;; *) bad "$name" "missing '$needle' in: $out" ;; esac
}
expect_no_out() {
  local name=$1; shift
  local out
  out=$("$@" 2>&1)
  if [ -z "$out" ]; then ok "$name"; else bad "$name" "unexpected output: $out"; fi
}

echo "# protect-tests.sh"
P="$SCRIPTS/protect-tests.sh"
expect_exit "2: absolute source path under a parent dir named tests is allowed" 0 "$P" "$REPO/src/index.ts"
expect_exit "2: absolute test path is blocked" 2 "$P" "$REPO/tests/a.test.ts"
expect_exit "2: relative ../ path from a subfolder resolves to the test" 2 bash -c "cd '$REPO/src/deep' && '$P' ../../tests/a.test.ts"
expect_exit "2: relative ../ path from a subfolder to source is allowed" 0 bash -c "cd '$REPO/src/deep' && '$P' ../../src/index.ts"
expect_exit "2: ./ prefix" 2 "$P" ./tests/a.test.ts

for p in .agent-gate .agent-protect tools/agent-verification/scripts/run-gate.sh \
         .claude/settings.json .claude/settings.local.json .codex/hooks.json .codex/config.toml \
         .gemini/settings.json .github/hooks/hooks.json .cursor/hooks.json .opencode/plugins/guard.ts \
         .github/CODEOWNERS CODEOWNERS; do
  expect_exit "1: protects $p" 2 "$P" "$p"
done
expect_exit "1: source file is not protected" 0 "$P" src/index.ts
expect_exit "1: package.json is not protected by default" 0 "$P" package.json
printf '%s\n' '(^|/)package\.json$' '(^|/)playwright\.config\.ts$' > .agent-protect
expect_exit "1: .agent-protect adds package.json" 2 "$P" package.json
expect_exit "1: .agent-protect adds playwright.config.ts" 2 "$P" playwright.config.ts
rm .agent-protect
echo 'bash ./gate.sh' > .agent-gate; echo x > gate.sh
expect_exit "1: script named in .agent-gate is protected" 2 "$P" gate.sh
echo 'grep -qx OK state.txt' > .agent-gate; rm gate.sh
expect_exit "1: ALLOW_PROTECTED_TEST_EDITS=1 allows" 0 env ALLOW_PROTECTED_TEST_EDITS=1 "$P" .agent-gate

expect_exit "7: spec/ directory is protected" 2 "$P" spec/login_spec.rb
expect_exit "7: *_spec.rb is protected" 2 "$P" models/user_spec.rb
printf '*** Begin Patch\n*** Update File: .agent-gate\n*** End Patch\n' | "$P" --patch - >/dev/null 2>&1
expect_exit "1: patch touching .agent-gate is blocked" 2 bash -c "printf '*** Begin Patch\\n*** Update File: .agent-gate\\n*** End Patch\\n' | '$P' --patch -"

echo "# renames"
git mv tests/a.test.ts src/a.ts
expect_exit "3: --staged blocks git mv of a test out of tests/" 2 "$P" --staged
expect_exit "3: pre-commit blocks the rename" 1 "$A/pre-commit"
git reset -q --hard
git mv src/index.ts tests/index.ts
expect_exit "3: --staged blocks git mv of source into tests/" 2 "$P" --staged
git reset -q --hard
echo y >> .agent-gate; git add .agent-gate
expect_exit "1: pre-commit blocks a staged .agent-gate change" 1 "$A/pre-commit"
git reset -q --hard
echo y >> src/index.ts; git add src/index.ts
expect_exit "pre-commit allows a source change when the gate passes" 0 "$A/pre-commit"
git reset -q --hard

echo "# run-gate.sh"
G="$SCRIPTS/run-gate.sh"
expect_exit "gate passes" 0 "$G"
echo BAD > state.txt
expect_exit "gate fails with its status" 1 "$G"
echo OK > state.txt
mv .agent-gate "$TMP/gate.bak"
expect_exit "5: no .agent-gate exits 3" 3 "$G"
expect_out "5: no .agent-gate prints the setup message" "No gate configured: write the command to .agent-gate (step 1)" "$G"
expect_exit "5: no default npm run check (a package.json test script is not run)" 3 bash -c "echo '{\"scripts\":{\"check\":\"exit 0\"}}' > package.json && '$G'"
rm -f package.json

echo "# stop-gate.sh with no gate"
for h in claude codex gemini copilot; do
  if [ "$h" = gemini ]; then want='"decision": "deny"'; else want='"decision": "block"'; fi
  expect_out "5: $h stop blocks once when no gate is configured" "No gate configured" \
    bash -c "cd '$REPO/src/deep' && echo '{\"stop_hook_active\":false}' | '$A/stop-gate.sh' $h"
  expect_out "5: $h stop uses its own decision value" "$want" \
    bash -c "echo '{\"stop_hook_active\":false}' | '$A/stop-gate.sh' $h"
  expect_no_out "5: $h stop does not block again when stop_hook_active" \
    bash -c "echo '{\"stop_hook_active\":true}' | '$A/stop-gate.sh' $h"
done
expect_out "5: cursor stop asks once when no gate is configured" "No gate configured" \
  bash -c "echo '{\"loop_count\":0}' | '$A/cursor-stop.sh'"
expect_no_out "5: cursor stop does not loop when loop_count is 1" \
  bash -c "echo '{\"loop_count\":1}' | '$A/cursor-stop.sh'"
cp "$TMP/gate.bak" .agent-gate

echo "# stop-gate.sh repo root"
echo BAD > state.txt
expect_out "4: codex stop from a subfolder finds .agent-gate at the repo root" "Gate failed: grep -qx OK state.txt" \
  bash -c "cd '$REPO/src/deep' && echo '{\"stop_hook_active\":false}' | '$A/stop-gate.sh' codex"
expect_out "4: copilot stop uses the cwd field when the hook cwd is elsewhere" "Gate failed" \
  bash -c "cd '$TMP' && printf '{\"stop_hook_active\":false,\"cwd\":\"%s\"}' '$REPO/src/deep' | '$A/stop-gate.sh' copilot"
expect_out "4: cursor stop from a subfolder finds the repo root" "Gate failed" \
  bash -c "cd '$REPO/src/deep' && echo '{\"loop_count\":0}' | '$A/cursor-stop.sh'"
echo OK > state.txt
expect_no_out "4: passing gate from a subfolder is silent" \
  bash -c "cd '$REPO/src/deep' && echo '{\"stop_hook_active\":false}' | '$A/stop-gate.sh' codex"

echo "# adapters fail closed and parse input"
json() { printf '%s' "$1"; }
expect_exit "8: claude unreadable input blocks" 2 bash -c "echo 'not json' | '$A/claude-protect.sh' 2>/dev/null"
expect_exit "8: claude missing file_path blocks" 2 bash -c "echo '{}' | '$A/claude-protect.sh' 2>/dev/null"
expect_exit "8: claude absolute source under tests parent allowed" 0 bash -c "printf '{\"tool_input\":{\"file_path\":\"%s/src/index.ts\"}}' '$REPO' | '$A/claude-protect.sh'"
expect_exit "8: claude absolute test blocked" 2 bash -c "printf '{\"tool_input\":{\"file_path\":\"%s/tests/a.test.ts\"}}' '$REPO' | '$A/claude-protect.sh' 2>/dev/null"
expect_exit "8: codex unreadable input blocks" 2 bash -c "echo 'not json' | '$A/codex-protect.sh' 2>/dev/null"
expect_exit "8: codex missing command blocks" 2 bash -c "echo '{}' | '$A/codex-protect.sh' 2>/dev/null"
expect_exit "8: codex patch of .codex/hooks.json blocked" 2 bash -c "printf '{\"tool_input\":{\"command\":\"*** Begin Patch\\\\n*** Update File: .codex/hooks.json\\\\n*** End Patch\"}}' | '$A/codex-protect.sh' 2>/dev/null"
expect_out "8: gemini unreadable input denies" '"decision": "deny"' bash -c "echo 'not json' | '$A/gemini-protect.sh' 2>/dev/null"
expect_out "8: gemini protected file denies" 'Protected path' bash -c "printf '{\"tool_input\":{\"file_path\":\"%s/.gemini/settings.json\"}}' '$REPO' | '$A/gemini-protect.sh'"

expect_out "8: copilot unreadable input denies" 'can'"'"'t read hook input' bash -c "echo 'not json' | '$A/copilot-protect.sh' 2>/dev/null"
expect_out "8: copilot object toolArgs path denies" '"permissionDecision": "deny"' \
  bash -c "printf '%s' '{\"toolName\":\"edit\",\"toolArgs\":{\"path\":\"tests/a.test.ts\"}}' | '$A/copilot-protect.sh'"
python3 - <<'PY' > "$TMP/copilot-str.json"
import json
print(json.dumps({"toolName": "edit", "toolArgs": json.dumps({"path": "tests/a.test.ts"})}))
PY
python3 - <<'PY' > "$TMP/copilot-patch-input.json"
import json
print(json.dumps({"toolName": "apply_patch", "toolArgs": {"input": "*** Begin Patch\n*** Update File: e2e/a.spec.ts\n*** End Patch"}}))
PY
python3 - <<'PY' > "$TMP/copilot-patch-str.json"
import json
print(json.dumps({"toolName": "apply_patch", "toolArgs": "*** Begin Patch\n*** Update File: .agent-gate\n*** End Patch"}))
PY
expect_out "8: copilot JSON-string toolArgs path denies" '"permissionDecision": "deny"' \
  bash -c "'$A/copilot-protect.sh' < '$TMP/copilot-str.json'"
expect_out "8: copilot apply_patch in toolArgs.input denies" 'e2e/a.spec.ts' \
  bash -c "'$A/copilot-protect.sh' < '$TMP/copilot-patch-input.json'"
expect_out "8: copilot apply_patch as toolArgs string denies .agent-gate" '.agent-gate' \
  bash -c "'$A/copilot-protect.sh' < '$TMP/copilot-patch-str.json'"
expect_no_out "8: copilot source edit is allowed" \
  bash -c "printf '%s' '{\"toolName\":\"edit\",\"toolArgs\":{\"path\":\"src/index.ts\"}}' | '$A/copilot-protect.sh'"

# Copilot must work with python3 only (no jq), since it no longer requires python3 specifically.
NOJQ="$TMP/nojq"; mkdir -p "$NOJQ"
for c in bash sh cat grep sed head tail tr git env dirname basename mktemp rm python3 printf; do
  p=$(command -v "$c" 2>/dev/null) && ln -sf "$p" "$NOJQ/$c"
done
if command -v python3 >/dev/null 2>&1; then
  expect_out "8: copilot works without jq (python3 fallback)" '"permissionDecision": "deny"' \
    bash -c "printf '%s' '{\"toolName\":\"edit\",\"toolArgs\":{\"path\":\"tests/a.test.ts\"}}' | PATH='$NOJQ' '$A/copilot-protect.sh'"
fi

echo "# round 4"
G="$SCRIPTS/run-gate.sh"
printf '# gate command below\n\n   \n' > .agent-gate
expect_exit "R4-1: comment-only/blank .agent-gate exits 3" 3 "$G"
expect_out "R4-1: comment-only .agent-gate prints the setup message" "No gate configured: write the command to .agent-gate (step 1)" "$G"
printf '   \n\t\n' > .agent-gate
expect_exit "R4-1: whitespace-only .agent-gate exits 3" 3 "$G"
printf '# comment\n   true   \n' > .agent-gate
expect_exit "R4-1: leading comment skipped, command trimmed and run" 0 "$G"
printf '  false\n' > .agent-gate
expect_exit "R4-1: command without trailing newline still runs" 1 "$G"

ln -s ../tests/a.test.ts src/link.ts
ln -s tests tdir
expect_exit "R4-3: source-named symlink to a test file is blocked" 2 "$P" src/link.ts
expect_exit "R4-3: absolute path through a symlink to a test is blocked" 2 "$P" "$REPO/src/link.ts"
expect_exit "R4-3: path through a symlinked tests directory is blocked" 2 "$P" tdir/a.test.ts
expect_exit "R4-3: new file under a symlinked tests directory is blocked" 2 "$P" tdir/new.test.ts
expect_exit "R4-3: plain source file still allowed" 0 "$P" src/new.ts
MINBIN="$TMP/minbin"; mkdir -p "$MINBIN"
for c in bash sh cat grep sed git readlink dirname basename head env tr mktemp rm; do
  cpath=$(command -v "$c" 2>/dev/null) && ln -sf "$cpath" "$MINBIN/$c"
done
expect_exit "R4-3: symlink resolved by the bash fallback (no realpath, no python3)" 2 \
  bash -c "PATH='$MINBIN' '$P' src/link.ts"
expect_exit "R4-3: bash fallback still allows plain source" 0 \
  bash -c "PATH='$MINBIN' '$P' src/new.ts"
rm src/link.ts tdir

mkdir -p Tests
echo t > Tests/b.ts
expect_exit "R4-4: Tests/ is blocked (case-insensitive)" 2 "$P" Tests/b.ts
expect_exit "R4-4: SRC/A.TEST.TS is blocked (case-insensitive)" 2 "$P" src/A.TEST.TS
expect_exit "R4-4: .AGENT-GATE is blocked (case-insensitive)" 2 "$P" .AGENT-GATE

echo '{}' > package.json
printf 'check:\n\ttrue\n' > Makefile
echo 'npm run check' > .agent-gate
expect_exit "R4-5: npm run gate auto-protects package.json" 2 "$P" package.json
echo y >> package.json; git add package.json
expect_exit "R4-5: staged package.json check change is blocked by --staged" 2 "$P" --staged
expect_exit "R4-5: pre-commit blocks staged package.json change" 1 "$A/pre-commit"
git reset -q --hard; git checkout -q -- . 2>/dev/null || true
echo '{}' > package.json
echo 'CI=1 pnpm test && npm run lint' > .agent-gate
expect_exit "R4-5: chained pnpm/npm gate auto-protects package.json" 2 "$P" package.json
echo 'make check' > .agent-gate
expect_exit "R4-5: make gate auto-protects Makefile" 2 "$P" Makefile
expect_exit "R4-5: make gate does not protect package.json" 0 "$P" package.json
printf '# c\nmake check\n' > .agent-gate
expect_exit "R4-5: gate command after a comment line still auto-protects Makefile" 2 "$P" Makefile
echo 'grep -qx OK state.txt' > .agent-gate
expect_exit "R4-5: shell gate does not protect package.json" 0 "$P" package.json
rm -f package.json Makefile

echo "# round 5"
# Work from a clean gate so earlier cases do not leak state.
echo 'grep -qx OK state.txt' > .agent-gate
rm -f .agent-protect package.json Makefile

# 1: file names that look like mode flags
touch -- --help
expect_exit "R5-1: --help followed by a test path still scans (--help file exists)" 2 "$P" --help tests/a.test.ts
rm -f -- --help
expect_exit "R5-1: --help followed by a test path still scans (no such file)" 2 "$P" --help tests/a.test.ts
expect_exit "R5-1: -- ends options, --help is a path" 0 "$P" -- --help
expect_exit "R5-1: -- then a test path is blocked" 2 "$P" -- tests/a.test.ts
expect_exit "R5-1: --staged after a path is a path, test still blocked" 2 "$P" src/index.ts --staged tests/a.test.ts
printf -- '--help\0tests/a.test.ts\0' > "$TMP/stdin0"
expect_exit "R5-1: --stdin0 checks a NUL list that starts with --help" 2 bash -c "'$P' --stdin0 < '$TMP/stdin0'"
printf -- 'src/index.ts\0' > "$TMP/stdin0b"
expect_exit "R5-1: --stdin0 allows source-only list" 0 bash -c "'$P' --stdin0 < '$TMP/stdin0b'"
expect_exit "R5-1: bare --help still prints usage" 0 "$P" --help
touch -- --staged
git add -- --staged
expect_exit "R5-1: --staged mode still works when a file named --staged is staged" 0 "$P" --staged
git reset -q -- --staged; rm -f -- --staged

# 2: repo reached through a symlink
ln -s "$REPO" "$TMP/r5link"
expect_exit "R5-2: absolute test path via symlinked repo root is blocked" 2 bash -c "cd '$TMP/r5link' && '$P' '$TMP/r5link/tests/a.test.ts'"
ln -s ../tests/a.test.ts src/r5link.ts
expect_exit "R5-2: symlink to a test via symlinked repo root is blocked" 2 bash -c "cd '$TMP/r5link' && '$P' '$TMP/r5link/src/r5link.ts'"
expect_exit "R5-2: source via symlinked repo root is allowed" 0 bash -c "cd '$TMP/r5link' && '$P' '$TMP/r5link/src/index.ts'"

MINBIN="$TMP/r5min"; mkdir -p "$MINBIN"
for c in bash sh cat grep sed git readlink dirname basename head env tr mktemp rm; do
  cpath=$(command -v "$c" 2>/dev/null) && ln -sf "$cpath" "$MINBIN/$c"
done

# 4: dangling symlink
ln -s ../tests/missing.test.ts src/r5dang.ts
expect_exit "R5-4: dangling symlink to a test path is blocked" 2 "$P" src/r5dang.ts
expect_exit "R5-4: dangling symlink to a test path is blocked (bash fallback)" 2 \
  bash -c "PATH='$MINBIN' '$P' src/r5dang.ts"

# 8: .. after a symlink is resolved physically
mkdir -p tests/sub
ln -s ../tests/sub src/r5dir
expect_exit "R5-8: src/link/../x where link points into tests/sub is blocked" 2 "$P" src/r5dir/../x.ts
expect_exit "R5-8: same with bash fallback" 2 bash -c "PATH='$MINBIN' '$P' src/r5dir/../x.ts"
expect_exit "R5-8: plain src/../src path still allowed" 0 "$P" src/../src/index.ts

# 3: chained gate, portable split
echo '{}' > package.json
printf 'check:\n\ttrue\n' > Makefile
echo 'npm test && make check' > .agent-gate
expect_exit "R5-3: chained npm && make protects Makefile" 2 "$P" Makefile
expect_exit "R5-3: chained npm && make protects package.json" 2 "$P" package.json
echo 'true; make check || npm test' > .agent-gate
expect_exit "R5-3: ; and || chains protect Makefile" 2 "$P" Makefile

# 5: CRLF
printf '(^|/)playwright\\.config\\.ts$\r\n' > .agent-protect
echo 'grep -qx OK state.txt' > .agent-gate
expect_exit "R5-5: CRLF .agent-protect pattern still matches" 2 "$P" playwright.config.ts
rm .agent-protect
printf '# comment\r\npytest -q\r\n' > .agent-gate
touch pytest.ini pyproject.toml setup.cfg tox.ini conftest.py
expect_exit "R5-5: CRLF .agent-gate still finds the pytest gate" 2 "$P" pytest.ini
printf 'true\r\n' > .agent-gate
expect_exit "R5-5: CRLF .agent-gate runs the gate command" 0 "$G"

# 6: pytest forms
for g in 'pytest -q' 'python -m pytest' 'python3 -m pytest tests' 'uv run pytest' 'poetry run pytest'; do
  echo "$g" > .agent-gate
  for f in pytest.ini pyproject.toml setup.cfg tox.ini conftest.py; do
    expect_exit "R5-6: '$g' protects $f" 2 "$P" "$f"
  done
done
echo 'grep -qx OK state.txt' > .agent-gate
expect_exit "R5-6: non-pytest gate does not protect conftest.py" 0 "$P" conftest.py

# 7: regex metacharacters in gate script names
echo 'bash ./check+(1).sh' > .agent-gate
echo x > 'check+(1).sh'
expect_exit "R5-7: gate script with + ( ) is protected literally" 2 "$P" 'check+(1).sh'
expect_exit "R5-7: similar name that the unescaped regex would match is not protected" 0 "$P" 'checkk1x.sh'
rm -f 'check+(1).sh' pytest.ini pyproject.toml setup.cfg tox.ini conftest.py package.json Makefile src/r5link.ts src/r5dang.ts src/r5dir
echo 'grep -qx OK state.txt' > .agent-gate

# earlier unresolved: Copilot read of a test is allowed
expect_no_out "R5-9: copilot view of a test file is allowed" \
  bash -c "printf '%s' '{\"toolName\":\"view\",\"toolArgs\":{\"path\":\"tests/a.test.ts\"}}' | '$A/copilot-protect.sh'"
expect_out "R5-9: copilot edit of a test file is still denied" '"permissionDecision": "deny"' \
  bash -c "printf '%s' '{\"toolName\":\"edit\",\"toolArgs\":{\"path\":\"tests/a.test.ts\"}}' | '$A/copilot-protect.sh'"

echo "# round 5b"
touch -- --patch --stdin0 --staged
printf '*** Begin Patch\n*** Update File: tests/a.test.ts\n*** End Patch\n' | "$P" --patch - >/dev/null 2>&1
expect_exit "R5b: --patch - still reads the patch when a file named --patch exists" 2 \
  bash -c "printf '*** Begin Patch\\n*** Update File: tests/a.test.ts\\n*** End Patch\\n' | '$P' --patch -"
printf -- 'tests/a.test.ts\0' > "$TMP/s5b"
expect_exit "R5b: --stdin0 still reads stdin when a file named --stdin0 exists" 2 bash -c "'$P' --stdin0 < '$TMP/s5b'"
echo change >> tests/a.test.ts; git add tests/a.test.ts
expect_exit "R5b: --staged still reads the index when a file named --staged exists" 2 "$P" --staged
git reset -q --hard
rm -f -- --patch --stdin0 --staged
expect_exit "R5b: -- --patch checks a file named --patch as a path" 0 "$P" -- --patch

echo '{}' > pyproject.toml; touch pytest.ini
for g in 'uv run --frozen pytest' 'uv run --with pytest-cov pytest' 'poetry run --quiet pytest'; do
  echo "$g" > .agent-gate
  expect_exit "R5b: '$g' protects pyproject.toml" 2 "$P" pyproject.toml
done
rm -f pyproject.toml pytest.ini
echo 'grep -qx OK state.txt' > .agent-gate

expect_exit "R5b: tests/../src/index.ts is a source edit and is allowed" 0 "$P" tests/../src/index.ts
expect_exit "R5b: src/../tests/a.test.ts still resolves to a test and is blocked" 2 "$P" src/../tests/a.test.ts

echo "# round 5c"
ln -s tests/a.test.ts -- --help
expect_exit "R5c: claude adapter blocks a symlink named --help that points at a test" 2 \
  bash -c "printf '{\"tool_input\":{\"file_path\":\"--help\"}}' | '$A/claude-protect.sh' 2>/dev/null"
expect_out "R5c: gemini adapter denies a symlink named --help that points at a test" 'Protected path' \
  bash -c "printf '{\"tool_input\":{\"file_path\":\"--help\"}}' | '$A/gemini-protect.sh'"
expect_out "R5c: copilot adapter denies a symlink named --help that points at a test" '"permissionDecision": "deny"' \
  bash -c "printf '%s' '{\"toolName\":\"edit\",\"toolArgs\":{\"path\":\"--help\"}}' | '$A/copilot-protect.sh'"
rm -f -- --help
ln -s tests/a.test.ts -- --stdin0
expect_out "R5c: gemini adapter denies a symlink named --stdin0 that points at a test" 'Protected path' \
  bash -c "printf '{\"tool_input\":{\"file_path\":\"--stdin0\"}}' | '$A/gemini-protect.sh'"
rm -f -- --stdin0
expect_exit "R5c: claude adapter still allows a source file" 0 \
  bash -c "printf '{\"tool_input\":{\"file_path\":\"src/index.ts\"}}' | '$A/claude-protect.sh'"

echo "# OpenCode plugin and Pi extension adapters (sample input)"
if command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  PLUG_OUT=$(node "$SCRIPTS/tests/adapters-plugin.mjs" 2>&1); PLUG_RC=$?
  printf '%s\n' "$PLUG_OUT" | grep -v '^plugin adapters:'
  p_pass=$(printf '%s\n' "$PLUG_OUT" | sed -n 's/^plugin adapters: \([0-9]*\) passed.*/\1/p')
  p_fail=$(printf '%s\n' "$PLUG_OUT" | sed -n 's/.*passed, \([0-9]*\) failed$/\1/p')
  pass=$((pass + ${p_pass:-0})); fail=$((fail + ${p_fail:-0}))
  if [ "$PLUG_RC" -ne 0 ] && [ "${p_fail:-0}" -eq 0 ]; then bad "plugin adapter tests crashed" "$PLUG_OUT"; fi
else
  echo "skip - OpenCode/Pi adapter tests need Node.js 22.18+ (runs .ts directly)"
fi
for p in .pi/extensions/agent-verification.ts .pi/settings.json; do
  expect_exit "protect: $p is protected" 2 "$P" "$p"
done
expect_exit "protect: .pi/notes.md is not protected" 0 "$P" .pi/notes.md


echo "# check-worktree.sh"
CW="$SCRIPTS/check-worktree.sh"
mkrepo() { git init -q "$1" && git -C "$1" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init; }
cwcore() { git -C "$1" config --bool core.bare 2>/dev/null; }

CW1="$TMP/cw-normal/app"; mkdir -p "$TMP/cw-normal"; mkrepo "$CW1"
expect_exit "cw a: normal repo exits 0" 0 env GATE_ROOT="$CW1" "$CW"
expect_no_out "cw a: normal repo prints nothing" env GATE_ROOT="$CW1" "$CW"

git -C "$CW1" config core.bare true
expect_exit "cw b: core.bare=true in a normal checkout exits 1" 1 env GATE_ROOT="$CW1" "$CW"
expect_out "cw b: default mode names the fix" "Fix: git --git-dir='$CW1/.git' config core.bare false" env GATE_ROOT="$CW1" "$CW"

expect_out "cw c: --fix prints a notice on stdout" "set it to false" env GATE_ROOT="$CW1" "$CW" --fix
expect_exit "cw c: --fix exits 0" 0 env GATE_ROOT="$CW1" "$CW" --fix
expect_out "cw c: --fix sets core.bare to false" "false" bash -c "git -C '$CW1' config --bool core.bare"
expect_no_out "cw c: fixed checkout has status working again" git -C "$CW1" status --porcelain
LOG="$CW1/.git/core-bare-fixes.log"
expect_out "cw c: log file records the fix" "core.bare was true; set to false by check-worktree.sh" cat "$LOG"
expect_exit "cw c: log file has one line" 0 bash -c "[ \"\$(wc -l < '$LOG')\" -eq 1 ]"

BARE="$TMP/cw-bare/x.git"; mkdir -p "$TMP/cw-bare"; git init -q --bare "$BARE"
expect_exit "cw d: bare repo with no .git inside exits 0" 0 env GATE_ROOT="$BARE" "$CW"
expect_exit "cw d: --fix on a bare repo named x.git exits 0" 0 env GATE_ROOT="$BARE" "$CW" --fix
expect_out "cw d: bare x.git is never changed by --fix" "true" bash -c "git --git-dir='$BARE' config --bool core.bare"
BWT="$TMP/cw-bare/wt"
rm -rf "$BARE"; git clone -q --bare "$CW1" "$BARE"
git --git-dir="$BARE" worktree add -q --detach "$BWT" HEAD
expect_exit "cw d: precondition, worktree of x.git exists" 0 test -f "$BWT/.git"
expect_exit "cw d: linked worktree of a bare x.git is not a problem (--fix)" 0 env GATE_ROOT="$BWT" "$CW" --fix
expect_out "cw d: bare x.git behind a worktree stays core.bare=true" "true" bash -c "git --git-dir='$BARE' config --bool core.bare"

WT_REPO="$TMP/cw-wt/main"; mkdir -p "$TMP/cw-wt"; mkrepo "$WT_REPO"
git -C "$WT_REPO" worktree add -q --detach "$TMP/cw-wt/linked" HEAD
git -C "$WT_REPO" config core.bare true
expect_exit "cw e: linked worktree with shared core.bare=true exits 1" 1 env GATE_ROOT="$TMP/cw-wt/linked" "$CW"
expect_out "cw e: default mode names the shared common dir" "$WT_REPO/.git' config core.bare false" env GATE_ROOT="$TMP/cw-wt/linked" "$CW"

PLAIN="$TMP/cw-plain"; mkdir -p "$PLAIN"
expect_exit "cw f: directory with no .git exits 0" 0 env GATE_ROOT="$PLAIN" "$CW"
expect_no_out "cw f: directory with no .git prints nothing" env GATE_ROOT="$PLAIN" "$CW"


echo "# pre-commit env"
PC="$TMP/pc"; mkdir -p "$PC"
git init -q "$PC/main"
git -C "$PC/main" -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m init
echo 'd=$(mktemp -d) && git -C "$d" init --quiet' > "$PC/main/.agent-gate"
echo 'x = 1' > "$PC/main/a.txt"
git -C "$PC/main" add -A && git -C "$PC/main" -c user.email=t@example.com -c user.name=t commit -q -m gate
git -C "$PC/main" worktree add -q --detach "$PC/wt" HEAD
echo 'x = 2' > "$PC/wt/a.txt"
git -C "$PC/wt" add a.txt
expect_exit "pre-commit: commit from a linked worktree runs the gate and succeeds" 0 \
  git -C "$PC/wt" -c core.hooksPath="$A" -c user.email=t@example.com -c user.name=t commit -q -m change
expect_exit "pre-commit: inherited GIT_DIR fixture init leaves core.bare=false in the shared config" 0 \
  bash -c "[ \"\$(git -C '$PC/main' config --bool core.bare)\" = false ]"

echo "# pre-push"
H="$A/pre-push"
PP="$TMP/pp"
W="$PP/work"
git init -q --bare "$PP/remote.git"
git init -q "$W"
git -C "$W" symbolic-ref HEAD refs/heads/main
git -C "$W" config user.email t@example.com
git -C "$W" config user.name t
mkdir -p "$W/src"
echo 'export const a = 1;' > "$W/src/x.ts"
echo '# docs' > "$W/README.md"
git -C "$W" add -A && git -C "$W" commit -qm init
git -C "$W" remote add origin "$PP/remote.git"
# setup pushes run without hooks (a missing hooksPath dir means none)
git -C "$W" -c core.hooksPath="$PP/no-hooks" push -q origin main
git -C "$W" -c core.hooksPath="$PP/no-hooks" push -q origin main:refs/heads/feature
echo 'export const a = 2;' > "$W/src/x.ts"; git -C "$W" commit -qam "src change"
expect_exit "pre-push: src change with a failing browser command is rejected" 1 \
  env BROWSER_GATE_CMD=false git -C "$W" -c core.hooksPath="$A" push -q origin main
expect_exit "pre-push: same src change with a passing browser command is accepted" 0 \
  env BROWSER_GATE_CMD=true git -C "$W" -c core.hooksPath="$A" push -q origin main
echo '# more docs' >> "$W/README.md"; git -C "$W" commit -qam "docs only"
expect_exit "pre-push: docs-only push skips the browser command" 0 \
  env BROWSER_GATE_CMD=false git -C "$W" -c core.hooksPath="$A" push -q origin main
expect_exit "pre-push: deleting a remote branch is accepted without running the command" 0 \
  env BROWSER_GATE_CMD=false git -C "$W" -c core.hooksPath="$A" push -q origin :feature
git -C "$W" checkout -q -b newfeat
echo 'export const a = 3;' > "$W/src/x.ts"; git -C "$W" commit -qam "new branch src change"
expect_exit "pre-push: new branch touching src with a failing command is rejected" 1 \
  env BROWSER_GATE_CMD=false git -C "$W" -c core.hooksPath="$A" push -q origin newfeat
expect_exit "pre-push: hook script parses" 0 bash -n "$H"
# Regression: a push from a linked worktree must not let the command's git init write core.bare=true.
LW="$PP/linked"
git -C "$W" worktree add -q "$LW" -b linked
echo 'export const a = 4;' > "$LW/src/x.ts"; git -C "$LW" commit -qam "linked src change"
expect_exit "pre-push: linked-worktree push runs a git init without touching the shared core.bare" 0 \
  env 'BROWSER_GATE_CMD=d=$(mktemp -d) && git -C "$d" init --quiet' \
  git -C "$LW" -c core.hooksPath="$A" push -q origin HEAD:refs/heads/linked
COMMON=$(git -C "$LW" rev-parse --git-common-dir)
case "$(git config --file "$COMMON/config" --get core.bare)" in
  false) ok "pre-push: shared config core.bare is still false after the linked push" ;;
  *) bad "pre-push: shared config core.bare changed" "$(git config --file "$COMMON/config" --get core.bare)" ;;
esac

echo "# review findings: copilot patch and symlink fallback"
cd "$REPO" || exit 1
CP_IN='{"toolName":"edit","toolArgs":{"path":"src/index.ts","patch":"*** Begin Patch\n*** Update File: tests/a.test.ts\n@@\n-test a\n+x\n*** End Patch"}}'
expect_out "copilot: an allowed path does not skip a patch that edits a test" '"deny"' \
  bash -c "printf '%s' '$CP_IN' | '$A/copilot-protect.sh'"
expect_no_out "copilot: an allowed path with no patch is still allowed" \
  bash -c "printf '%s' '{\"toolName\":\"edit\",\"toolArgs\":{\"path\":\"src/index.ts\"}}' | '$A/copilot-protect.sh'"
SL="$TMP/symlinks"; mkdir -p "$SL"
prev="$REPO/tests/a.test.ts"
for i in $(seq 1 41); do ln -s "$prev" "$SL/l$i"; prev="$SL/l$i"; done
# Hide realpath and python3 so the bash fallback resolver runs, as on a machine without them.
expect_exit "protect: past 40 symlink hops the fallback resolver blocks instead of allowing" 2 \
  bash -c 'realpath() { return 1; }; python3() { return 1; }; export -f realpath python3; cd "$1" && "$2" "$3"' _ "$REPO" "$P" "$SL/l41"

echo
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]

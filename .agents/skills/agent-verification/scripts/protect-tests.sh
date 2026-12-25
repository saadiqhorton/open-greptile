#!/usr/bin/env bash
# protect-tests.sh - harness-neutral check: do these paths touch protected files?
# Protected by default: test and e2e paths, .agent-gate, the copied
# agent-verification scripts folder, harness hook configs, and CODEOWNERS.
#
# Usage:
#   protect-tests.sh [--] PATH [PATH...]   check the given paths. Put -- before
#                                          file names that start with a dash.
#   protect-tests.sh --stdin0              read NUL-separated paths from stdin
#   protect-tests.sh --patch FILE|-        check the file headers of an apply_patch-style patch
#   protect-tests.sh --staged              check files staged for commit (git, renames split)
# --stdin0, --patch, and --staged as the first argument are always modes.
# To check a file with one of those names, pass it after -- or via --stdin0.
# --help or -h is help only when it is the only argument.
#
# Exit: 0 = nothing protected, 2 = protected path (reason on stderr), 1 = usage/input error.
# Paths are matched relative to the repo root: git rev-parse --show-toplevel,
# else $CLAUDE_PROJECT_DIR, else the current directory. Symlinks are resolved
# physically (no lexical .. collapse first), and the root is canonicalized too.
# Extra patterns: PROTECT_TESTS_PATTERNS=/path/to/file, else .agent-protect in the
# repo root (one extended regex per line, # comments allowed, CRLF ok).
# Set ALLOW_PROTECTED_TEST_EDITS=1 to allow protected paths (for example an approved change).
set -uo pipefail

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; }

if [ "$#" -eq 0 ]; then usage >&2; exit 1; fi

ROOT=$(git rev-parse --show-toplevel 2>/dev/null || true)
[ -n "$ROOT" ] || ROOT=${CLAUDE_PROJECT_DIR:-$PWD}
ROOT=${ROOT%/}

# resolve_path PATH: print PATH resolved physically, like realpath: symlinks in
# every component are followed (dangling ones too), and .. is applied after the
# symlink before it is resolved. Components that do not exist are kept.
# Uses realpath -m (GNU), else python3, else a bash fallback with readlink.
resolve_path() {
  local target=$1
  if realpath -m / >/dev/null 2>&1; then
    realpath -m -- "$target" && return 0
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$target" && return 0
  fi
  case "$target" in
    /*) ;;
    *) target="$PWD/$target" ;;
  esac
  local cur="" part link hops=0
  local -a pending=() parts=()
  IFS=/ read -r -a parts <<< "$target"
  local k
  for ((k = ${#parts[@]} - 1; k >= 0; k--)); do pending+=("${parts[$k]}"); done
  while [ "${#pending[@]}" -gt 0 ]; do
    part=${pending[${#pending[@]}-1]}
    unset 'pending[${#pending[@]}-1]'
    case "$part" in
      ''|.) continue ;;
      ..) cur=${cur%/*}; continue ;;
    esac
    if [ -L "$cur/$part" ]; then
      # Past 40 hops the rest cannot be resolved; refuse rather than treat the
      # link as a plain folder, which could let a protected target through.
      if [ "$hops" -ge 40 ]; then
        echo "protect-tests: too many symbolic links resolving $target" >&2
        return 1
      fi
      hops=$((hops+1))
      link=$(readlink "$cur/$part")
      case "$link" in
        /*) cur="" ;;
      esac
      IFS=/ read -r -a parts <<< "$link"
      for ((k = ${#parts[@]} - 1; k >= 0; k--)); do pending+=("${parts[$k]}"); done
      continue
    fi
    cur="$cur/$part"
  done
  printf '%s\n' "${cur:-/}"
}

ROOT_REAL=$(resolve_path "$ROOT")

regex_escape() {
  local in=$1 out="" c i
  for ((i = 0; i < ${#in}; i++)); do
    c=${in:$i:1}
    case "$c" in
      '\'|'.'|'['|']'|'^'|'$'|'*'|'+'|'?'|'('|')'|'{'|'}'|'|') out="$out\\$c" ;;
      *) out="$out$c" ;;
    esac
  done
  printf '%s' "$out"
}

PATTERNS=(
  # tests
  '(^|/)tests?/'
  '(^|/)e2e/'
  '(^|/)spec/'
  '(^|/)__tests__/'
  '\.(test|spec)\.[cm]?[jt]sx?$'
  '(^|/)test_[^/]*\.py$'
  '_test\.(py|go)$'
  '_spec\.rb$'
  # the gate and its tooling
  '(^|/)\.agent-gate$'
  '(^|/)\.agent-protect$'
  '(^|/)agent-verification/scripts/'
  # harness hook configs
  '(^|/)\.claude/settings[^/]*\.json$'
  '(^|/)\.codex/(hooks\.json|config\.toml)$'
  '(^|/)\.gemini/settings\.json$'
  '(^|/)\.github/hooks/'
  '(^|/)\.cursor/hooks\.json$'
  '(^|/)\.opencode/plugins?/'
  '(^|/)\.pi/(extensions/|settings\.json$)'
  # review enforcement
  '(^|/)CODEOWNERS$'
)

EXTRA=""
if [ -n "${PROTECT_TESTS_PATTERNS:-}" ] && [ -r "${PROTECT_TESTS_PATTERNS:-}" ]; then
  EXTRA=$PROTECT_TESTS_PATTERNS
elif [ -r "$ROOT/.agent-protect" ]; then
  EXTRA="$ROOT/.agent-protect"
fi
if [ -n "$EXTRA" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    [[ $line =~ ^[[:space:]]*$ ]] && continue
    [[ $line =~ ^[[:space:]]*# ]] && continue
    PATTERNS+=("$line")
  done < "$EXTRA"
fi

# Protect what the gate command runs: a script in the repo (bash ./gate.sh,
# ./scripts/check.sh), and the file that defines the command for package
# runners (npm/pnpm/yarn/bun -> package.json), make (-> Makefile), pytest
# (pytest.ini, pyproject.toml, setup.cfg, tox.ini, conftest.py), just, task,
# and similar.
if [ -f "$ROOT/.agent-gate" ]; then
  gate_line=""
  while IFS= read -r line || [ -n "$line" ]; do
    line=${line%$'\r'}
    line=${line#"${line%%[![:space:]]*}"}
    line=${line%"${line##*[![:space:]]}"}
    case "$line" in ''|'#'*) continue ;; esac
    gate_line=$line
    break
  done < "$ROOT/.agent-gate"
  add_existing() {
    local f
    for f in "$@"; do
      if [ -e "$ROOT/$f" ]; then
        PATTERNS+=("(^|/)$(regex_escape "$f")$")
      fi
    done
  }
  # Look at each command in a chain (a && b; c || d). Bash substitution is
  # portable; BSD sed writes a literal n for \n in the replacement.
  chain=${gate_line//&&/$'\n'}
  chain=${chain//||/$'\n'}
  chain=${chain//;/$'\n'}
  while IFS= read -r cmd; do
    read -r -a words <<< "$cmd"
    i=0
    while [ "$i" -lt "${#words[@]}" ]; do
      case "${words[$i]}" in [A-Za-z_]*=*) i=$((i+1)) ;; *) break ;; esac
    done
    [ "$i" -lt "${#words[@]}" ] || continue
    case "${words[$i]}" in
      npm|pnpm|yarn|bun) add_existing package.json ;;
      make|gmake) add_existing Makefile makefile GNUmakefile ;;
      just) add_existing justfile Justfile .justfile ;;
      task) add_existing Taskfile.yml Taskfile.yaml Taskfile.dist.yml ;;
      cargo) add_existing Cargo.toml ;;
      tox) add_existing tox.ini pyproject.toml conftest.py ;;
      composer) add_existing composer.json ;;
      bundle|rake) add_existing Rakefile rakefile Gemfile ;;
      deno) add_existing deno.json deno.jsonc ;;
      mise) add_existing .mise.toml mise.toml .mise/config.toml ;;
    esac
    # Find the runner behind wrappers: python -m pytest, uv run pytest,
    # poetry run pytest, npx ..., bundle exec ...
    runner=${words[$i]##*/}
    j=$i
    while :; do
      case "$runner" in
        uv|poetry|pipenv|npx|bunx|pdm|hatch)
          j=$((j+1))
          if [ "$j" -lt "${#words[@]}" ] && [ "${words[$j]}" = run ]; then j=$((j+1)); fi
          # Skip wrapper options (uv run --frozen pytest, npx -y ...).
          while [ "$j" -lt "${#words[@]}" ]; do
            case "${words[$j]}" in -*) j=$((j+1)) ;; *) break ;; esac
          done ;;
        python|python3|py)
          if [ $((j+1)) -lt "${#words[@]}" ] && [ "${words[$((j+1))]}" = -m ]; then j=$((j+2)); else break; fi ;;
        bundle)
          if [ $((j+1)) -lt "${#words[@]}" ] && [ "${words[$((j+1))]}" = exec ]; then j=$((j+2)); else break; fi ;;
        *) break ;;
      esac
      if [ "$j" -lt "${#words[@]}" ]; then runner=${words[$j]##*/}; else runner=""; break; fi
    done
    # Also catch pytest anywhere in the command (uv run --with X pytest).
    for w in "${words[@]}"; do
      case "${w##*/}" in pytest|py.test) runner=pytest ;; esac
    done
    case "$runner" in
      pytest|py.test) add_existing pytest.ini pyproject.toml setup.cfg tox.ini conftest.py ;;
      tox) add_existing tox.ini pyproject.toml conftest.py ;;
      uv|poetry) add_existing pyproject.toml ;;
    esac
    for tok in "${words[@]}"; do
      tok=${tok#./}
      case "$tok" in
        *[*?[]*|'') continue ;;
      esac
      if [ -f "$ROOT/$tok" ]; then
        PATTERNS+=("(^|/)$(regex_escape "$tok")$")
      fi
    done
  done <<< "$chain"
fi

PATHS=()
mode=paths
if [ "$1" = "--" ]; then
  shift
else
  case "$1" in
    --stdin0) mode=stdin0 ;;
    --patch) mode="patch" ;;
    --staged) mode="staged" ;;
    # --help is help only on its own; with more arguments it is a file name.
    -h|--help) if [ "$#" -eq 1 ]; then mode=help; fi ;;
  esac
fi
case "$mode" in
  help) usage; exit 0 ;;
  stdin0)
    while IFS= read -r -d '' p; do PATHS+=("$p"); done ;;
  patch)
    src=${2:-}
    [ -n "$src" ] || { echo "protect-tests.sh: --patch needs FILE or -" >&2; exit 1; }
    if [ "$src" = "-" ]; then text=$(cat); else text=$(cat -- "$src") || exit 1; fi
    while IFS= read -r line; do
      PATHS+=("$(printf '%s' "$line" | sed -E 's/^\*\*\* (Add|Update|Delete) File: //; s/^\*\*\* Move to: //')")
    done < <(printf '%s\n' "$text" | grep -E '^\*\*\* (Add|Update|Delete) File: |^\*\*\* Move to: ')
    ;;
  staged)
    while IFS= read -r -d '' p; do PATHS+=("$p"); done < <(git diff --cached --name-only --no-renames -z)
    ;;
  paths)
    PATHS=("$@") ;;
esac

if [ "${ALLOW_PROTECTED_TEST_EDITS:-}" = "1" ]; then
  exit 0
fi

blocked=0
for p in "${PATHS[@]}"; do
  [ -n "$p" ] || continue
  orig=$p
  has_dotdot=0
  case "/$p/" in */../*) has_dotdot=1 ;; esac
  p=${p//\\//}
  case "$p" in
    /*|[A-Za-z]:/*) abs=$p ;;
    *) abs="$PWD/$p" ;;
  esac
  # Lexical form relative to the root as spelled, or to the physical root.
  # Only used when the path has no .. component; with .., only the physical
  # path counts, so tests/../src/index.ts is treated as src/index.ts.
  lex=$abs
  root_n=${ROOT//\\//}
  case "$lex" in
    "$root_n"/*) lex=${lex#"$root_n"/} ;;
    "$ROOT_REAL"/*) lex=${lex#"$ROOT_REAL"/} ;;
  esac
  # Physical form: symlinks resolved before .. is applied.
  if ! real=$(resolve_path "$abs"); then
    echo "Protected path: $orig (its symbolic links could not be resolved). Ask the user before changing it." >&2
    blocked=1
    continue
  fi
  resolved=$real
  case "$real" in
    "$ROOT_REAL"/*) resolved=${real#"$ROOT_REAL"/} ;;
  esac
  for pattern in "${PATTERNS[@]}"; do
    hit=""
    if [ "$has_dotdot" -eq 0 ] && printf '%s' "$lex" | grep -Eiq -- "$pattern"; then hit=$lex
    elif printf '%s' "$resolved" | grep -Eiq -- "$pattern"; then hit=$resolved
    fi
    if [ -n "$hit" ]; then
      shown=$hit
      [ "$hit" = "$orig" ] || shown="$orig -> $hit"
      echo "Protected path: $shown (matches '$pattern'). Ask the user before changing tests, the gate, hook configs, or CODEOWNERS." >&2
      blocked=1
      break
    fi
  done
done

[ "$blocked" -eq 1 ] && exit 2
exit 0

#!/usr/bin/env bash
# check-worktree.sh - catch a main checkout whose shared config has core.bare=true.
# Why: on this machine the main checkout's .git/config has repeatedly been flipped to
# core.bare=true: tests run by pre-commit from a linked worktree inherited the hook's
# GIT_DIR, and their `git init` marked the shared repo bare. pre-commit and pre-push
# now clear git's environment first; this check stays as the backstop. Git then refuses status, diff and commit there, and
# .codex/hooks.json builds its hook paths from git rev-parse --show-toplevel, which
# fails, so the Codex protect and stop-gate hooks silently stop running. This check
# runs as the first step of project-gate.sh (default mode) and as a Claude SessionStart
# hook (--fix mode), so the agent sees the repair in its own context.
#
# Usage:
#   check-worktree.sh           report a problem on stderr and exit 1
#   check-worktree.sh --fix     set core.bare to false, log it, print a notice on stdout, exit 0
# Root: $GATE_ROOT if set, else the current directory.
# A problem is core.bare=true on a common git dir named ".git". A real bare repo
# (for example /srv/x.git) is never a problem and is never changed.
# No .git at all (CI tarballs, Docker images) exits 0.
# Exit: 0 = fine, 1 = problem found in default mode or the fix failed.
set -uo pipefail

FIX=0
case "${1:-}" in
  "") ;;
  --fix) FIX=1 ;;
  -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "check-worktree: unknown argument: $1" >&2; exit 1 ;;
esac

ROOT=${GATE_ROOT:-$PWD}
DOTGIT="$ROOT/.git"

# Resolve the common git dir: the .git directory itself, or for a linked worktree
# (.git file with "gitdir: <path>") the commondir named by that gitdir.
if [ -d "$DOTGIT" ]; then
  COMMON=$DOTGIT
elif [ -f "$DOTGIT" ]; then
  line=$(sed -n 's/^gitdir: //p' "$DOTGIT" | head -n 1 | tr -d '\r')
  [ -n "$line" ] || exit 0
  case "$line" in
    /*) GITDIR=$line ;;
    *) GITDIR="$ROOT/$line" ;;
  esac
  GITDIR=$(cd "$GITDIR" 2>/dev/null && pwd -P) || exit 0
  if [ -f "$GITDIR/commondir" ]; then
    rel=$(head -n 1 "$GITDIR/commondir" | tr -d '\r')
    case "$rel" in
      /*) COMMON=$rel ;;
      *) COMMON="$GITDIR/$rel" ;;
    esac
    COMMON=$(cd "$COMMON" 2>/dev/null && pwd -P) || exit 0
  else
    COMMON=$GITDIR
  fi
else
  exit 0
fi

bare=$(git --git-dir="$COMMON" config --bool core.bare 2>/dev/null)
[ "$bare" = true ] || exit 0
[ "$(basename "$COMMON")" = .git ] || exit 0

if [ "$FIX" -eq 0 ]; then
  echo "check-worktree: $COMMON has core.bare=true, so git refuses to work in this checkout. Fix: git --git-dir='$COMMON' config core.bare false" >&2
  exit 1
fi

if ! git --git-dir="$COMMON" config core.bare false; then
  echo "check-worktree: could not set core.bare=false in $COMMON" >&2
  exit 1
fi
printf '%s core.bare was true; set to false by check-worktree.sh\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >> "$COMMON/core-bare-fixes.log"
echo "check-worktree: $COMMON had core.bare=true; set it to false (logged in $COMMON/core-bare-fixes.log)"
exit 0

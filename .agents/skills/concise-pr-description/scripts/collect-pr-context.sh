#!/bin/sh
# collect-pr-context.sh - print what an agent needs to write a PR description.
# POSIX sh. Needs git. Uses gh when it is installed and signed in.
#
# Usage: sh scripts/collect-pr-context.sh [BASE_REF]
#   BASE_REF  branch or ref to compare against (default: detected).
# Output: sections that start with "== NAME ==".

set -u

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "error: not inside a git repository. cd into the repo and run again." >&2
  exit 2
fi

have_gh=0
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  have_gh=1
fi

branch=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo HEAD)

# Pick the base: argument, open PR's base, origin/HEAD, then main/master.
base="${1:-}"
if [ -z "$base" ] && [ "$have_gh" -eq 1 ]; then
  b=$(gh pr view --json baseRefName -q .baseRefName 2>/dev/null || true)
  [ -n "$b" ] && base="origin/$b"
fi
if [ -z "$base" ]; then
  b=$(git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || true)
  [ -n "$b" ] && base="$b"
fi
if [ -z "$base" ]; then
  for c in origin/main origin/master main master; do
    if git rev-parse --verify --quiet "$c" >/dev/null; then base="$c"; break; fi
  done
fi
if [ -z "$base" ] || ! git rev-parse --verify --quiet "$base" >/dev/null; then
  echo "error: could not find a base branch. Pass one, e.g.: sh $0 origin/main" >&2
  exit 2
fi

mb=$(git merge-base "$base" HEAD 2>/dev/null || true)
if [ -z "$mb" ]; then
  echo "error: $base and HEAD share no history. Pass a different base." >&2
  exit 2
fi

echo "== BRANCH =="
echo "$branch"
echo
echo "== BASE =="
echo "$base (merge-base $(git rev-parse --short "$mb"))"
echo
echo "== REPO CONVENTIONS =="
for t in .github/pull_request_template.md .github/PULL_REQUEST_TEMPLATE.md docs/pull_request_template.md pull_request_template.md; do
  [ -f "$t" ] && echo "PR template: $t (keep its required headings)"
done
if git log --format=%s -30 "$base" 2>/dev/null | grep -Eq '^(feat|fix|chore|docs|refactor|perf|test|build|ci)(\(.+\))?!?: '; then
  echo "Conventional Commit titles: yes"
else
  echo "Conventional Commit titles: no"
fi
echo
echo "== COMMITS (oldest first) =="
git log --reverse --format='--- %h %s%n%b' "$mb..HEAD" | sed '/^$/d' | head -n 200
echo
echo "== DIFFSTAT =="
git diff --stat "$mb" HEAD | tail -n 40
echo
echo "== FILES =="
git diff --name-status "$mb" HEAD | head -n 100
echo
echo "== UNCOMMITTED =="
if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  echo "warning: working tree has uncommitted changes (not in the PR):"
  git status --short | head -n 20
else
  echo "none"
fi
echo
echo "== ISSUE REFS =="
refs=$( { echo "$branch"; git log --format='%s %b' "$mb..HEAD"; } \
  | grep -oE '(#[0-9]+|[A-Z][A-Z0-9]+-[0-9]+)' | sort -u | tr '\n' ' ')
echo "${refs:-none found}"
echo
echo "== EXISTING PR =="
if [ "$have_gh" -eq 1 ]; then
  gh pr view --json number,url,title,isDraft -q '"#\(.number) \(.title) draft=\(.isDraft) \(.url)"' 2>/dev/null \
    || echo "none for this branch"
else
  echo "unknown (gh not installed or not signed in)"
fi

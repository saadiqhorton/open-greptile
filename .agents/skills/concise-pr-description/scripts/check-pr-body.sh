#!/bin/sh
# check-pr-body.sh - lint a PR description against the concise before/after style.
# POSIX sh + awk. No network.
#
# Usage: sh scripts/check-pr-body.sh FILE      (or: ... | sh scripts/check-pr-body.sh -)
#   --no-evidence   docs / dependency / chore PR: skip the evidence and screenshot checks
#   --kind KIND     docs/deps/chore omit evidence, feature allows After only,
#                   perf accepts a Before/After comparison without screenshots.
#                   Fenced code in Before/After (terminal, logs, API, tests) also
#                   counts as evidence; screenshots are only required for visual changes.
# Exit: 0 when there are no FAILs (WARNs allowed), 1 when there is any FAIL, 2 on bad usage.

set -u
noev=0
file=""
kind=""
for a in "$@"; do
  case "$a" in
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --no-evidence) noev=1 ;;
    --kind=docs|--kind=deps|--kind=chore) kind=${a#--kind=}; noev=1 ;;
    --kind=feature|--kind=new-feature) kind=feature ;;
    --kind=performance|--kind=perf) kind=performance ;;
    --kind) kindnext=1 ;;
    docs|deps|chore|feature|new-feature|performance|perf)
      if [ "${kindnext:-0}" = 1 ]; then
        case "$a" in
          docs|deps|chore) noev=1 ;;
          feature|new-feature) kind=feature ;;
          performance|perf) kind=performance ;;
        esac
        kindnext=0
      else
        file="$a"
      fi ;;
    *) file="$a" ;;
  esac
done
if [ -z "$file" ]; then
  echo "usage: sh $0 FILE   (use - for stdin)" >&2
  exit 2
fi
if [ "$file" = "-" ]; then
  tmp=$(mktemp); cat > "$tmp"; file="$tmp"; trap 'rm -f "$tmp"' EXIT
fi
if [ ! -r "$file" ]; then
  echo "error: cannot read $file" >&2
  exit 2
fi

# Emoji: UTF-8 lead bytes F0 9F (most emoji) or E2 9C/9D/AD (check marks, crosses, stars).
emoji_lines=$(LC_ALL=C grep -n "$(printf '\360\237')\|$(printf '\342\234')\|$(printf '\342\235')\|$(printf '\342\255')" "$file" 2>/dev/null | cut -d: -f1 | tr '\n' ' ')

LC_ALL=C awk -v noev="$noev" -v kind="$kind" -v emoji="$emoji_lines" '
function words(s,   n, t) { t = s; gsub(/!\[[^]]*\]\([^)]*\)/, "", t); gsub(/\([^)]*\)/, "", t); n = split(t, _w, /[ \t]+/); return n }
function report(level, msg) { print level ": " msg; if (level == "FAIL") fails++; if (level == "WARN") warns++ }
function trim(s) { sub(/^[ \t]+/, "", s); sub(/[ \t]+$/, "", s); return s }
function present(s) { return s != "" && tolower(s) !~ /^(_missing_|tbd|[-:]+)$/ && s !~ /^<!--/ }
BEGIN { images = 0; missingbefore = 0; missingafter = 0; comparison = 0; codeev = 0; beforecol = 0; aftercol = 0; tryit = 0; steps_seen = 0; screensec = 0; fails = 0; warns = 0; incode = 0; seenhead = 0; open = ""; openwords = 0; prose = 0; evidence = 0; steps = 0; numbered = 0; sec = ""; bul = 0
  banned = "^(summary|overview|changes|changes made|what changed|motivation|background|context|impact|testing|test plan|tests performed|notes|description|tl;dr|checklist)$" }
/^```/ { incode = !incode; if (sec ~ /before|after|screenshot|evidence/) { evidence = 1; codeev = 1 } next }
incode { next }
{
  line = $0
  if (line !~ /^\|/) { beforecol = 0; aftercol = 0 }
  if (line ~ /^#/) {
    seenhead = 1
    if (line ~ /^###/) report("WARN", "line " NR ": heading deeper than ## (\"" line "\")")
    h = line; sub(/^#+[ \t]*/, "", h); hl = tolower(h); gsub(/[:*]/, "", hl)
    if (line ~ /^# /) report("FAIL", "line " NR ": top-level # heading in the body; the PR title is already the H1")
    if (hl ~ banned) report("FAIL", "line " NR ": banned heading \"" h "\" (state the change in the opening instead)")
    if (bul > 6) report("WARN", "section \"" sec "\" has " bul " bullets; keep it to 6 or fewer")
    sec = hl; bul = 0
    if (hl ~ /screenshot/) screensec = 1
    steps = (hl ~ /reproduce|try it|verify|steps/)
    if (hl ~ /try it/) tryit=1
    if (steps) steps_seen=1
    next
  }
  if (line ~ /URL_BEFORE|URL_AFTER/) {
    report("FAIL", "line " NR ": screenshot placeholder URL (\"" substr(line, 1, 60) "\"); replace with a real image")
  } else if (line ~ /!\[[^]]*\]\([^)]+\)/ || tolower(line) ~ /<img /) {
    images++
  }
  if (line ~ /^[ \t]*[-*] \[[ xX]\]/) report("FAIL", "line " NR ": checkbox list item; PR bodies here carry no checklists")
  if (line ~ /^[ \t]*[-*+] /) bul++
  if (line ~ /^[ \t]*[0-9]+\. / && steps) numbered++
  if (line ~ /^\|/) {
    nf = split(line, cells, "|"); header_before = 0; header_after = 0
    for (j = 1; j <= nf; j++) {
      c = tolower(trim(cells[j])); gsub(/\*/, "", c)
      if (c == "before") header_before = j
      if (c == "after") header_after = j
    }
    if (header_before && header_after) { beforecol = header_before; aftercol = header_after }
    else if (beforecol && aftercol) {
      has_before = present(trim(cells[beforecol]))
      has_after = present(trim(cells[aftercol]))
      if (has_before && !has_after) missingafter++
      if (has_after && !has_before) missingbefore++
      if (has_before || has_after) evidence = 1
      if (has_before && has_after && sec ~ /before|after|output|evidence|screenshot|more cases/) comparison = 1
    }
  }
  if (tolower(line) ~ /^\*\*(before|after)\*\*/ || (images && sec ~ /screenshot|more cases/)) evidence = 1
  if (line ~ /<!--|\(URL\)|(^|[^A-Za-z])TBD([^A-Za-z]|$)/) report("WARN", "line " NR ": placeholder left in (\"" substr(line, 1, 60) "\")")
  l = tolower(line)
  if (l ~ /this (pr|pull request)/) report("WARN", "line " NR ": \"this PR\" phrasing; just say what happens")
  if (l ~ /comprehensive|robust|seamless|leverag|streamlin|in summary|overall,|enhance/) report("WARN", "line " NR ": filler word (" line ")")
  if (line !~ /^\|/ && line !~ /^[ \t]*$/) prose += words(line)
  if (!seenhead && line !~ /^[ \t]*$/ && line !~ /^\|/) { open = open " " line; openwords += words(line) }
}
END {
  if (incode) report("WARN", "unclosed code fence")
  if (bul > 6) report("WARN", "section \"" sec "\" has " bul " bullets; keep it to 6 or fewer")
  if (open == "") report("FAIL", "no opening paragraph before the first heading; start with what happens and why")
  else {
    s = open; n = gsub(/[.!?]([ \t]|$)/, "&", s)
    if (openwords > 90) report("FAIL", "opening is " openwords " words; keep it near 40 and under 70")
    else if (openwords > 70) report("WARN", "opening is " openwords " words; aim for about 40")
    if (n > 4) report("FAIL", "opening has about " n " sentences; use 2 or 3")
    else if (n > 3) report("WARN", "opening has about " n " sentences; use 2 or 3")
  }
  if (prose > 400) report("FAIL", "about " prose " words of prose; cut to 250 or fewer")
  else if (prose > 250) report("WARN", "about " prose " words of prose; aim for 100-250")
  if (!evidence && !noev) report("WARN", "no Before/After evidence (screenshots, output, or a Before|After table); use --no-evidence for docs/deps/chores")
  if (!images && !comparison && !codeev && !noev && kind != "performance") report("WARN", "no screenshots or fenced Before/After output; capture PNGs for visual changes (UI, windows, TUIs, layout), or put terminal, log, API, or test output in fenced code blocks; --no-evidence only for docs/deps/chores")
  if (missingafter && !noev) report("WARN", "incomplete evidence row: missing After")
  if (missingbefore && !noev && kind != "feature" && !tryit) report("WARN", "incomplete evidence row: missing Before")
  if (screensec && !images && !codeev && !comparison) report("WARN", "## Screenshots section has no images or fenced output")
  if (evidence && !steps_seen && !noev) report("WARN", "no Reproduce / Try it / Verify steps")
  if (steps_seen && numbered == 0) report("WARN", "steps section has no numbered list")
  if (emoji != "") report("FAIL", "emoji on line(s) " emoji)
  print "---"
  print "prose words: " prose ", opening words: " openwords ", FAIL: " fails ", WARN: " warns
  if (fails) { print "RESULT: FAIL"; exit 1 } else { print "RESULT: PASS" (warns ? " (with warnings)" : "") }
}' "$file"

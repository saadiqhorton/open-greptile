#!/usr/bin/env bash
# capture.sh - take reproducible Before/After screenshots for a PR description.
# Bash 3.2+ (macOS default bash works). Writes PNGs to .pr-assets/<branch>/ and prints each path.
#
# Usage: capture.sh [options] <command> [args]
#
# Commands
#   doctor                         show OS, display server, available tools, install hints
#   term  [-- ] CMD...             run CMD with colors forced and render its real output to PNG
#   term  --ansi-file FILE         render saved terminal output (ANSI colors kept)
#   tape  FILE.tape                run a vhs tape (interactive TUIs); uses its Screenshot/Output
#   web   URL                      browser screenshot (Playwright, fallback headless Chrome)
#   window [--active|--title T|--class C|--id ID]   one desktop window (Wayland/X11/macOS/Windows)
#   screen [--region X,Y,W,H]      whole screen or a region
#   mobile android|ios             emulator/simulator/device screenshot (adb / xcrun simctl)
#   annotate FILE                  add --box / --label / --crop to an existing PNG
#   auto  TARGET...                URL -> web, *.tape -> tape, anything else -> term
#   before-after --base REF [--head REF] -- <command> [args]
#                                  run the same capture on REF (git worktree) and on HEAD,
#                                  writing before-N.png and after-N.png with the same N
#
# Options (before or after the command)
#   --out DIR          output folder            (default: .pr-assets/<branch>)
#   --name NAME        file name without .png   (default: shot-N, or before-N/after-N)
#   --box X,Y,W,H      red box around key text; repeatable (pixels in the final image)
#   --label TEXT       red caption on black, like ThePrimeagen's PRs; repeatable
#   --label-at X,Y     where the first label goes (default 20,20; next ones stack below)
#   --crop WxH+X+Y     crop before boxes/labels are drawn
#   --cols N           terminal width for term     (default 100)
#   --font-size N      terminal font size          (default 15)
#   --scale N          pixel density for term/web  (default 2, keeps text readable)
#   --viewport WxH     web viewport                (default 1280x800)
#   --selector CSS     web: clip to this element (and wait for it)
#   --wait-for CSS     web: wait for this selector before shooting
#   --full-page        web: capture the full scrolling page
#   --prompt TEXT      term: prompt shown before the command (default "$")
#   --renderer R       term: force freeze | aha | plain (default: first that works)
#   (web looks for Playwright in ./node_modules, $CAPTURE_PLAYWRIGHT_DIR/node_modules, then the global npm root)
#   --show-exit        term: append "[exit N]" after the output
#   --title TEXT       term/window title text
#
# Examples
#   capture.sh term -- bin/tagcount TODO .
#   capture.sh before-after --base origin/main -- term -- bin/tagcount TODO .
#   capture.sh web http://localhost:3000/settings --selector '#billing' --viewport 1280x800
#   capture.sh window --active --label "window 1 never splits" --box 10,40,480,20
#   capture.sh annotate .pr-assets/fix-x/before-1.png --box 12,40,500,22 --label "lone quote"

# re-run under bash when started as `sh capture.sh`
if [ -z "${BASH_VERSION:-}" ]; then exec bash "$0" "$@"; fi
set -u
CAPTURE_TMPDIR=""
cleanup_capture() { [ -z "$CAPTURE_TMPDIR" ] || rm -rf "$CAPTURE_TMPDIR"; }
trap cleanup_capture EXIT
trap 'exit 130' HUP INT TERM
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
SELF="$SCRIPT_DIR/$(basename "$0")"
. "$SCRIPT_DIR/asset-key.sh"

# ---------- helpers ----------
die()  { printf 'capture.sh: error: %s\n' "$*" >&2; exit 1; }
warn() { printf 'capture.sh: %s\n' "$*" >&2; }
have() { command -v "$1" >/dev/null 2>&1; }
usage() { sed -n '2,/^$/p' "$SELF" | sed 's/^# \{0,1\}//'; }

OS=$(uname -s 2>/dev/null || echo unknown)
case "$OS" in
  Linux) OSK=linux ;; Darwin) OSK=mac ;;
  MINGW*|MSYS*|CYGWIN*) OSK=windows ;; *) OSK=other ;;
esac
if [ "$OSK" = linux ] && grep -qi microsoft /proc/version 2>/dev/null; then OSK=wsl; fi

display_server() {
  if [ "$OSK" = wsl ]; then echo windows
  elif [ -n "${HYPRLAND_INSTANCE_SIGNATURE:-}" ]; then echo hyprland
  elif [ -n "${SWAYSOCK:-}" ]; then echo sway
  elif [ -n "${WAYLAND_DISPLAY:-}" ]; then echo wayland
  elif [ -n "${DISPLAY:-}" ]; then echo x11
  elif [ "$OSK" = mac ]; then echo quartz
  elif [ "$OSK" = windows ] || [ "$OSK" = wsl ]; then echo windows
  else echo none; fi
}

find_chrome() {
  for c in google-chrome google-chrome-stable chromium chromium-browser chrome msedge microsoft-edge; do
    have "$c" && { command -v "$c"; return 0; }
  done
  for c in "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
           "/Applications/Chromium.app/Contents/MacOS/Chromium" \
           "/c/Program Files/Google/Chrome/Application/chrome.exe" \
           "/mnt/c/Program Files/Google/Chrome/Application/chrome.exe"; do
    [ -x "$c" ] && { echo "$c"; return 0; }
  done
  return 1
}

im() { if have magick; then magick "$@"; elif have convert; then convert "$@"; else return 127; fi; }
have_im() { have magick || have convert; }

hint() {
  case "$1" in
    freeze) echo "  freeze (terminal->PNG): brew install charmbracelet/tap/freeze | go install github.com/charmbracelet/freeze@latest | https://github.com/charmbracelet/freeze/releases" ;;
    rsvg)   echo "  rsvg-convert (SVG->PNG): apt install librsvg2-bin | brew install librsvg | dnf install librsvg2-tools" ;;
    aha)    echo "  aha (ANSI->HTML): apt install aha | brew install aha" ;;
    chrome) echo "  Chrome/Chromium (headless render): apt install chromium | brew install --cask google-chrome" ;;
    vhs)    echo "  vhs (scripted TUI sessions): brew install vhs | go install github.com/charmbracelet/vhs@latest (needs ttyd + ffmpeg)" ;;
    playwright) echo "  Playwright: npm i -D playwright && npx playwright install chromium   (or it can use an installed Chrome)" ;;
    im)     echo "  ImageMagick (crop/boxes/labels): apt install imagemagick | brew install imagemagick" ;;
    grim)   echo "  grim + slurp (Wayland): pacman -S grim slurp | apt install grim slurp" ;;
    x11)    echo "  X11: apt install maim xdotool  (or imagemagick for 'import', or scrot)" ;;
    xvfb)   echo "  Headless X11: apt install xvfb  then: xvfb-run -s '-screen 0 1280x800x24' <cmd>" ;;
    adb)    echo "  Android: install platform-tools (adb)" ;;
  esac
}

next_index() {  # next N where none of before-N/after-N/shot-N exists
  n=1
  while [ -e "$OUT/before-$n.png" ] || [ -e "$OUT/after-$n.png" ] || [ -e "$OUT/shot-$n.png" ]; do n=$((n+1)); done
  echo "$n"
}

png_size() { python3 - "$1" 2>/dev/null <<'PY' || im identify -format '%w %h' "$1" 2>/dev/null
import struct,sys
b=open(sys.argv[1],'rb').read(24); print(*struct.unpack('>II',b[16:24]))
PY
}

# ---------- options ----------
OUT=""; NAME=""; BOXES=""; LABELS=""; LABEL_AT="20,20"; CROP=""; COLS=100; FONT=15; SCALE=2
RENDERER="${CAPTURE_RENDERER:-}"; VIEWPORT=1280x800; SELECTOR=""; WAITFOR=""; FULLPAGE=0; PROMPT='$'; SHOWEXIT=0; TITLE=""
NL='
'
CMD=""; ARGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --out) OUT=$2; shift 2 ;;
    --name) NAME=$2; shift 2 ;;
    --box) BOXES="$BOXES$2$NL"; shift 2 ;;
    --label) LABELS="$LABELS$2$NL"; shift 2 ;;
    --label-at) LABEL_AT=$2; shift 2 ;;
    --crop) CROP=$2; shift 2 ;;
    --cols) COLS=$2; shift 2 ;;
    --font-size) FONT=$2; shift 2 ;;
    --scale) SCALE=$2; shift 2 ;;
    --viewport) VIEWPORT=$2; shift 2 ;;
    --selector) SELECTOR=$2; shift 2 ;;
    --wait-for) WAITFOR=$2; shift 2 ;;
    --full-page) FULLPAGE=1; shift ;;
    --prompt) PROMPT=$2; shift 2 ;;
    --renderer) RENDERER=$2; shift 2 ;;
    --show-exit) SHOWEXIT=1; shift ;;
    --title) TITLE=$2; shift 2 ;;
    --) if [ -z "$CMD" ]; then die "put the command (term, web, ...) before --"; fi
        shift; while [ $# -gt 0 ]; do ARGS+=("$1"); shift; done ;;
    *) if [ -z "$CMD" ]; then CMD=$1; else ARGS+=("$1"); fi; shift ;;
  esac
done
[ -n "$CMD" ] || { usage; exit 2; }

[ -n "$OUT" ] || OUT=".pr-assets/$(asset_key)"

out_file() {  # prepare a private capture path and its final destination
  mkdir -p "$OUT" || die "cannot create $OUT"
  # keep screenshots out of commits without touching tracked files
  gd=$(git rev-parse --git-common-dir 2>/dev/null || true)
  if [ -n "$gd" ] && [ -d "$gd/info" ] || { [ -n "$gd" ] && mkdir -p "$gd/info"; }; then
    grep -qx '.pr-assets/' "$gd/info/exclude" 2>/dev/null || echo '.pr-assets/' >> "$gd/info/exclude"
  fi
  if [ -n "$NAME" ]; then target="$OUT/$NAME.png"; else target="$OUT/shot-$(next_index).png"; fi
  CAPTURE_TMPDIR=$(mktemp -d "$OUT/.capture.XXXXXX") || die "cannot create temporary capture folder in $OUT"
  png="$CAPTURE_TMPDIR/capture.png"
}

# ---------- post-processing: crop, boxes, labels ----------
postprocess() {
  f=$1
  [ -z "$CROP$BOXES$LABELS" ] && return 0
  have_im || { warn "ImageMagick not found; skipping crop/box/label"; hint im >&2; return 0; }
  if [ -n "$CROP" ]; then im "$f" -crop "$CROP" +repage "$f" || warn "crop failed"; fi
  set --
  if [ -n "$BOXES" ]; then
    set -- -fill none -stroke '#ff3b30' -strokewidth 3
    while IFS=, read -r bx by bw bh; do
      [ -z "$bx" ] && continue
      set -- "$@" -draw "rectangle $bx,$by $((bx+bw)),$((by+bh))"
    done <<EOB
$BOXES
EOB
  fi
  if [ -n "$LABELS" ]; then
    lx=${LABEL_AT%,*}; ly=${LABEL_AT#*,}
    set -- "$@" -stroke none -fill '#ff3b30' -undercolor '#000000' -pointsize "$((10*SCALE))" -gravity NorthWest
    while IFS= read -r lt; do
      [ -z "$lt" ] && continue
      set -- "$@" -annotate "+$lx+$ly" " $lt "
      ly=$((ly+14*SCALE))
    done <<EOL
$LABELS
EOL
  fi
  [ $# -gt 0 ] && { im "$f" "$@" "$f" || warn "annotate failed"; }
  return 0
}

finish() {
  local tmp=$1 rc=${2:-0}
  [ "$rc" -eq 0 ] || die "capture backend failed (exit $rc)"
  [ "$(od -An -tx1 -N8 "$tmp" 2>/dev/null | tr -d ' \n')" = 89504e470d0a1a0a ] ||
    die "capture backend did not produce a valid PNG"
  postprocess "$tmp"
  [ ! -d "$target" ] && mv -f "$tmp" "$target" || die "cannot publish $target"
  printf '%s\n' "$target"
}

# ---------- term ----------
run_with_pty() {  # run "$1" (a shell command string) with a pseudo-terminal so programs keep colors
  if [ "$OSK" = mac ] && have script; then
    script -q /dev/null sh -c "$1"
  elif have script && script --version 2>/dev/null | grep -q util-linux; then
    script -qec "$1" /dev/null
  else
    sh -c "$1"
  fi
}

render_ansi() {  # $1 ansi file, $2 png out
  ansi=$1; png=$2; tmpd=$(mktemp -d)
  # 1) freeze -> SVG -> rsvg-convert  (most reliable: freeze's own PNG encoder crashes on some hosts)
  if have freeze && { [ -z "$RENDERER" ] || [ "$RENDERER" = freeze ]; }; then
    fopts=(--language ansi --window --theme dracula --font.size "$FONT" --padding 20 --margin 0 --border.radius 8)
    [ -n "$TITLE" ] && warn "freeze has no title bar text; --title ignored"
    if have rsvg-convert && freeze "${fopts[@]}" -o "$tmpd/t.svg" < "$ansi" >/dev/null 2>&1 \
        && rsvg-convert -z "$SCALE" "$tmpd/t.svg" -o "$png" 2>/dev/null && [ -s "$png" ]; then
      rm -rf "$tmpd"; return 0
    fi
    if (freeze "${fopts[@]}" -o "$png" < "$ansi" >/dev/null 2>&1) && [ -s "$png" ]; then rm -rf "$tmpd"; return 0; fi
    warn "freeze could not produce a PNG here; trying aha + headless Chrome"
    rm -f "$png"
  fi
  # 2) aha -> HTML -> headless Chrome
  chrome=$(find_chrome || true)
  if have aha && [ -n "$chrome" ] && { [ -z "$RENDERER" ] || [ "$RENDERER" = aha ]; }; then
    lines=$(wc -l < "$ansi"); lines=$((lines+1))
    w=$(( COLS * FONT * 62 / 100 + 48 )); h=$(( lines * FONT * 145 / 100 + 48 ))
    {
      echo "<!doctype html><meta charset=utf-8><style>html,body{margin:0;background:#1e1f29}"
      echo "pre{margin:0;padding:24px;color:#f8f8f2;font:${FONT}px/1.45 'JetBrains Mono','DejaVu Sans Mono',Menlo,Consolas,monospace;white-space:pre}</style>"
      aha --no-header < "$ansi" | sed '1s/^/<pre>/;$s/$/<\/pre>/'
    } > "$tmpd/t.html"
    if "$chrome" --headless=new --disable-gpu --no-sandbox --hide-scrollbars --force-device-scale-factor="$SCALE" \
      --window-size="$w,$h" --screenshot="$png" "file://$tmpd/t.html" >/dev/null 2>&1 && [ -s "$png" ]; then
      # trim the unused page area, keep an even margin
      have_im && im "$png" -fuzz 2% -trim +repage -bordercolor '#1e1f29' -border $((12*SCALE)) "$png" 2>/dev/null
      rm -rf "$tmpd"; return 0
    fi
    rm -f "$png"
  fi
  # 3) ImageMagick plain text (colors lost)
  if have_im && { [ -z "$RENDERER" ] || [ "$RENDERER" = plain ]; }; then
    warn "rendering without colors (install freeze+rsvg-convert, or aha+Chrome, for color)"
    # pass the text inline: many ImageMagick policies block label:@file
    txt=$(sed "s/$(printf '\033')\[[0-9;?]*[A-Za-z]//g" "$ansi" | sed 's/\\/\\\\/g; s/%/%%/g')
    # A leading @ makes ImageMagick read label text from that file; escape it.
    case "$txt" in @*) txt="\\$txt" ;; esac
    im -background '#1e1f29' -fill '#f8f8f2' -font DejaVu-Sans-Mono -pointsize "$((FONT*SCALE))" \
      -bordercolor '#1e1f29' "label:$txt" -border $((12*SCALE)) "$png" 2>/dev/null \
      || im -background '#1e1f29' -fill '#f8f8f2' -pointsize "$((FONT*SCALE))" -bordercolor '#1e1f29' "label:$txt" -border $((12*SCALE)) "$png" 2>/dev/null
    [ -s "$png" ] && { rm -rf "$tmpd"; return 0; }
  fi
  rm -rf "$tmpd"
  warn "no terminal renderer available. Install one of:"; hint freeze >&2; hint rsvg >&2; hint aha >&2; hint chrome >&2
  return 1
}

cmd_term() {
  ansi_file=""; i=0
  while [ $i -lt ${#ARGS[@]} ]; do
    if [ "${ARGS[$i]}" = "--ansi-file" ]; then ansi_file=${ARGS[$((i+1))]:-}; fi
    i=$((i+1))
  done
  out_file; tmpa=$(mktemp)
  if [ -n "$ansi_file" ]; then
    [ -r "$ansi_file" ] || die "cannot read $ansi_file"
    cat "$ansi_file" > "$tmpa"
  else
    [ ${#ARGS[@]} -gt 0 ] || die "term needs a command, e.g.: capture.sh term -- ls --color"
    cmdline=""
    for a in "${ARGS[@]}"; do
      case "$a" in
        '') q="''"; cmdline="$cmdline $q" ;;
        *[!A-Za-z0-9_./:=,@%+-]*) q="'$(printf '%s' "$a" | sed "s/'/'\\\\''/g")'"; cmdline="$cmdline $q" ;;
        *) cmdline="$cmdline $a" ;;
      esac
    done
    cmdline=${cmdline# }
    [ ${#ARGS[@]} -eq 1 ] && cmdline=${ARGS[0]}   # a single argument is a full shell command line
    printf '\033[1;32m%s\033[0m %s\n' "$PROMPT" "$cmdline" > "$tmpa"
    # Always put __CAPTURE_EXIT on its own line (printf '\n...' after the command).
    # Strip that marker line, and drop the blank separator line that appears when
    # the command already ended with a newline — never delete the command's output.
    out=$(COLUMNS=$COLS LINES=40 TERM=xterm-256color FORCE_COLOR=1 CLICOLOR_FORCE=1 \
          run_with_pty "stty cols $COLS 2>/dev/null; ( $cmdline
); ec=\$?; printf '\\n__CAPTURE_EXIT=%s\\n' \"\$ec\"" 2>&1)
    code=$(printf '%s\n' "$out" | tr -d '\r' | sed -n 's/^__CAPTURE_EXIT=\([0-9]*\)$/\1/p' | tail -1)
    printf '%s\n' "$out" | tr -d '\r' | awk '
      { buf[NR] = $0 }
      END {
        end = NR
        if (end >= 1 && buf[end] ~ /^__CAPTURE_EXIT=[0-9]+$/) end--
        if (end >= 1 && buf[end] == "") end--
        for (i = 1; i <= end; i++) print buf[i]
      }
    ' >> "$tmpa"
    [ "$SHOWEXIT" = 1 ] && printf '\033[2m[exit %s]\033[0m\n' "${code:-?}" >> "$tmpa"
  fi
  render_ansi "$tmpa" "$png" || { rm -f "$tmpa"; exit 1; }
  rm -f "$tmpa"; finish "$png"
}

# ---------- tape (vhs) ----------
cmd_tape() {
  tape=${ARGS[0]:-}; [ -r "$tape" ] || die "tape needs a readable .tape file"
  have vhs || { hint vhs >&2; die "vhs not installed"; }
  out_file; tmpt=$(mktemp -d)
  # Force the screenshot to our file: append a Screenshot directive at the end of the tape.
  { cat "$tape"; echo; echo "Sleep 300ms"; echo "Screenshot \"$png\""; echo "Sleep 500ms"; } > "$tmpt/t.tape"
  grep -q '^Output' "$tmpt/t.tape" || sed -i.bak "1i\\
Output \"$tmpt/out.gif\"
" "$tmpt/t.tape"
  vhs "$tmpt/t.tape" >/dev/null 2>&1 || { rm -rf "$tmpt"; die "vhs failed (needs ttyd and ffmpeg)"; }
  rm -rf "$tmpt"; finish "$png"
}

# ---------- web ----------
cmd_web() {
  url=${ARGS[0]:-}; [ -n "$url" ] || die "web needs a URL (http://..., file://...)"
  out_file; vw=${VIEWPORT%x*}; vh=${VIEWPORT#*x}
  chrome=$(find_chrome || true)
  pwpath="$(pwd)/node_modules"
  [ -n "${CAPTURE_PLAYWRIGHT_DIR:-}" ] && pwpath="$CAPTURE_PLAYWRIGHT_DIR/node_modules:$pwpath"
  have npm && pwpath="$pwpath:$(npm root -g 2>/dev/null)"
  if have node && NODE_PATH="$pwpath" node -e "require('playwright')" >/dev/null 2>&1; then
    js=$(mktemp "${TMPDIR:-/tmp}/cap.XXXXXX.cjs")
    cat > "$js" <<'JS'
const { chromium } = require('playwright');
const [url, out, vw, vh, scale, sel, waitFor, full, chromePath] = process.argv.slice(2);
(async () => {
  let browser;
  try { browser = await chromium.launch(); }
  catch (e) { if (!chromePath) throw e; browser = await chromium.launch({ executablePath: chromePath }); }
  const page = await browser.newPage({ viewport: { width: +vw, height: +vh }, deviceScaleFactor: +scale, colorScheme: 'dark' });
  await page.goto(url, { waitUntil: 'networkidle' });
  if (waitFor) await page.waitForSelector(waitFor, { state: 'visible' });
  await page.evaluate(() => document.fonts && document.fonts.ready);
  if (sel) { const el = page.locator(sel).first(); await el.waitFor({ state: 'visible' }); await el.screenshot({ path: out, animations: 'disabled' }); }
  else await page.screenshot({ path: out, fullPage: full === '1', animations: 'disabled' });
  await browser.close();
})().catch(e => { console.error(e.message); process.exit(1); });
JS
    if NODE_PATH="$pwpath" node "$js" "$url" "$png" "$vw" "$vh" "$SCALE" "$SELECTOR" "$WAITFOR" "$FULLPAGE" "$chrome"; then
      rm -f "$js"; finish "$png"; return
    fi
    rm -f "$js"; warn "Playwright failed; trying headless Chrome"
    rm -f "$png"
  elif have npx && [ -z "$SELECTOR" ] && npx --no-install playwright --version >/dev/null 2>&1; then
    set -- --viewport-size "$vw,$vh"
    [ "$FULLPAGE" = 1 ] && set -- "$@" --full-page
    [ -n "$WAITFOR" ] && set -- "$@" --wait-for-selector "$WAITFOR"
    if npx --no-install playwright screenshot "$@" "$url" "$png" >/dev/null 2>&1; then finish "$png"; return; fi
    rm -f "$png"
  fi
  if [ -n "$chrome" ]; then
    [ -n "$SELECTOR$WAITFOR" ] && warn "headless Chrome cannot wait for or clip to a selector; use --crop, or install Playwright"
    [ "$FULLPAGE" = 1 ] && warn "headless Chrome captures only the viewport; raise --viewport height, or install Playwright for --full-page"
    if "$chrome" --headless=new --disable-gpu --no-sandbox --hide-scrollbars --force-device-scale-factor="$SCALE" \
      --virtual-time-budget=5000 --window-size="$vw,$vh" --screenshot="$png" "$url" >/dev/null 2>&1; then
      [ -s "$png" ] && { finish "$png"; return; }
    fi
  fi
  hint playwright >&2; hint chrome >&2; die "no browser screenshot tool worked"
}

# ---------- window / screen ----------
arg_after() { i=0; while [ $i -lt ${#ARGS[@]} ]; do [ "${ARGS[$i]}" = "$1" ] && { echo "${ARGS[$((i+1))]:-}"; return 0; }; i=$((i+1)); done; return 1; }

windows_capture() {
  local ps ps1="$SCRIPT_DIR/capture.ps1" pngw="$png"
  if [ "$OSK" = wsl ]; then
    ps=$(command -v powershell.exe || command -v pwsh.exe) || die "Windows PowerShell not found"
    pngw=$(wslpath -aw "$png") && ps1=$(wslpath -aw "$ps1") || die "cannot resolve Windows capture paths"
  else
    ps=$(command -v pwsh || command -v powershell.exe || command -v powershell) || die "PowerShell not found"
    if have cygpath; then
      pngw=$(cygpath -aw "$png") && ps1=$(cygpath -aw "$ps1") || die "cannot resolve Windows capture paths"
    fi
  fi
  "$ps" -NoProfile -ExecutionPolicy Bypass -File "$ps1" "$@" -Out "$pngw" >/dev/null
}

cmd_window() {
  out_file; ds=$(display_server)
  title=${TITLE:-$(arg_after --title || true)}; class=$(arg_after --class || true); wid=$(arg_after --id || true)
  case "$ds" in
    hyprland)
      have grim || { hint grim >&2; die "grim not installed"; }
      if [ -n "$title$class" ]; then
        geo=$(hyprctl clients -j | python3 -c "import json,sys
t,c=sys.argv[1],sys.argv[2]
for w in json.load(sys.stdin):
  if (t and t.lower() in w['title'].lower()) or (c and c.lower()==w['class'].lower()):
    print('%d,%d %dx%d'%(w['at'][0],w['at'][1],w['size'][0],w['size'][1]));break" "$title" "$class")
      else
        geo=$(hyprctl activewindow -j | python3 -c "import json,sys;w=json.load(sys.stdin);print('%d,%d %dx%d'%(w['at'][0],w['at'][1],w['size'][0],w['size'][1]))")
      fi
      [ -n "$geo" ] || die "no matching Hyprland window"
      grim -g "$geo" "$png" ;;
    sway)
      have grim || { hint grim >&2; die "grim not installed"; }
      geo=$(swaymsg -t get_tree | python3 -c "import json,sys
t,c=sys.argv[1],sys.argv[2]
def walk(n):
  yield n
  for k in n.get('nodes',[])+n.get('floating_nodes',[]): yield from walk(k)
for n in walk(json.load(sys.stdin)):
  if not n.get('pid'): continue
  name=(n.get('name') or '').lower(); app=(n.get('app_id') or (n.get('window_properties') or {}).get('class') or '').lower()
  if (t and t.lower() in name) or (c and c.lower()==app) or (not t and not c and n.get('focused')):
    r=n['rect']; print('%d,%d %dx%d'%(r['x'],r['y'],r['width'],r['height'])); break" "$title" "$class")
      [ -n "$geo" ] || die "no matching sway window"
      grim -g "$geo" "$png" ;;
    wayland)
      if ! have grim || ! have slurp; then hint grim >&2; die "need grim + slurp"; fi
      warn "generic Wayland: select the window with the mouse"
      grim -g "$(slurp)" "$png" ;;
    x11)
      if [ -z "$wid" ]; then
        if [ -n "$title" ] && have xdotool; then wid=$(xdotool search --name "$title" | tail -1)
        elif [ -n "$class" ] && have xdotool; then wid=$(xdotool search --class "$class" | tail -1)
        elif have xdotool; then wid=$(xdotool getactivewindow 2>/dev/null)
        fi
      fi
      [ -n "$wid" ] || { hint x11 >&2; die "could not find the X11 window (install xdotool or pass --id)"; }
      if have maim; then maim -i "$wid" "$png"
      elif have import; then import -window "$wid" "$png"
      elif have scrot && have xdotool; then xdotool windowactivate --sync "$wid" 2>/dev/null; scrot -u -o "$png"
      else hint x11 >&2; die "no X11 screenshot tool"; fi ;;
    quartz)
      if [ -n "$wid" ]; then screencapture -x -o -l "$wid" "$png"
      elif [ -n "$title$class" ]; then
        # CGWindowID lookup through the system's Python/JXA bridge
        wid=$(osascript -l JavaScript -e "ObjC.import('CoreGraphics');ObjC.bindFunction('CGWindowListCopyWindowInfo',['id',['int','int']]);var l=ObjC.castRefToObject(\$.CGWindowListCopyWindowInfo(1,0));var t='$(printf %s "$title$class" | tr -d "'")'.toLowerCase();var r='';for(var i=0;i<l.count;i++){var w=l.objectAtIndex(i);var o=ObjC.deepUnwrap(w.objectForKey('kCGWindowOwnerName'))||'';var n=ObjC.deepUnwrap(w.objectForKey('kCGWindowName'))||'';if((o+' '+n).toLowerCase().indexOf(t)>=0){r=ObjC.deepUnwrap(w.objectForKey('kCGWindowNumber'));break}};r" 2>/dev/null)
        [ -n "$wid" ] || die "no matching macOS window (Screen Recording permission may be needed for the terminal)"
        screencapture -x -o -l "$wid" "$png"
      else warn "click the window to capture"; screencapture -x -o -w "$png"; fi ;;
    windows)
      if [ -n "$title" ]; then windows_capture -Mode window -Title "$title"
      else windows_capture -Mode window -Active; fi ;;
    none) hint xvfb >&2; die "no display. For GUI apps in CI run under: xvfb-run -a -s '-screen 0 1280x800x24' capture.sh window --title NAME" ;;
  esac
  rc=$?; finish "$png" "$rc"
}

cmd_screen() {
  out_file; ds=$(display_server); region=$(arg_after --region || true)
  rx=""; [ -n "$region" ] && IFS=, read -r rx ry rw rh <<EOR
$region
EOR
  case "$ds" in
    hyprland|sway|wayland)
      have grim || { hint grim >&2; die "grim not installed"; }
      if [ -n "$rx" ]; then grim -g "$rx,$ry ${rw}x$rh" "$png"; else grim "$png"; fi ;;
    x11)
      if have maim; then if [ -n "$rx" ]; then maim -g "${rw}x$rh+$rx+$ry" "$png"; else maim "$png"; fi
      elif have import; then if [ -n "$rx" ]; then import -window root -crop "${rw}x$rh+$rx+$ry" "$png"; else import -window root "$png"; fi
      elif have scrot; then scrot -o "$png"; [ -n "$rx" ] && CROP="${rw}x$rh+$rx+$ry"
      else hint x11 >&2; die "no X11 screenshot tool"; fi ;;
    quartz) if [ -n "$rx" ]; then screencapture -x -R"$rx,$ry,$rw,$rh" "$png"; else screencapture -x "$png"; fi ;;
    windows)
      if [ -n "$region" ]; then windows_capture -Mode region -Region "$region"
      else windows_capture -Mode screen; fi ;;
    none) hint xvfb >&2; die "no display (see: xvfb-run)" ;;
  esac
  rc=$?; finish "$png" "$rc"
}

cmd_mobile() {
  out_file
  case "${ARGS[0]:-}" in
    android) have adb || { hint adb >&2; die "adb not installed"; }; adb exec-out screencap -p > "$png" ;;
    ios) have xcrun || die "xcrun not found (macOS with Xcode only)"; xcrun simctl io booted screenshot "$png" >/dev/null ;;
    *) die "mobile needs: android | ios" ;;
  esac
  rc=$?; finish "$png" "$rc"
}

cmd_annotate() {
  f=${ARGS[0]:-}; [ -r "$f" ] || die "annotate needs an existing PNG"
  [ -n "$CROP$BOXES$LABELS" ] || die "annotate needs --box, --label or --crop"
  postprocess "$f"; echo "$f"
}

cmd_doctor() {
  echo "os: $OSK ($OS)"; echo "display: $(display_server)"; echo "output folder: $OUT"
  printf 'tools:'
  for t in freeze rsvg-convert aha vhs ttyd ffmpeg node npx grim slurp hyprctl swaymsg maim import scrot xdotool xvfb-run screencapture pwsh powershell.exe adb xcrun magick convert git gh; do
    have "$t" && printf ' %s' "$t"
  done
  c=$(find_chrome || true); [ -n "$c" ] && printf ' chrome(%s)' "$c"
  pwp="$(pwd)/node_modules:${CAPTURE_PLAYWRIGHT_DIR:+$CAPTURE_PLAYWRIGHT_DIR/node_modules}"; have npm && pwp="$pwp:$(npm root -g 2>/dev/null)"
  pw=0; if have node && NODE_PATH="$pwp" node -e "require('playwright')" >/dev/null 2>&1; then pw=1; printf ' playwright'; fi
  echo; echo "missing, with install hints:"
  have freeze || hint freeze; have rsvg-convert || hint rsvg; have aha || hint aha; [ -n "$c" ] || hint chrome
  have vhs || hint vhs; have_im || hint im
  [ "$pw" = 1 ] || hint playwright
  case "$(display_server)" in hyprland|sway|wayland) have grim || hint grim ;; x11) have maim || have import || hint x11 ;; none) hint xvfb ;; esac
}

cmd_auto() {
  t=${ARGS[0]:-}
  case "$t" in
    http://*|https://*|file://*) CMD=web; cmd_web ;;
    *.tape) CMD=tape; cmd_tape ;;
    "") die "auto needs a target" ;;
    *) CMD=term; cmd_term ;;
  esac
}

cmd_before_after() {
  base=""; head=""; rest=(); i=0
  while [ $i -lt ${#ARGS[@]} ]; do
    case "${ARGS[$i]}" in
      --base) base=${ARGS[$((i+1))]:-}; i=$((i+2)) ;;
      --head) head=${ARGS[$((i+1))]:-}; i=$((i+2)) ;;
      *) rest+=("${ARGS[$i]}"); i=$((i+1)) ;;
    esac
  done
  [ -n "$base" ] || die "before-after needs --base REF (e.g. origin/main)"
  [ ${#rest[@]} -gt 0 ] || die "before-after needs a capture command, e.g.: -- term -- bin/tool --flag"
  git rev-parse --verify --quiet "$base^{commit}" >/dev/null || die "unknown base ref: $base"
  top=$(git rev-parse --show-toplevel) || die "not in a git repo"
  mkdir -p "$OUT"; OUT=$(cd "$OUT" && pwd)
  n=$(next_index)
  passthru=(--out "$OUT" --cols "$COLS" --font-size "$FONT" --scale "$SCALE" --viewport "$VIEWPORT" --prompt "$PROMPT")
  [ -n "$CROP" ] && passthru+=(--crop "$CROP")
  [ -n "$RENDERER" ] && passthru+=(--renderer "$RENDERER")
  [ -n "$SELECTOR" ] && passthru+=(--selector "$SELECTOR")
  [ -n "$WAITFOR" ] && passthru+=(--wait-for "$WAITFOR")
  [ "$FULLPAGE" = 1 ] && passthru+=(--full-page)
  [ "$SHOWEXIT" = 1 ] && passthru+=(--show-exit)
  wt=$(mktemp -d "${TMPDIR:-/tmp}/pr-before.XXXXXX")
  git worktree add --detach -q "$wt" "$base" || { rm -rf "$wt"; die "git worktree add failed"; }
  rel=$(pwd); rel=${rel#"$top"}; rel=${rel#/}
  warn "before: $base (worktree $wt)"
  ( cd "$wt/$rel" && "$SELF" "${passthru[@]}" --name "before-$n" "${rest[@]}" ) || { git worktree remove --force "$wt"; die "before capture failed"; }
  git worktree remove --force "$wt"
  if [ -n "$head" ]; then
    wt2=$(mktemp -d "${TMPDIR:-/tmp}/pr-after.XXXXXX")
    git worktree add --detach -q "$wt2" "$head" || { rm -rf "$wt2"; die "worktree for $head failed"; }
    warn "after: $head (worktree $wt2)"
    ( cd "$wt2/$rel" && "$SELF" "${passthru[@]}" --name "after-$n" "${rest[@]}" ); rc=$?
    git worktree remove --force "$wt2"; [ $rc -eq 0 ] || die "after capture failed"
  else
    [ -n "$(git status --porcelain --untracked-files=no)" ] && warn "after: working tree has uncommitted changes; they are included"
    warn "after: current checkout ($(git rev-parse --short HEAD))"
    "$SELF" "${passthru[@]}" --name "after-$n" "${rest[@]}" || die "after capture failed"
  fi
  # Same canvas size for both, so the table columns line up
  b="$OUT/before-$n.png"; a="$OUT/after-$n.png"
  if have_im && [ -s "$b" ] && [ -s "$a" ]; then
    read -r bw bh <<EOS
$(png_size "$b")
EOS
    read -r aw ah <<EOS
$(png_size "$a")
EOS
    if [ -n "$bw" ] && [ -n "$bh" ] && [ -n "$aw" ] && [ -n "$ah" ]; then
      mw=$bw; [ "$aw" -gt "$mw" ] && mw=$aw; mh=$bh; [ "$ah" -gt "$mh" ] && mh=$ah
      for f in "$b" "$a"; do im "$f" -background none -gravity NorthWest -extent "${mw}x$mh" "$f"; done
    else
      warn "could not read PNG dimensions; leaving before/after at their natural sizes"
    fi
  fi
  warn "same settings used for both. Add red boxes per image with: capture.sh annotate FILE --box X,Y,W,H --label TEXT"
}

case "$CMD" in
  doctor) cmd_doctor ;;
  term) cmd_term ;;
  tape) cmd_tape ;;
  web) cmd_web ;;
  window) cmd_window ;;
  screen) cmd_screen ;;
  mobile) cmd_mobile ;;
  annotate) cmd_annotate ;;
  auto) cmd_auto ;;
  before-after) cmd_before_after ;;
  *) die "unknown command: $CMD (try --help)" ;;
esac

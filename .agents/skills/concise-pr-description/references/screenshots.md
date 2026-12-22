# Before/After screenshots: capture, mark up, attach

For visual changes, screenshots are the evidence. In [#18822](https://github.com/omacom/omarchy/pull/18822), for example, they are cropped terminal windows with red boxes around the key lines and short red captions. This file covers how to capture, mark up, and attach shots like that.

## When to screenshot vs paste text

- **Required screenshots:** a UI, a window, a TUI, or a layout change. A text description of a visual change is not a substitute.
- **Fenced code, not screenshots:** terminal output, log lines, exit codes, API responses, and test output. Put the literal before and after text in fenced code blocks under Before/After, so reviewers can copy, search, and diff it. `capture.sh term` is optional if you still want a cropped terminal-window shot.
- **Neither:** a pure refactor, docs, or a dependency bump. Say "no behavior change", and run `check-pr-body.sh --kind docs` (or `deps`, `chore`).
- Never invent screenshots, output, or numbers. Only as a last resort, when capture is truly impossible (for example, hardware you can't reach), leave `<!-- TODO: before screenshot of <what> -->` in the table and tell the user exactly which shot is missing.

## Contents
- When to screenshot vs paste text
- Decision table
- The before/after discipline
- Terminal and CLI output
- Web UI
- Desktop windows (Linux, macOS, Windows, headless CI)
- Agents with a computer-use tool
- Mobile
- Everything else (API, backend, logs, performance)
- Marking up: crop, red boxes, labels, readability
- Attaching the images to the PR
- Privacy

## Decision table

| What changed | Command (from the repo root; prefix with `<skill-dir>/`) | Tools, best first |
|---|---|---|
| CLI output, error text, exit codes | Prefer fenced code blocks in Before/After. Optional shot: `<skill-dir>/scripts/capture.sh before-after --base origin/main -- term -- <cmd>` | freeze + rsvg-convert, then aha + headless Chrome, then ImageMagick (no color) |
| Interactive TUI (keys, menus, vim, fzf) | write a `.tape`, then `<skill-dir>/scripts/capture.sh tape demo.tape` | vhs (needs ttyd + ffmpeg) |
| Web page or component | two shots: start each build, then `<skill-dir>/scripts/capture.sh web URL --selector '#card' --name before-N` / `--name after-N` (not `before-after`) | Playwright, then headless Chrome `--screenshot` |
| Desktop window on Linux Wayland (Hyprland/Omarchy, sway) | `<skill-dir>/scripts/capture.sh window --title "<title>"` | grim with geometry from hyprctl/swaymsg; generic Wayland: grim + slurp |
| Desktop window on Linux X11 | `<skill-dir>/scripts/capture.sh window --title "<title>"` | xdotool to find the window, then maim / import / scrot |
| Desktop window on macOS | `<skill-dir>/scripts/capture.sh window --title "<app or title>"` | `screencapture -l <CGWindowID>`; `-w` (click) as a fallback |
| Desktop window on Windows | `pwsh -File <skill-dir>/scripts/capture.ps1 -Mode window -Title "<title>" -Out <png>` | System.Drawing CopyFromScreen (DPI-aware) |
| GUI app in CI / no display | `xvfb-run -a -s '-screen 0 1280x800x24' <skill-dir>/scripts/capture.sh window --title X`; Wayland: headless sway (see below) | Xvfb; sway or cage with `WLR_BACKENDS=headless` |
| Android / iOS | `<skill-dir>/scripts/capture.sh mobile android` / `mobile ios` | `adb exec-out screencap -p`, `xcrun simctl io booted screenshot` |
| API, backend, logs, tests, performance numbers | Prefer fenced code blocks in Before/After. Optional shot: render the output through `term` | same as CLI |
| Nothing visible (pure refactor, docs, dependency bump) | no screenshot; say "no behavior change" | none |

Run `<skill-dir>/scripts/capture.sh doctor` first. It prints the OS, the display server, the tools it found, and install commands for what's missing.

## The before/after discipline

1. **Same everything except the code.** That means the same command, window size, viewport, theme, font size, and data. `before-after` does this for you:
   - It checks out `--base` in a temporary git worktree and runs the capture there, writing `before-N.png`.
   - It runs the same capture on your checkout (or `--head REF`), writing `after-N.png`.
   - It pads both to the same canvas size so the table columns line up.
   - It cleans up the worktree.
2. **Before comes from the base branch,** not from your branch with the fix reverted by hand. After comes from the final commit. Uncommitted changes are included in "after", and the script warns about them.
3. **Rebuild when the project needs it.** If the base needs a build step, run it in the capture command, e.g. `-- term -- 'make -s && ./bin/app --flag'`.
4. **Desktop apps:** when you can't run two builds side by side, capture "before" while on the base branch (`git switch main`, or `git stash` then switch), switch back, rebuild, and capture "after" with the same window size. Use `--name before-1` and `--name after-1` explicitly, and pass the same absolute `--out /absolute/path/repo/.pr-assets/my-fix` from both checkouts. Then run `scripts/attach-images.sh --dir /absolute/path/repo/.pr-assets/my-fix` from the PR checkout. A relative path resolves under each checkout and may refer to two different folders.
5. **Look at every image before using it.** It must actually show the state the opening describes, the before shot must show the bug, and no secrets may be visible.
6. **One table per case.** The main case goes under `## Screenshots`. Each extra entry point the same fix covers gets its own pair (`before-2`/`after-2`, and so on) under `## More cases`, with a bold one-line label. The attach script lays this out for you.

Images land in `.pr-assets/<branch-key>/`. The key is shared by capture and attach and distinguishes branch names that normalize to the same text. Manual captures across branch checkouts should use an explicit shared `--out` as described above. `capture.sh` adds `.pr-assets/` to `.git/info/exclude`, so they never get committed by accident.

## Terminal and CLI output

Prefer pasting the real output in fenced code blocks in the PR body. Use the commands below only when you want a terminal-window screenshot.

`capture.sh term -- <cmd>` runs the command in a pseudo-terminal, so programs keep their colors. It also sets `FORCE_COLOR` and `CLICOLOR_FORCE`, and fixes the width with `--cols` (default 100). It prints the prompt and command line, then the real output, and with `--show-exit` it adds `[exit N]`.

- A single argument is a full shell line: `term -- 'bin/tool a b | head -5'`.
- `term --ansi-file out.txt` renders output you already saved, for example from CI logs.
- `--renderer freeze|aha|plain` forces one renderer, which helps make shots reproducible on another machine.

Renderer notes from testing:
- **freeze** ([charmbracelet/freeze](https://github.com/charmbracelet/freeze)) draws a clean window with an embedded font. The script has freeze write SVG and converts it with `rsvg-convert -z <scale>`, because freeze's own PNG encoder crashed on the test box. freeze does not draw ANSI *background* colors (highlighted text loses its background). For output that relies on background colors, use `--renderer aha`.
- **aha + headless Chrome** turns ANSI into HTML, screenshots it, and trims it. It keeps foreground and background colors.
- **plain** (ImageMagick) has no colors and is a last resort.
- **TUIs:** use vhs. A tape is a script of keystrokes, so it reproduces exactly:
  ```
  Set FontSize 18
  Set Width 1000
  Set Height 400
  Type "fzf --version"
  Enter
  Sleep 500ms
  ```
  `capture.sh tape demo.tape` appends a `Screenshot` step and writes the PNG.
- **Real terminal windows** (to match Omarchy-style shots with the wallpaper behind the window): open the terminal at a modest size, about 90x25, run the steps, and use `capture.sh window --title ...`.

## Web UI

`capture.sh web URL` uses Playwright when it can be found: in `./node_modules`, in `$CAPTURE_PLAYWRIGHT_DIR/node_modules`, or in the global npm root. If Playwright's own browser isn't installed, it falls back to the installed Chrome.

- `--viewport 1280x800` sets the viewport, and `--scale 2` sets the device pixel ratio, which keeps text sharp.
- `--wait-for '<css>'` waits until the page is ready.
- `--selector '<css>'` clips to one element, which is usually the right crop.
- `--full-page` captures the whole scrolling page.
- Animations are disabled, and the page uses a dark color scheme.
- Without Playwright, it uses `chrome --headless=new --screenshot --window-size=W,H`. That captures the viewport only and can't wait for or clip to a selector, so use `--crop` instead.
- For pages behind a login, start the dev server with a seeded test user, or use a Playwright script with `storageState`. Never paste real credentials into a capture command.
- **Do not use `before-after` for a live web server.** That helper only changes the capture process's git worktree; it does not start, rebuild, or switch the server. Capture each side separately into one absolute shared directory: `capture.sh web URL --name before-1 --out /absolute/path/repo/.pr-assets/my-fix`, rebuild on the feature branch, then use `--name after-1 --out /absolute/path/repo/.pr-assets/my-fix` (same URL, viewport, and selector). Attach with `scripts/attach-images.sh --dir /absolute/path/repo/.pr-assets/my-fix`.

## Desktop windows

- **Hyprland (Omarchy):** `hyprctl activewindow -j` or `hyprctl clients -j` gives `at` and `size`, and `grim -g "X,Y WxH"` captures that area. `--title` matches part of the title; `--class` matches the window class exactly.
- **sway:** the script reads `swaymsg -t get_tree` and finds the matching or focused window's `rect`.
- **Other Wayland compositors:** `grim -g "$(slurp)"`, where you drag a box with the mouse.
- **X11:** `xdotool search --name <title>` finds the window id. Then `maim -i <id>`, or `import -window <id>`, or `scrot -u` after activating the window.
- **macOS:**
  - `screencapture -x -o -l <CGWindowID>` captures one window without its shadow. The script looks up the id by owner or window name.
  - `-R x,y,w,h` captures a region, and `-w` lets you click a window.
  - The terminal running the script needs the Screen Recording permission (System Settings → Privacy & Security).
- **Windows:** `scripts/capture.ps1` works in Windows PowerShell 5.1 and in pwsh 7:
  - `-Mode window -Title <part>`, `-ProcessName <name>`, or `-Active` for one window.
  - `-Mode screen` for all monitors, and `-Mode region -Region "X,Y,W,H"` for a region.
  - It sets DPI awareness and uses the DWM frame bounds, so the capture has no invisible border.
  - From Git Bash or WSL, `capture.sh window` and `capture.sh screen` call it for you.
- **Headless X11 (CI):** `xvfb-run -a -s '-screen 0 1280x800x24' sh -c 'myapp & sleep 2; scripts/capture.sh window --title MyApp'`.
- **Headless Wayland (CI):**
  ```sh
  export XDG_RUNTIME_DIR=$(mktemp -d)
  WLR_BACKENDS=headless WLR_LIBINPUT_NO_DEVICES=1 WLR_RENDERER=pixman sway -c /dev/null &
  export SWAYSOCK=$(ls $XDG_RUNTIME_DIR/sway-ipc.*.sock) WAYLAND_DISPLAY=wayland-1
  swaymsg exec 'foot -T demo sh -c "mytool; sleep 30"'; sleep 2
  scripts/capture.sh window --title demo
  ```
  For a single app, `cage` works the same way, with `WLR_BACKENDS=headless cage -- myapp` followed by `grim`.

## Agents with a computer-use tool

If you can see and drive a desktop yourself (a computer-use or browser tool), use it the same way:
1. Open the app or page at a fixed window size and reproduce the "before" state on the base build.
2. Take the screenshot with your own tool and save it as `.pr-assets/<branch>/before-N.png`.
3. Rebuild on your branch and take the "after" shot the same way.
4. Look at both images before using them. Check that the state you describe is actually on screen, then add boxes and labels with `capture.sh annotate`.

If your tool can't save files, use `capture.sh window` or `capture.sh screen` from a shell on that same desktop.

## Mobile

- **Android** (emulator or a USB device): `adb exec-out screencap -p > shot.png`. For a fixed size, use the same emulator profile for both shots.
- **iOS Simulator:** `xcrun simctl io booted screenshot shot.png`. Both are wrapped as `capture.sh mobile android|ios`.

## Everything else

- **API or backend, tests, logs:** paste the real request, response, failing/passing lines, or log excerpt in fenced Before/After code blocks. If you still want a shot, run the same command through `term`, e.g. `-- term -- 'curl -s localhost:8080/api/total | jq .'`.
- **Performance:** paste the same metric before and after, with units. To show a chart, render it in a small HTML page and capture it with `capture.sh web file://$PWD/chart.html`.
- **No visual at all** (pure refactor, docs, CI config, dependency bump): skip screenshots, say "no behavior change", and run `check-pr-body.sh --kind docs` (or `deps`, `chore`).

## Marking up: crop, red boxes, labels, readability

ThePrimeagen's images are cropped windows with a red box around the line that matters and a short red caption, so a reviewer can find the change in a small image.

```sh
scripts/capture.sh annotate .pr-assets/fix-x/before-1.png \
  --crop 900x400+0+0 --box 30,110,165,42 --label "no total printed, exits 1" --label-at 210,118
```

- `--crop WxH+X+Y` runs first. Then each `--box X,Y,W,H` (repeatable) is drawn as a 3px red rectangle, and each `--label` is drawn as red text on black, starting at `--label-at` and stacking downward.
- Coordinates are pixels in the image *after* scaling. Open the PNG, read off the coordinates, annotate, then look again.
- Box only the one or two lines that changed. Boxes on everything are noise.
- **Readability.** PR tables show images at about 360–420 px wide each. So:
  - capture at a modest size (terminal about 80–100 columns, browser 1280x800 or one element);
  - capture at `--scale 2`;
  - crop away empty space.

  GitHub opens the full-size image when it's clicked, so you don't need a separate link. For a very wide shot, add one line under the table such as `Full size: [before](url) · [after](url)`.
- **Animations or timing bugs:** vhs can write a GIF (`Output demo.gif` in the tape). `gh --attach` also takes `.mp4`, `.mov`, and `.gif`.

## Attaching the images to the PR

`scripts/attach-images.sh` prints the `## Screenshots` and `## More cases` markdown for the images in `.pr-assets/<branch>/`.

| Method | How | Needs a browser? | Visibility |
|---|---|---|---|
| **gh `--attach`** (default when gh ≥ 2.99, released Sep 2026) | The body references the local files. `gh pr create --body-file pr-body.md --attach .pr-assets/b/before-1.png ...` uploads them and rewrites the paths to GitHub attachment URLs. `gh pr edit N --attach ...` works the same way on an existing PR. | no | Follows GitHub's attachment rules for the repo |
| **Assets branch** (ThePrimeagen's pattern) | `attach-images.sh branch --remote fork --push` puts the PNGs on an orphan branch `pr-assets/<branch>` (one commit, no history, your working tree untouched). It prints `https://github.com/OWNER/REPO/blob/pr-assets/<branch>/before-1.png?raw=true` URLs, which GitHub redirects to the raw image. | no | Anyone who can see that repo. Push to *your fork* |
| **Web upload** | Drag the PNGs into the PR description editor; GitHub inserts `user-attachments` URLs | yes | Same as gh `--attach` |
| **Committed docs assets** | Only if the project already keeps screenshots in the repo (e.g. `docs/images/`) | no | Permanent in history. Avoid for one-off PR shots |

Notes:
- Branch mode is a dry run until you pass `--push`. Ask the user before pushing anything.
- Keep the assets branch until the PR is merged and closed. Deleting it breaks the images.
- In gh mode, keep `pr-body.md` in the repo root so the `.pr-assets/...` paths in it resolve. gh resolves paths in `--body-file` relative to the file's directory.

## Privacy

Screenshots leak more than diffs. Before attaching, check for tokens, API keys, emails, hostnames, internal URLs, customer data, notification popups, and other open windows. Crop them out, or cover them with `magick in.png -fill black -draw "rectangle X1,Y1 X2,Y2" in.png`. Remember that images on a public fork or in a public PR are public.

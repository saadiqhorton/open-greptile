# concise-pr-description

An [Agent Skills](https://agentskills.io/specification) skill that makes coding agents write short before/after PR descriptions instead of walls of text: a plain-English title, a two-sentence opening (what breaks and why), Before/After screenshots for visual changes or fenced code for terminal, log, API, and test output, and numbered steps to reproduce.

The style is modeled on ThePrimeagen's automated Omarchy PRs (for example [omacom/omarchy#18790](https://github.com/omacom/omarchy/pull/18790)). This package is not affiliated with him and contains none of his code. His harness and prompts are not public.

## Contents

```
concise-pr-description/
├── SKILL.md                      instructions (loaded when the skill triggers)
├── scripts/collect-pr-context.sh gathers base, commits, diffstat, issue refs (POSIX sh; gh optional)
├── scripts/capture.sh            Before/After screenshots: term, tape (vhs), web, window, screen, mobile,
│                                 annotate (red boxes/labels), auto, before-after (git worktree), doctor (bash)
├── scripts/capture.ps1           Windows window/screen/region capture (PowerShell 5.1 / 7)
├── scripts/attach-images.sh      prints the Screenshots / More cases tables; gh --attach or pr-assets branch
├── scripts/asset-key.sh          shared helper: per-branch folder key for screenshot assets (sourced by the others)
├── scripts/check-pr-body.sh      lints a PR body: length, banned headings, checklists, emoji, evidence
├── references/style-guide.md     annotated real examples and the anti-pattern
├── references/screenshots.md     capturing and hosting Before/After images
├── assets/pr-template.md         fill-in templates: bug fix, feature, refactor, docs
├── LICENSE                       MIT
└── README.md                     this file (agents don't load it)
```

## Install

```bash
npx skills add saadiqhorton/skills@concise-pr-description
```

Or copy or symlink the whole `concise-pr-description/` folder (not just `SKILL.md`) into a skills directory. The folder name must stay `concise-pr-description`.

<!-- harness:start -->
| Harness | User-wide (all repos) | One repo | Checked |
|---|---|---|---|
| Claude Code | `~/.claude/skills/` | `.claude/skills/` | [docs](https://code.claude.com/docs/en/skills), Nov 28 2026 |
| OpenAI Codex (CLI, IDE, ChatGPT desktop) | `~/.agents/skills/` (admin: `/etc/codex/skills`) | `.agents/skills/` (cwd up to repo root) | [docs](https://developers.openai.com/codex/skills), Nov 28 2026 |
| Cursor | `~/.cursor/skills/` or `~/.agents/skills/` | `.cursor/skills/` or `.agents/skills/` | [docs](https://cursor.com/docs/context/skills), Nov 28 2026 |
| OpenCode | `~/.config/opencode/skills/` (also reads `~/.claude/skills`, `~/.agents/skills`) | `.opencode/skills/` (also `.claude/skills`, `.agents/skills`) | [docs](https://opencode.ai/docs/skills/), Nov 28 2026 |
| Gemini CLI | `~/.gemini/skills/` or `~/.agents/skills/` | `.gemini/skills/` or `.agents/skills/` | [docs](https://geminicli.com/docs/cli/skills/), Nov 28 2026 |
| GitHub Copilot | `~/.copilot/skills/` or `~/.agents/skills/` | `.github/skills/`, `.claude/skills/`, or `.agents/skills/` | [docs](https://docs.github.com/en/copilot/concepts/agents/about-agent-skills), Dec 19 2026 |
| Pi | `~/.pi/agent/skills/` or `~/.agents/skills/` | `.pi/skills/` or `.agents/skills/` | [docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md), Dec 20 2026 |
| Others (Amp, Goose, Windsurf, Junie, etc.) | not checked | try `.agents/skills/` | unverified |

Notes:
- Older Codex builds used `~/.codex/skills/`. The current docs list only `.agents/skills`.
- Claude Code's docs list only `.claude/skills`, not `.agents/skills`, so Claude Code needs its own copy or symlink.

One copy that covers every harness above:

```sh
mkdir -p ~/.agents/skills ~/.claude/skills
cp -R concise-pr-description ~/.agents/skills/
ln -sfn ~/.agents/skills/concise-pr-description ~/.claude/skills/concise-pr-description
chmod +x ~/.agents/skills/concise-pr-description/scripts/*.sh
```
<!-- harness:end -->

For a team repo, commit it to `.agents/skills/concise-pr-description/` and add a `.claude/skills/concise-pr-description` symlink (or a copy, on Windows).

## Use

The skill triggers on requests like "open a PR", "write the PR description", or "this PR text is a wall of text". You can also call it explicitly by naming the skill in your request ("use concise-pr-description for this PR").

<!-- harness:start -->
Per harness: `/concise-pr-description` (Claude Code, Cursor), `$concise-pr-description` (Codex), `@concise-pr-description` (OpenCode), `/skill:concise-pr-description` (Pi). Gemini CLI and GitHub Copilot load a skill when the request matches it or names it.
<!-- harness:end -->

Screenshots are required for genuinely visual changes (UI, windows, TUIs, layout). Terminal output, log lines, exit codes, API responses, and test output go in fenced code blocks in Before/After, not screenshots.

You can run the scripts on your own (from the target repo, using this skill's directory path):

```sh
sh <skill-dir>/scripts/collect-pr-context.sh origin/main
sh <skill-dir>/scripts/check-pr-body.sh pr-body.md      # exit 1 on any FAIL
```

## Screenshot tools (optional, per situation)

`bash <skill-dir>/scripts/capture.sh doctor` lists what's installed and how to get what's missing. The usual set:

| Situation | Install |
|---|---|
| Terminal output | `freeze` + `rsvg-convert` (librsvg), or `aha` + Chrome/Chromium |
| TUIs | `vhs` (+ `ttyd`, `ffmpeg`) |
| Web | `npm i -D playwright` (it can use an installed Chrome) |
| Linux windows | Wayland: `grim` (+ `slurp`); X11: `maim` + `xdotool` (or ImageMagick `import`, or `scrot`) |
| CI without a display | `xvfb` (X11) or `sway`/`cage` with `WLR_BACKENDS=headless` |
| Boxes and labels | ImageMagick |
| Uploading images | gh 2.99 or later (`--attach`) |

Tested so far: Linux (terminal, vhs, web, X11/Xvfb, headless sway); macOS, Windows, Hyprland and mobile paths are written from documentation and not yet run.

## Validate

```sh
uv tool install "git+https://github.com/agentskills/agentskills#subdirectory=skills-ref"   # or clone and `uv tool install ./skills-ref`
skills-ref validate ./concise-pr-description
```

## Harness-specific extras (optional, not included)

<!-- harness:start -->

These aren't part of the open standard, and other harnesses ignore them:
- Claude Code: `disable-model-invocation`, `allowed-tools`, and other frontmatter extensions.
- Codex: `agents/openai.yaml` (display name, `allow_implicit_invocation`).
- OpenCode: `metadata.opencode/autoinvoke`.
<!-- harness:end -->

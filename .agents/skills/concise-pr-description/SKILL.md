---
name: concise-pr-description
description: Writes short, scannable pull request descriptions in a before/after shape instead of walls of text. Use when opening, writing, drafting, rewriting, or reviewing a PR, pull request, merge request, or PR description/body, when running gh pr create or gh pr edit, when a PR needs before/after screenshots, or when the user says the PR text is too long, AI-sounding, or a wall of text.
license: MIT
compatibility: Needs git and a POSIX shell (bash for capture.sh). Optional - gh 2.99+ (image upload), freeze + rsvg-convert or aha + Chrome (terminal shots), Playwright or Chrome (web), grim/maim/screencapture/PowerShell (windows), ImageMagick (boxes, labels).
metadata:
  author: Saadiq Horton
  version: "1.2.3"
  style-source: "Modeled on ThePrimeagen's automated Omarchy PRs (github.com/omacom/omarchy, Nov 2026). Not affiliated."
---

# Concise PR description

Write a PR description a reviewer understands in about 20 seconds: what was wrong, proof it is fixed, and how to see it yourself. The shape is modeled on ThePrimeagen's automated Omarchy PRs.

The default shape (bug fix). Use screenshots for visual changes, or fenced code blocks for terminal, log, API, or test output:

```markdown
<1-2 sentences: what the user does, what goes wrong, with the real output in backticks.>
<1 sentence: the file and the mechanism that causes it.>

## Screenshots

| Before | After |
|---|---|
| <before image or fenced output> | <after image or fenced output> |

## Reproduce

1. <exact action, keys or command in backticks>
2. <next action>
3. <what you see, ending with "instead of <what you should see>">
```

Optional sections, in this order, only when they have real content: `## More cases`, `## Also affected`, `## Related`, then `Fixes #N` lines.

## Scripts

Paths like `scripts/capture.sh` are relative to this skill's directory. Run them from the repository you are writing the PR for, using the full path to the skill's `scripts/` folder (for example `bash <skill-dir>/scripts/capture.sh doctor`).

- `scripts/collect-pr-context.sh`: base branch, commits, diffstat, issue references
- `scripts/capture.sh`: Before/After screenshots (terminal, web, windows, mobile), red boxes, `before-after`
- `scripts/capture.ps1`: window and screen capture on Windows
- `scripts/attach-images.sh`: prints the screenshot tables and the `gh --attach` command
- `scripts/check-pr-body.sh`: lints the finished PR body

## Workflow

Copy this checklist and tick it off as you go:

```
- [ ] 1. Gather the change
- [ ] 2. State before and after in one sentence each
- [ ] 3. Pick the shape
- [ ] 4. Write the title
- [ ] 5. Write the opening
- [ ] 6. Capture Before/After evidence (screenshots for visual changes; code blocks for text)
- [ ] 7. Write the steps
- [ ] 8. Add optional sections only if earned
- [ ] 9. Run the self-check and fix every FAIL
- [ ] 10. Deliver
```

(The checklist is for you while working. It never goes in the PR.)

### 1. Gather the change

Run the bundled script from the repo root (use the skill directory path, not a relative `scripts/` under the target repo). It prints the base branch, commits, diffstat, changed files, issue numbers it finds, and any PR already open for the branch:

```sh
sh <skill-dir>/scripts/collect-pr-context.sh            # base is detected
sh <skill-dir>/scripts/collect-pr-context.sh origin/dev # or name the base
```

If you can't run the script, use `git log --reverse --format='%h %s%n%b' origin/<base>..HEAD` and `git diff --stat` / `git diff` against that base (or `gh pr view --json baseRefName` to find it). Read the actual diff, not only the commit subjects. If the conversation already explains the bug (an issue, an error log, a user report), use it.

### 2. State before and after

Before writing anything, finish these two sentences for yourself:

- **Before:** "When you `<action>`, `<wrong result>`."
- **After:** "Now `<right result>`."

If you can't fill them in, you don't understand the change yet. Read more code, run the program, or ask the user. Don't paper over it with a longer description.

### 3. Pick the shape

| Change | Opening says | Evidence | Steps heading |
|---|---|---|---|
| Bug fix (default) | symptom, then cause | Before/After (screenshot if visual; fenced output if text) | `## Reproduce` |
| New feature or behavior | what you can do now that you couldn't, and where it lives | Before/After (or After only if nothing existed) | `## Try it` |
| Refactor, perf, internal | why it was worth doing; "no behavior change" if true | Before/After of code, timings, or output | `## Verify` (the command that proves it) |
| Docs, typo, dependency bump | one or two sentences | none | none |

Templates for each shape are in [assets/pr-template.md](assets/pr-template.md).

### 4. Write the title

- Imperative, plain English, and it names the **behavior after the change**: "Print the current background name on its own line", not "Fix bug in theme-bg-current".
- Aim for 72 characters or fewer. No trailing period, no emoji.
- Use a prefix like `fix:` only when the repo already uses Conventional Commits. Check `git log --oneline -20`.

### 5. Write the opening

- No heading above it. It is the first thing in the body.
- Sentence 1 (sometimes 2): what someone does and what goes wrong, with the concrete wrong output in backticks, e.g. "prints `TotoroINTRO` on one line".
- Last sentence: where and why, naming the file and the mechanism, e.g. "In `bin/omarchy-theme-bg-current`, the `perl` substitution that strips the extension also eats the trailing newline."
- At most 3 sentences and about 70 words. Name real files, commands, and values. Don't write "various", "some issues", or "improves".
- Don't write "This PR..." or restate the title.

### 6. Capture Before/After evidence

Screenshots are required for genuinely visual changes (UI, windows, TUIs, layout). Terminal output, log lines, exit codes, API responses, and test output go in fenced code blocks in Before/After, where they stay copyable and searchable. Skip both only when nothing can be seen (a pure refactor, docs, a dependency bump), and then say "no behavior change".

For screenshots, start with `bash <skill-dir>/scripts/capture.sh doctor`. Then capture both sides with one command when you can:

```sh
bash <skill-dir>/scripts/capture.sh before-after --base origin/main -- term -- 'bin/tool --flag'
```

Look at every image before using it: it must show the state the opening describes, the before shot must show the bug, and no secrets may be visible. Crop to the window or element, and box the key line with `capture.sh annotate`. Commands, web two-capture (do not use `before-after` for a live server), desktop, mobile, markup, and attach steps are in [references/screenshots.md](references/screenshots.md).

Only as a last resort, when capture is truly impossible, leave `<!-- TODO: before screenshot of <what> -->` in the table and tell the user which shot is missing. Never invent screenshots, output, or numbers.

### 7. Write the steps

- A numbered list a stranger can follow from a fresh start: open what, type what, press what. Put exact keys and commands in backticks.
- 3 to 6 steps. Fold setup into the first step when you can.
- The last step is the observation, phrased as "`<what you see>` instead of `<what you should see>`" for bugs, or "`<what you see>`" for features.
- Use the program's real names for menus, commands, and flags.

### 8. Add optional sections only if earned

- `## More cases`: other entry points the change fixes, each with a bold label and its own Before/After.
- `## Also affected`: one bullet per other file or place with the same problem. Each bullet must say whether this change fixes it or not.
- `## Related`: one bullet per issue or PR, saying in a few words why it's related, e.g. "- #7910, fixes the pop branch but leaves unpop untouched". Only link numbers you actually looked up.
- `Fixes #N` or `Closes #N` on their own lines at the very end, only for issues this change really resolves.

Leave these out:

- `Summary`, `Overview`, `Changes`, `Changes made`, `Motivation`, `Background`, `Impact`, `Testing`, `Test plan`, and `Notes` headings.
- File-by-file changelogs. The diff already shows them.
- Checkbox lists, emoji, bold on every other phrase, and headings below `##`.
- Restating the code, line counts, praise for the change ("robust", "comprehensive", "seamless"), and closing summaries.
- Test details. Put "how the test works" in the commit message. In the PR, at most one line under `## Verify` or one sentence in the opening, such as "Adds a test that fails without the fix."

A typical result is 100 to 250 words of prose, not counting tables and image links.

### 9. Run the self-check

Save the body to a file and run:

```sh
sh <skill-dir>/scripts/check-pr-body.sh pr-body.md
```

Fix every `FAIL`. Fix each `WARN` too, unless you can say why it doesn't apply. A missing-screenshot WARN should not fire when Before/After uses fenced code for text output. For docs, dependency, or chore PRs, run with `--kind docs`, `--kind deps`, or `--kind chore`. Then check by eye:

- Can a reviewer tell what was broken from the first two sentences alone?
- Does every claim about behavior have evidence or a step that shows it?
- Would deleting any sentence lose information? If not, delete it.

### 10. Deliver

- Show the user the title, the body, and the screenshots or fenced output.
- Open or edit the PR only when the user asked you to. Save the body as `pr-body.md` in the repo root, so its `.pr-assets/...` image paths resolve, then:
  - `gh pr create --title "<title>" --body-file pr-body.md --attach .pr-assets/<branch>/before-1.png --attach .pr-assets/<branch>/after-1.png [--draft]`
  - `gh pr edit <number> --body-file pr-body.md --attach ...` for an existing PR.
- With gh older than 2.99, or with no gh at all, use the URLs printed by `attach-images.sh branch --push` (once the user agrees), or print the body for the user to paste and tell them which PNGs to drag into the editor.

## Example

[omacom/omarchy#18822](https://github.com/omacom/omarchy/pull/18822) is the PR ThePrimeagen shows in the video at 8:12. dhh merged it (+58 −2). Its images are cropped terminal windows with red boxes around the key lines and short red captions:

```markdown
When the first subfolder `tdlm` builds a layout for has an apostrophe in its name, that window never gets its layout: `default/bash/fns/tmux` types `cd '<folder>' && tdl $ai $ai2` into the pane, the apostrophe ends the quote early, and bash sits waiting for a closing one. The agents are not quoted at all, so an agent command with spaces is split into two agents in every other window.

## Screenshots

| Before | After |
|---|---|
| ![before](https://github.com/ThePrimeagen/omarchy/blob/pr-assets/257b254e-ce93-4b8b-825f-300a66a18916/before-1.png?raw=true) | ![after](https://github.com/ThePrimeagen/omarchy/blob/pr-assets/257b254e-ce93-4b8b-825f-300a66a18916/after-1.png?raw=true) |

## Reproduce

1. Open a terminal with `Super + Return` and make two folders: `mkdir -p "/tmp/tdlm-test/it's-app" /tmp/tdlm-test/zebra`
2. Start tmux: `tmux`
3. Run `cd /tmp/tdlm-test && tdlm 'echo agent says hi'`
4. Window 1 is never split: it stays in `/tmp/tdlm-test`, with bash waiting for a closing quote. The `zebra` window gets four panes instead of three, and one of them prints `bash: command not found: agent`.

## More cases

**An agent command with spaces, in the `zebra` window**

| Before | After |
|---|---|
| ![before](https://github.com/ThePrimeagen/omarchy/blob/pr-assets/257b254e-ce93-4b8b-825f-300a66a18916/before-2.png?raw=true) | ![after](https://github.com/ThePrimeagen/omarchy/blob/pr-assets/257b254e-ce93-4b8b-825f-300a66a18916/after-2.png?raw=true) |

## Related

- #18548: the same change, already open
- #8034: makes the same `%q` change to both lines, inside a larger change that makes the agent optional
```

There are more annotated examples, and the anti-patterns they replace, in [references/style-guide.md](references/style-guide.md).

## Gotchas

- **Agents drift long.** After the first draft, cut it by a third. The usual offenders are a second "why" paragraph, steps that narrate instead of instruct, and a closing recap.
- **Evidence from the wrong build.** Capture "before" on the base branch, not on your branch with the fix reverted by hand, and "after" on the final commit.
- **Image URLs that break.** Links to a branch that later gets deleted break the images. Prefer `gh --attach`, or keep the `pr-assets` branch until the PR is closed.
- **Unreadable shots.** A full 4K desktop shrunk into a table cell is unreadable. Crop to the window or element, capture at `--scale 2`, and box the key line.
- **Public images.** Screenshots on a public fork or PR are public. Check for tokens, emails, hostnames, and other open windows before attaching.
- **Big PRs.** If you need more than one opening paragraph to explain the change, the PR is probably several changes. Suggest splitting it before writing a long body.
- **Repo templates win.** If the repo has `.github/pull_request_template.md`, keep its required headings and fill each one in this tight style. Don't drop sections a maintainer asked for. If the checker FAILs on one of those required headings, keep the heading and ignore that FAIL.

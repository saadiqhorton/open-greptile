# Style guide: annotated examples

## Contents
- Where the style comes from
- Anatomy, line by line
- Annotated real examples
- The anti-pattern: the same author, two weeks earlier
- Rewrite moves

## Where the style comes from

ThePrimeagen built an agent harness (Oligarchy) that reproduces Omarchy bugs in QEMU virtual machines, writes a fix, and opens a PR "with pictures and the exact A -> B story" ([X, Nov 3 2026](https://x.com/ThePrimeagen/status/2117684240997367832)). In his video "No AI Slop Manifesto" ([8:06-8:36](https://youtu.be/i1IbHVstmH4?t=486)) he explains the format: two lines saying what happens, a screenshot of what was and what will be, and simple reproduction steps, "because I know for a fact that LLMs love making walls of text".

Between Nov 13 and Nov 19, 2026, 92 of his PRs on [omacom/omarchy](https://github.com/omacom/omarchy/pulls?q=is%3Apr+author%3AThePrimeagen) used this shape. Their median length is 172 words including image markup, and the opening paragraph has a median of 40 words. The quotes below are short excerpts. Follow the links for the full text.

## Anatomy, line by line

| Part | Rule | From #18797 |
|---|---|---|
| Title | Imperative, names the behavior after the fix | "Exit 1 when a command that needs an argument is run without one" |
| Opening, sentence 1 | User action, then the wrong result, with the concrete value | "...prints its usage and exits 0, so a script reads it as success when nothing was sent." |
| Opening, sentence 2 | File and mechanism | "The dispatcher in `bin/omarchy` shows the command's help in place of running it and returns 0..." |
| `## Screenshots` | One Before/After table (images if visual; fenced code if text) | before-9.png and after-9.png |
| `## Reproduce` | Numbered steps with exact keys, ending on the wrong observation | "3. The usage ... prints, followed by `EXIT:0`." |
| `## More cases` | Bold label plus another table | "**`omarchy font set` with no font name**" |
| `## Related` | `#N` plus a few words on why | "#16944 makes the dispatcher refuse a mistyped subcommand..." |

## Annotated real examples

**[#18822](https://github.com/omacom/omarchy/pull/18822), merged by dhh, +58 −2. This is the PR shown in the video at 8:12.**
- The opening is one paragraph covering two bugs, each with its mechanism.
- The images are 1280x800 screenshots of the test VM: terminal windows over the wallpaper, with 3px red boxes around the key lines and red-on-black captions such as "window 1: one pane, still in /tmp/tdlm-test".
- `## Reproduce` has 4 steps.
- `## More cases` has a bold label ("An agent command with spaces, in the `zebra` window") and a second Before/After table.
- `## Related` explains how #18548 and #8034 overlap with it.

GitHub shows each image at about 370 px wide in the table, so the boxes and captions are what keep it readable. `scripts/capture.sh annotate` reproduces that markup.

**[#18790](https://github.com/omacom/omarchy/pull/18790), merged, +8 -1.** The minimal form: opening, Screenshots, and Reproduce only. The symptom is shown as the literal broken output `TotoroINTRO`, so nobody has to imagine it.

**[#18818](https://github.com/omacom/omarchy/pull/18818), merged, +23 -2.** The opening names both affected files ("both `default/bash/fns/tmux` and `default/bash/fns/herdr` keep only the first word of the command"). `## Related` points to #8920 and says how it differs: "about pane-count validation rather than the command".

**[#19466](https://github.com/omacom/omarchy/pull/19466), +1 -1.** A one-line fix still gets evidence and steps. The last step is a runnable check: "Run `wl-paste; echo ---; wl-paste --list-types; echo END`."

**[#19451](https://github.com/omacom/omarchy/pull/19451), +284 -24.** A bigger change in the same short shape. The size goes into the diff, not the prose. `## Related` lists three PRs and issues, each with its reason, and it ends with `Fixes #7721` and `Fixes #9410`.

**[#18792](https://github.com/omacom/omarchy/pull/18792), merged.** `## Also affected` lists the same bug in other scripts and is honest about scope: "This change does not fix it."

**[#19486](https://github.com/omacom/omarchy/pull/19486).** `## More cases` shows the same fix across VSCode, Alacritty, and Dropbox as three labelled Before/After tables, with no extra prose.

## The anti-pattern: the same author, two weeks earlier

His Nov 3-6 PRs used `## What changes / ## Verification / ## Screenshots`, ranging from 350 to more than 2,800 words. One example is [#17900](https://github.com/omacom/omarchy/pull/17900), which has nested bullets explaining every script, a long "why it happens, in the code" section, and a verification log. By Nov 13 the harness had switched to the short shape above. The bundled `check-pr-body.sh` passes 90 of his 101 PRs and fails all 9 long-form ones.

The typical agent wall of text looks like this:

```markdown
## Summary
This PR addresses an issue where ... comprehensive ... robust ...
## Changes
- Updated `a.sh` to ...
- Modified `b.sh` to ...
- Added tests for ...
## Testing
- [x] Ran unit tests
- [x] Manually verified
## Impact
This change improves reliability and user experience ...
```

It has a heading for every topic, a changelog of the diff, checkboxes that prove nothing, and no picture of the bug.

## Rewrite moves

1. Collapse Summary, Motivation, and Impact into the two-sentence opening: symptom, then cause.
2. Delete Changes. The diff shows it. Keep a file name only where it explains the cause.
3. Replace Testing with evidence (Before/After) plus steps a reviewer can run.
4. Turn "improves reliability" into the concrete observable, such as "exits 1 instead of 0".
5. Move test internals into the commit message.
6. End when the facts end. No recap.
7. Don't screenshot plain text. Paste terminal output, logs, exit codes, API responses, and test output in fenced code blocks.

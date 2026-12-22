<!--
Generate the Screenshots / More cases tables with: sh scripts/attach-images.sh
(after scripts/capture.sh before-after ...). The tables below show the shape.
Use image tables for visual changes (UI, windows, TUIs, layout). For terminal
output, logs, exit codes, API responses, or test output, use the text-output
block with fenced code instead of screenshots.
concise-pr-description templates. Copy ONE block below, fill it in, and delete
everything else, including these comments. Leave out any optional section that
has no real content.
-->

<!-- ===== Bug fix (default) ===== -->
When you <action, with the command or keys in backticks>, <wrong result, with the literal output in backticks>. In `<path/to/file>`, <mechanism that causes it>.

## Screenshots

| Before | After |
|---|---|
| ![before](URL_BEFORE) | ![after](URL_AFTER) |

## Reproduce

1. <first action>
2. <next action>
3. <observation> instead of <expected>.

## More cases

**<other entry point>**

| Before | After |
|---|---|
| ![before](URL) | ![after](URL) |

## Also affected

- `<other/file>`: <same problem>; fixed by this change too. / This change does not fix it.

## Related

- #<n>, <why it is related, in a few words>

Fixes #<n>

<!-- ===== Bug fix (text output: logs, exit codes, API, tests) ===== -->
When you <action, with the command or keys in backticks>, <wrong result, with the literal output in backticks>. In `<path/to/file>`, <mechanism that causes it>.

## Before / After

**Before**

```
<literal output or exit code>
```

**After**

```
<literal output or exit code>
```

## Reproduce

1. <first action>
2. <next action>
3. <observation> instead of <expected>.

<!-- ===== New feature ===== -->
You can now <new capability> from <where it lives>. Before, <what you had to do instead, or that it was not possible>.

## Screenshots

| Before | After |
|---|---|
| ![before](URL_BEFORE) | ![after](URL_AFTER) |

## Try it

1. <first action>
2. <next action>
3. <what you see>.

<!-- ===== Refactor / perf / internal ===== -->
<Why this was worth doing, in one sentence>. <What moved or changed, in one sentence>; no behavior change.

## Before / After

| | Before | After |
|---|---|---|
| <metric, e.g. startup time> | <value> | <value> |

## Verify

1. Run `<test or benchmark command>`.
2. <expected result>.

<!-- ===== Docs / typo / dependency bump ===== -->
<One or two sentences: what changed and why.>

# 06 — UI design

> **Superseded (2026-12-10).** The dashboard now follows the dark, 4 px system below; it is the only theme. The "Observed" sections after it describe the earlier forest/lime/warm-grey surface and are kept as history. Tokens live in `src/dashboard/styles.css`; DM Sans and Space Mono are self-hosted in `src/dashboard/fonts/`.

## Intended: Greptile-parity design system (dark, 4 px)

Palette (roles): canvas #0a0a0b; panel #0f0f11 (sidebar, list, code); raised #151518 (hover, selected row, inputs); line #222226 (every separator), line-strong #333339 (inputs, cards); text #ededef, text-2 #a1a1aa, text-3 #7e7e88 (>=4.6:1 on canvas). Accent mint #28e99f, used for exactly one primary action per screen and for focus rings; text on it #03140d. Severity as coloured text, not badges: P0 #ff5c5c, P1 #ff9d42, P2 #e8c547. State text: ok #3dd68c, err #ff6b6b, running #7aa2ff. Diff: added bg rgba(61,214,140,.11) + 2px bar #2fb577, removed bg rgba(255,92,92,.12) + 2px bar #e04f4f.

Type: DM Sans for UI, Space Mono for code, identifiers, PR numbers, paths, counts. Scale 11 (labels, kbd, column heads) / 12 (meta, mono rows) / 13 (body, table titles) / 14 (summary, section heads) / 15 (finding title) / 20 (PR title) / 32 (confidence, empty-state heading). Weights 400/500/600 (700 only for mono severity and the score).

Density: 4 px spacing unit; list rows 52 px (two lines, 13/11.5); sidebar items 28 px; controls 28 px (inputs 32 px); tabs 36 px; top bar 40 px; diff lines 20-21 px.

Shapes: radius 4 px on everything (inputs, buttons, cards, chips, segmented control, checkboxes 3 px). 1 px hairlines, no shadows, no gradients, no nested cards. Selection is a raised fill plus a 2 px white bar; the only coloured fill on a screen is the one mint button.

Code surface: the diff sits on the canvas, mono 12-12.5 px, two number columns, +/- gutter, tinted line bars, syntax colours muted (purple keywords, amber strings, orange numbers) and flattened inside add/remove lines. Findings are cards that contain their own mini diff (path:line header, diff, title, explanation, fix line) and are anchored again inline under the line in the full diff.

---

There are no reference images. Everything under **Observed** was extracted on 2026-11-29 from the shipped dashboard (`src/dashboard/styles.css`, the components in `src/dashboard/`). It is the design language to keep. Do not replace it with a generic SaaS look. **Intended** lists only changes that a ticket has approved.

## Observed

### Mood and motifs

- A quiet, dense review tool: a dark forest sidebar beside a pale, warm-grey green canvas. Accents come from one lime and one forest green. Nothing is saturated except status tones.
- Hierarchy comes from type weight, small uppercase eyebrows and 1 px hairlines, not from shadows or heavy cards. There is one card shadow (`--shadow-panel`) and it is very faint.
- Left accent bars mark emphasis: a 3 px left border on findings (by severity), on the PR summary (lime-green `#96b75f`) and on finding chat context (red `#c86b5f`). Selection uses a 2 px inset left shadow (`inset 2px 0 #6f9146`).
- No icon set. The few glyphs are text (`↗`, `←`, `·`) or CSS-drawn (the search icon, the three-bar brand mark, status dots). Placeholder marks are a 40 px rounded square holding a two-letter label ("PR", "AI").
- Copy says plainly where data lives ("Code stays out of Convex", "Review data stays with this instance"). Keep that tone.

### Color tokens (`:root` in `styles.css`)

| Token | Value | Use |
| --- | --- | --- |
| `--canvas` | `#f5f6f3` | page background |
| `--surface` | `#ffffff` | cards, review pane |
| `--surface-soft` | `#fafbf9` | merge-status band, footers |
| `--surface-selected` | `#f1f5ea` | selected/hover tint |
| `--border` | `#e4e8e1` | hairlines, card borders |
| `--border-strong` | `#d6ddd3` | stronger dividers |
| `--text` | `#202923` | body text |
| `--text-secondary` | `#46564a` | inbox row PR title |
| `--muted` | `#68756c` | secondary copy |
| `--quiet` | `#849087` | tertiary copy |
| `--text-faint` | `#879188` | inbox row byline |
| `--forest` / `--forest-hover` | `#203b2a` / `#2b4b35` | primary button |
| `--lime` / `--lime-soft` | `#c9e878` / `#edf5d8` | brand mark, header primary action, skip link, nav indicator |
| `--red` / `--red-soft` | `#a4473e` / `#fbefec` | error tone |
| `--amber` / `--amber-soft` | `#8a5d1e` / `#faf2df` | attention tone |
| `--green` / `--green-soft` | `#2d6940` / `#eaf4e9` | success tone |
| `--selected-line` | `#6f9146` | 2 px selection bar (inbox row, diff file tree); it was a literal in the inbox rule until P1-02 |
| `--code-surface` / `--code-border` / `--code-text` | `#f7f9f6` / `#e5e9e3` / `#35463a` | code blocks and inline code (T07) |
| `--code-keyword` / `--code-string` / `--code-number` / `--code-comment` / `--code-title` | `--green` / `--amber` / `--red` / `--quiet` / `--forest` | syntax highlight tokens (T07) |

- Sidebar: background `#17251c`, border `#26372a`, worker card `#1c2d22` on `#334437`, nav text `#bdc8bd`, active item `#2a3d2f` with a lime inset bar.
- Focus ring: `3px solid #83a944`, offset 2 px. Inputs on focus: border `#91a96b` plus a 3 px 17 % ring. Selection `#d9eda9`.
- Status tones use `data-tone="success|error|attention|neutral"` on `.badge` and `.inbox-status`: dark text on the matching `-soft` background. Neutral is `#526056` on `#eff2ee`.
- Finding severity bar: default amber `#caa75f`, `P0`/`P1` `#c86b5f`, `P2` `#91a98d`. The pre-P1-05 `high`/`critical`/`low` selectors stay for a stale response.
- Debt: many component rules still hardcode greys and greens (for example `#748078`, `#78847b`) instead of tokens. New code must use tokens; when a value has no token, add one to `:root` instead of writing a hex in a component or a `style` attribute.

### Typography

- Family: `Inter, ui-sans-serif, -apple-system, …`; mono: `"SFMono-Regular", Consolas, "Liberation Mono", monospace`. Root size 14 px. `font-synthesis: none`.
- Scale is small and dense: h1 `clamp(25px, 2.5vw, 33px)` / 690 / `-.045em`; PR title 19 px / 680; h2 17 px / 650; h3 15 px / 650; h4 13 px / 650; body copy 11–13 px; meta 9–10 px.
- Weights are fine-grained (550, 600, 640, 650, 680, 690, 720, 750). Headings use negative tracking (`-.02em` to `-.05em`).
- Eyebrows: 10 px, 750, `letter-spacing .105em`, uppercase, `#738077`. Gate labels and chat roles follow the same pattern at 9 px.
- Numbers that change (counts, scores) use `font-variant-numeric: tabular-nums`.

### Layout

- App shell: grid `210px | 1fr`. Sticky full-height sidebar (brand, nav, worker status and privacy note in the footer). Workspace padding `28px clamp(22px, 3.2vw, 48px) 48px`.
- Workspace header: eyebrow path (`OPEN GREPTILE / REVIEWS`), h1, one-line description, actions on the right.
- Reviews page is one card split into an inbox column and a review pane: `minmax(280px, .64fr) | minmax(580px, 1.8fr)`, min height 610 px. Full-bleed bands inside the pane (merge status, tabs) use negative inline margins equal to the pane padding (22 px).
- Settings: grid `minmax(220px, .75fr) | minmax(0, 1.6fr)` of cards.
- Breakpoints: 1260 px (narrower inbox), 1080 px (inbox stacks above the pane, settings go single-column), 720 px (sidebar becomes a top bar, merge gates stack, composer stacks). Honor `prefers-reduced-motion`.
- Spacing is irregular odd pixels (7, 9, 11, 13, 17, 23). Match neighbours rather than introducing a new scale.

### Components

- **Buttons** (`.button`): 34 px min height, radius 7 px, 11 px / 650, lift `translateY(-1px)` on hover. `.primary` is forest on light text; inside `.detail-actions` it becomes lime with dark text. `.secondary` is white with a `#dce2da` border. `.text-action` is an underlined 10 px link-style button. Disabled is 60 % opacity.
- **Inputs** (`input`, `select`, `textarea`): 36 px min height, radius 7 px, 12 px text, border `#dce2da`. Labels sit above in a grid with a 5 px gap.
- **Cards** (`.card`): 1 px `--border`, radius `--radius` (12 px), `--shadow-panel`. Do not nest cards; inside a card use hairline bands and left bars.
- **Badges**: radius 5 px, 10 px / 650, padding `4px 7px`, tone by `data-tone`. Status in the inbox adds a 6 px `currentColor` dot.
- **Inbox row**: repo/PR line, PR title (`--text-secondary`, 11 px, single-line ellipsis), sha + time, status + finding count, byline (`--text-faint`, 9 px), and a separate `↗` GitHub link.
- **Tabs**: underline tabs, 2 px `#658a3d` bottom border on the selected one, count pill. Arrow keys move between tabs (roving `tabIndex`).
- **Merge gates**: three columns (Conflicts, CI checks, Approvals), each an uppercase label, a toned badge and a 9 px note. No borders between gates.
- **Empty states**: `.feature-empty` (dashed border, left aligned, with an action) inside panels; `.review-select-state` / `.chat-welcome` (centered, with the two-letter mark) for whole-pane emptiness.
- **Messages**: `.message.error-message` (`role="alert"`) and `.success-message` (`role="status"`), radius 7 px, 11 px.
- **Rendered content** (T07): `<Markdown>` (`components/Markdown.tsx`, helpers in `markdown.ts`) renders the tour (`.tour-content`), assistant chat answers (`.chat-answer`; user messages stay plain `<p>`) and the PR summary (`.review-summary`, now a `div`) through `marked` and a private DOMPurify instance. Scripts, event handlers, `style`, forms, embeds, SVG and images are stripped (images could beacon review text to another host); links keep only `http(s)`, `mailto` and `#`, and open in a new tab with `rel="noopener noreferrer"`. `.markdown` rules keep the dense scale: h1/h2 15 px, h3 13 px, h4–h6 12 px, all 650; 9 px block gap; inline code on `--code-surface`. Fenced code and draft tests use `.code-block` (mono 11 px, `--code-*` tokens, horizontal scroll) with highlight.js token colours mapped to existing tones: keyword `--green`, string `--amber`, number `--red`, comment `--quiet` italic, title `--forest` 650.
  - Size cap (T10): output over 20,000 characters, or with more than 3,000 `<`, is not formatted at all. It renders `.markdown-capped`: a `.markdown-capped-note` sentence (muted 11 px, plainly saying how many characters there are), the first 4,000 characters as source in a `.code-block`, and a `.button.secondary` "Show all N characters" / "Show less" control. The cap keeps the `.markdown` wrapper class, so the tour, chat and summary keep their look.
- **Diagram** (T07, P1-08): `.review-diagram` (`.review-addon` with an h4 "Change diagram") holds a `<figure class="diagram">`. The summary section calls it a sequence diagram; the dashboard source may be a `sequenceDiagram` as well as a flowchart. Mermaid loads lazily in its own chunk, themed from the `:root` tokens, with `securityLevel: "strict"` and `htmlLabels: false`. The SVG is shown as an `<img class="diagram-image">` (data URI), so it cannot run script or add inline styles or stylesheets to the page. The source sits in a "Diagram source" disclosure; on a render error the source shows directly under an error message.
  - Size cap (T10): a source over 4,000 characters is never handed to Mermaid (`data-state="oversized"`, so the mermaid chunk is not fetched). The same "Change diagram" section shows a `.subtle` note, the first 4,000 characters of the source in a `.code-block`, and the whole source in a collapsed "Full diagram source" disclosure.
- Accessibility is part of the look: skip link, `aria-current` nav, `aria-pressed` filters, live regions in chat, `sr-only` labels. Keep it.

### Code structure

- `main.tsx` only mounts `<App />`. `App.tsx` holds the shell and page switch. Components live in `src/dashboard/components/`, one per file, named after the component. Shared formatting helpers are in `src/dashboard/format.ts`; HTTP helpers and types are in `api.ts`.
- One global stylesheet, `styles.css`, with BEM-less descriptive class names. No CSS modules, no utility framework, no inline `style` attributes.

## Intended

- T06 (approved): no inline colors; they are CSS variables (`--text-secondary`, `--text-faint`) and classes. Done in T06.
- T07: done; see **Rendered content** and **Diagram** under Components. Assistant answers render in `.chat-answer` instead of `.chat-message p`.
- T08 (approved): deep links and a "load more" control in the inbox. Use `.button.secondary` for the control and keep the inbox row design.
  - Done in T08. URL state lives in search params, read and written by `src/dashboard/location.ts` with the History API (no router): `?page=settings`, or `?review=<job id>` plus `&tab=tour|chat`. Defaults (`reviews`, the `review` tab) are omitted. Page changes and clicking a review push a history entry; tab changes and the automatic selection replace the current one, so back/forward step between reviews and pages, not tabs. An unknown review id falls back to the automatic selection. Search and filters are not in the URL.
  - The inbox asks the worker for `GET /api/history?limit=N` (20 per page, at most 100, the Convex history window). "Load more reviews" is a full-width `.button.secondary` in `.inbox-load-more` below the list; it shows only while the worker reports `hasMore`, and focus moves to the first new row. A deep link to an older review loads pages until the review is found. Filter counts and "X of Y reviews" count the loaded pages.
- T10 (approved): the inbox explains its window. Once 100 jobs are loaded the "Load more" control is replaced by `.inbox-window-note` (10 px, `--muted`, hairline above it): "Only the newest 100 reviews are shown. This inbox is limited to the 100 newest jobs Convex keeps, so older reviews are not listed here." The note never shows while the whole history fits. Model output over the caps above is shown as source; nothing over a cap is ever formatted.
- P1-01 to P1-04 (approved): the reviewed diff is on screen. The review tabs become Review · Full diff · Code tour · Chat.
  - **Full diff**: a `.diff-viewer` inside a pane that fetches `GET /api/reviews/:id/files` when the tab is first opened. `.diff-layout` is a 190 px tree column beside the diff (`minmax(0, 190px) minmax(0, 1fr)`, one column at 720 px): the left `.diff-tree` lists changed files (`role="tree"`, roving tabindex, arrows/Home/End, Left/Right collapse/expand, Enter jumps; a status letter tinted by `data-status`: A `--green`, D `--red`, R `--amber`) and the right column stacks one `.diff-file` per file. A file header is a full-width `.diff-file-toggle` button (`aria-expanded`) with the path, `+n` and `−m`; the body is a `.diff-lines` list of `.diff-row`s with two gutters and a sign column, add rows on `--green-soft`, delete rows on `--red-soft`, hunk headers on `--surface-soft`, at the same 11 px mono scale as `.code-block`. Only `.diff-body` scrolls sideways, so the page never does.
  - **Findings in the diff** (P1-03): a `.finding-card` with the existing severity bar sits directly under the line it cites, indented to the code column, on `--surface-soft`; findings that cite a line or file the diff does not show go under "Findings outside the diff" below the files. The review-tab card gains a "View in diff" action.
  - **Deep links**: `?review=…&tab=diff&file=…&line=…`; the viewer expands that file, outlines the line or its finding and scrolls it into view. The outline uses `--forest`; nothing else about the tab bar changes.
  - **Tour** (P1-04): `.tour-content` keeps its panel, but a `### <changed path>` heading becomes a `.tour-section` whose `.tour-section-head` holds the path and a "View in diff →" text action, with the section's Markdown under it. A tour without matching headings renders as one Markdown block, as before.
  - **Chat** (P1-04): an assistant answer that cites `path:line` findings gains a "Jump to the diff" row of `.chat-finding-link` buttons under the answer; the answer itself is unchanged.
  - No restyle: the new rules use the existing tokens and the existing 11 px mono scale; no new shadows or radii were introduced. The one token added is `--selected-line` (`#6f9146`), which is the value the inbox selection bar already used as a literal.
- Not decided: dark mode, an icon set, and removal (as opposed to T10's scoping) of the unused legacy selectors in `styles.css` (`.metrics`, `.table-container table`, `.review-row-button`, `.sidebar`, `.layout` …). Ask before doing any of these.

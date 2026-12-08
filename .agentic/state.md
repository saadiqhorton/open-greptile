# state.md

This is the ledger for agents working across chat sessions. Read it first, then follow **Active phase**.

## Project

- Brief: Open Greptile is a self-hosted GitHub PR reviewer. It has a Node worker and a Convex job coordinator, and it keeps metadata only in Convex. See [README.md](../README.md).
- Specs: `.agentic/spec/` (`00-overview.md`, `06-ui-design.md`, `07-architecture.md`, `08-milestones.md`)
- Design spec: `.agentic/spec/06-ui-design.md` (Observed from the shipped UI on 2026-11-29; read it before any frontend ticket)
- Reference images: none

## Phases

| Phase | Path (relative to `.agentic/`) | Role |
| --- | --- | --- |
| 01 (adoption) | `.` | Adoption baseline on 2026-11-29 |

**Active phase:** `.`

## How to use this ledger

1. Resolve **Active phase**. If it is not `.`, work from that folder's `state.md`.
2. Read the spec files listed on the ticket you are about to implement.
3. Implement only the next unblocked ticket.
4. Update its status and the **Handoff** section before you stop.

After implementation, run `/review-code` with a fresh agent. It should write challenging test cases, check the acceptance criteria and run the full suite.

## Ticket backend

`local` (see `.agentic/config.md`).

## Done (existing)

This is what already works. It was observed in the code on 2026-11-29; do not turn it into tickets.

- GitHub webhook intake with HMAC verification and event filtering. Jobs are enqueued in Convex.
- Convex job queue:
  - one job per PR, head and comment
  - outdated revisions are marked superseded
  - 90 s leases with renew
  - exponential-backoff retry, failing after 5 attempts
  - rerun, and publish guarded by generation
  - metadata only, with a fixed list of error codes
- Hardened Convex worker HTTP API: bearer token compared in constant time, 4 KB body cap, strict validation.
- Review engine: git snapshots, FTS5 keyword context, five model providers (Ollama, OpenAI, Anthropic, Codex CLI, Claude Code CLI), and finding validation against source lines.
- Preview and automatic publishing modes, follow-up replies in comment threads, reactions fed back into prompts, project rules from `AGENTS.md` or `.greptile/rules.md`, review extras, related repos.
- Dashboard:
  - inbox with search and filters
  - review detail with publish and rerun
  - merge-status panel
  - code tour, PR chat, copy-fix-prompt
  - per-repo provider/mode settings and knowledge editing
- Demo mode with fixtures (`npm run demo:free`).
- Local CLI review (`npm run review`).
- Read-only MCP server on Convex (`list_recent_reviews`, `get_review_status`) with an OAuth consent page and bearer keys.
- Docker image and compose deploy.
- Tests: Vitest unit tests (review, subscription agents, worker jobs, webhook, Convex jobs) and a Playwright dashboard spec. The last recorded Playwright run passed (`test-results/.last-run.json`).

## Known bugs and debt

No TODO or FIXME comments were found in `src/` or `convex/`. The items below are observed debt, not confirmed bugs.

- There is no lint or format tooling. CI exists (T01) but has not run on GitHub yet.
- `vite.config.ts` doesn't register `@vitejs/plugin-react`, even though it is a dev dependency.
- Many rules in `styles.css` still hardcode greys/greens instead of tokens, and several legacy selectors are unused (listed in `06-ui-design.md`).
- The inbox pages up to 100 jobs (T08) because Convex `jobs.history` returns only the 100 newest; going further needs Convex cursor pagination. In demo mode, filter counts cover only the loaded pages.
- Convex `claim` scans at most 24 jobs per call, so a backlog drains slowly. `history` and `listRecent` sort by `_creationTime`, not `updatedAt`.
- The `repository_disabled` error code exists, but Convex has no repo-settings table; repo settings live on the worker.
- `npm test` run from the main checkout also picks up test files inside `.claude/worktrees/`. Run `npx vitest run --exclude '.claude/**'`, or remove finished worktrees.
- The main JS bundle is 387 kB after T07 (it was 251 kB). Mermaid adds lazy chunks of about 5.7 MB in all, and Vite warns about chunk size for those chunks only.
- GitHub review-thread replies (`answerThread` in `github.ts`) still answer from the diff hunk only; they don't use the T05 retriever.

## Baseline review

- Test commands: `npm run check`, `npm test`, `npm run build`, `npm run test:browser`
- Lint / format commands: none configured
- Result: **pass**
  - `npm run check`: exit 0
  - `npm test`: 5 files, 23 tests passed
  - `npm run build`: ok, 251 kB JS
  - `npm run test:browser`: 5/5 passed
- Last run: 2026-11-29 on Node v24.20.0 (macOS)
- Notes:
  - The first browser run failed 4/5 because Playwright's bundled Chromium wasn't downloaded (`~/Library/Caches/ms-playwright` was absent). It passed with `DASHBOARD_CHROMIUM_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`. The alternative is `npx playwright install chromium`, which T01 needs in CI anyway.
  - There is no lint or format step to run.
  - This was a baseline only. No ticket was implemented, and no challenge tests were added; the core invariants they would target are T02's scope.

## Tickets

| ID | Title | Status | Blockers | Specs to read | Layer |
| --- | --- | --- | --- | --- | --- |
| T01 | CI workflow for check, test, build, browser | done (reviewed 2026-11-29; first GitHub run pending) | baseline review | 07, 08 | backend |
| T02 | Automated deployment checks from the README | done (2026-12-07; not reviewed) | T01 | 00, 07, 08 | backend |
| T03 | Docker compose smoke test | done (2026-12-07; not reviewed; never run, no Docker locally) | T01 | 07, 08 | backend |
| T04 | Semantic index of repo snapshots on the worker | done (2026-12-07; not reviewed) | T01 | 00, 07, 08 | backend |
| T05 | Hybrid retrieval in review context and PR chat | done (2026-12-07; not reviewed) | T04 | 00, 07, 08 | backend |
| T06 | Dashboard design spec and component split | done (reviewed 2026-11-29) | baseline review | 06 (create), 07, 08 | frontend |
| T07 | Markdown and diagram rendering in tour, chat and extras | done (2026-12-07; not reviewed) | T06 | 06, 08 | frontend |
| T08 | Deep links and inbox pagination | done (2026-12-07; not reviewed) | T06 | 06, 07, 08 | frontend |

### T01 — CI workflow for check, test, build, browser

- Status: done. Implemented and reviewed 2026-11-29. It has not run on GitHub yet: `origin` (`github.com/saadiqhorton/open-greptile`) was added 2026-12-07, but the push failed because this Mac has no stored GitHub credentials.
- Blockers: baseline review recorded
- Specs: `07-architecture.md`, `08-milestones.md`
- Layer: backend (tooling)
- Acceptance criteria:
  - [x] `.github/workflows/ci.yml` runs on Node 24 with `npm ci`, then `check`, `test`, `build` and `test:browser` (installing Playwright Chromium), on push and PR.
  - [x] It needs no secrets; the browser tests use demo mode.
  - [x] The README Verify section mentions CI.

### T02 — Automated deployment checks from the README

- Status: done 2026-12-07 (commit `4a0ad5d`). Not reviewed.
- Blockers: T01
- Specs: `00-overview.md`, `07-architecture.md`, `08-milestones.md`
- Layer: backend
- Acceptance criteria:
  - [x] A test shows that a PR changing a contract used by an unchanged caller pulls that caller into context and produces a finding (with a fake provider).
  - [x] A test shows that a clean PR publishes no findings.
  - [x] A test shows that a duplicate webhook delivery does not enqueue or publish twice.
  - [x] A test shows that a lease expiring during a simulated worker restart gets reclaimed and the job completes once.
  - [x] All four run in `npm test`. Any check that can't be automated is documented as a manual script in the README.
- Notes:
  - `src/worker/deployment.test.ts` drives a signed webhook through the real intake, the Convex routes and queue (in-process via `convex-test`), `processJob` and the review engine. Only GitHub is faked, and the model is a fake Ollama server.
  - The agent checked that the tests can fail: removing the `enqueue` duplicate guard broke test 3, and removing the `activeLease` check broke test 4.
  - It lives in `src/worker/` (Node), not `convex/` (edge-runtime), because it needs git and `node:sqlite`.
  - A 4-step manual post-deploy script is in README → Verify → Deployment checks.

### T03 — Docker compose smoke test

- Status: done 2026-12-07 (commit `7d1ff20`). Not reviewed. **Never executed**, because Docker isn't installed on this machine.
- Blockers: T01
- Specs: `07-architecture.md`, `08-milestones.md`
- Layer: backend (deploy)
- Acceptance criteria (written, not run):
  - [x] A script or CI job builds the image and starts the worker in demo mode in the container. (`scripts/docker-smoke.sh`, `npm run test:docker`, CI job `docker-smoke`)
  - [x] The script confirms the dashboard answers on 4311.
  - [x] The container runs as `node` and the GitHub key is read from the secret path. (It hashes a dummy key read through the worker's own config.)
- Risks:
  - The compose override uses `!reset`, which needs Compose 2.24 or newer.
  - The secret mount may not be readable by `node` on the GitHub runner.

### T04 — Semantic index of repo snapshots on the worker

- Status: done 2026-12-07 (commit `4f16aae`). Not reviewed.
- Blockers: T01. The user confirmed Ollama plus OpenAI for embeddings, and cosine over Float32 BLOBs in `node:sqlite` for storage.
- Specs: `00-overview.md`, `07-architecture.md`, `08-milestones.md`
- Layer: backend
- Acceptance criteria:
  - [x] Source chunks for a snapshot are embedded and stored in the worker data dir, and updated incrementally by file hash.
  - [x] An `EMBEDDING_PROVIDER` setting (or similar) is documented in `.env.example` and the README.
  - [x] With no provider configured, nothing breaks and FTS5 stays the only retrieval.
  - [x] A test confirms that no embeddings or chunk text reach Convex.
- Notes:
  - Code: `src/review/semantic.ts` and `src/worker/semantic.ts`. The index is stored at `DATA_DIR/index/<owner>.<repo>.semantic.sqlite`.
  - Env vars: `EMBEDDING_PROVIDER` (`ollama`/`openai`/`none`), `EMBEDDING_MODEL`, `EMBEDDING_BASE_URL`, `EMBEDDING_API_KEY`.
  - The Ollama provider sends an optional bearer key, which should work for Ollama Cloud, but that path is untested.
  - Each job has a 3-minute embedding budget. A model or chunker change re-embeds everything.
  - Not tested against a real provider.

### T05 — Hybrid retrieval in review context and PR chat

- Status: done 2026-12-07 (commit `98e164b`). Not reviewed. The first agent was killed mid-way; a second agent reviewed and finished its uncommitted work.
- Blockers: T04
- Specs: `00-overview.md`, `07-architecture.md`, `08-milestones.md`
- Layer: backend
- Acceptance criteria:
  - [x] `context.ts` merges semantic hits with FTS5 hits, deduplicated, within the existing snippet budget.
  - [x] PR chat and the code tour use the same retriever.
  - [x] A test shows a semantically related file with no shared keywords is retrieved.
- How it works:
  - `retrieveContext(...)` in `context.ts` fuses the two hit lists with reciprocal rank fusion (k=60), keyword hits first.
  - Semantic hits are dropped if they are in changed files, have secret-looking paths, fail the policy, or overlap a better-ranked hit.
  - With no embedder, the result is identical to keyword-only retrieval.
  - Chat and tour go through `answerForReview` in `src/worker/chat.ts`.
- Behaviour change: chat and tour now always get keyword source context, even with no embedder (before, they saw only the diff and the review).
- Not tested: the non-demo chat/tour HTTP endpoints, and a real provider.

### T06 — Dashboard design spec and component split

- Status: done. Implemented and reviewed 2026-11-29 (see **T06 review**).
- Blockers: baseline review recorded
- Specs: create `06-ui-design.md` via `/design-principles` from the current UI; `07-architecture.md`
- Layer: frontend
- Acceptance criteria:
  - [x] `.agentic/spec/06-ui-design.md` exists.
  - [x] `main.tsx` is split into component files with no change in behavior. The Playwright spec still passes.
  - [x] The unused `PRChat` `review` prop and the redundant `Job` casts are removed. The inline colors become CSS variables.

### T07 — Markdown and diagram rendering in tour, chat and extras

- Status: done 2026-12-07 (commit `d00872e`). Not reviewed.
- Blockers: T06
- Specs: `06-ui-design.md`, `08-milestones.md`
- Layer: frontend
- Acceptance criteria:
  - [x] The tour, chat answers and summaries render sanitized Markdown.
  - [x] Diagram source renders as a diagram (for example Mermaid), with a fallback to source on error.
  - [x] Draft tests render as highlighted code.
  - [x] Playwright covers rendered output in demo mode.
- Notes:
  - New dependencies: `marked`, `dompurify` (a private instance), `highlight.js` (core plus 7 languages), and `mermaid` (loaded with `import()` when needed).
  - Images, SVG, styles and forms are stripped. The Mermaid SVG is shown as an `<img>` data URI, so the inline-style and single-stylesheet tests still hold.
  - `dashboard-rendering.browser.ts` has 7 tests, including an XSS payload.
  - Not tested: diagram types other than flowchart, and real model output.

### T08 — Deep links and inbox pagination

- Status: done 2026-12-07 (commit `52193d0`). Not reviewed.
- Blockers: T06
- Specs: `06-ui-design.md`, `07-architecture.md`, `08-milestones.md`
- Layer: frontend, plus a small worker `limit` param on `/api/history`. There is no Convex change.
- Acceptance criteria:
  - [x] The URL reflects the selected page, review and tab, and reloading restores them.
  - [x] The inbox loads more than 20 jobs on demand. The limit is 100, because of Convex `jobs.history` (see Known bugs and debt).
  - [x] Playwright covers the deep link and pagination.
- Notes:
  - URL format: `?review=<id>&tab=tour|chat` and `?page=settings`. The History API is used with no router.
  - PR-summary enrichment now covers every returned job. Jobs past 20 cache their summary for 10 minutes.
  - The demo now has 26 jobs, so two existing browser tests now expect 20 rows.

## Handoff

- Last agent: implement (Claude coordinator), T02, T03, T04, T05, T07, T08
- Date: 2026-12-07
- How it ran:
  - Each ticket was implemented by its own sub-agent in its own git worktree under `.claude/worktrees/`.
  - T02, T03, T04, T07 and T08 ran in parallel. T05 ran after T04 merged.
  - The coordinator merged each branch into `docs/adopt-agentic-engineering` with `--no-ff`. The only conflict was in README (T02 vs T03), resolved by keeping both texts.
  - A usage-limit stop and a session restart interrupted the agents. They were resumed from their saved worktrees; see T05's status for how it was finished.
- Verification on the merged branch (`npm run check`, then `npx vitest run --exclude '.claude/**'`, then `npm run build`, then `rm -rf .data/browser-demo && DASHBOARD_CHROMIUM_PATH=<system Chrome> npm run test:browser`):
  - check exit 0
  - 10 files, 49/49 unit tests
  - build ok
  - 26/26 browser tests
- Not verified:
  - the Docker smoke test (no Docker)
  - any GitHub Actions run (nothing has been pushed)
  - real embedding providers
  - live (non-demo) GitHub mode
- GitHub:
  - `origin` is `https://github.com/saadiqhorton/open-greptile.git`.
  - Before adding it, both branches and their history were scanned for secrets. The scan was clean: only `.env.example` placeholders and the smoke script's runtime dummy key.
  - The push failed because there are no git credentials on this Mac. The user needs to push, or set up `gh auth login` and `gh auth setup-git`.
- What remains:
  - Run `/review-code` for T02, T03, T04, T05, T07 and T08. None has had an independent review.
  - Push, then check the first CI run, including the `docker-smoke` job.
  - Remove finished worktrees: `git worktree remove` for each one under `.claude/worktrees/`.
- Review status: T01 and T06 reviewed 2026-11-29. T02–T05, T07 and T08 are awaiting review.

## T01 review

- Reviewer: a fresh general-purpose sub-agent with no implementation context, working from a fresh `git clone` in the scratchpad.
- Acceptance criteria: all three **pass**.
  - The workflow triggers, Node 24, step order and Chromium install match the ticket.
  - No `secrets.*` are referenced, `permissions: contents: read` is set, and the browser tests run in demo mode.
  - README.md line 70 mentions CI.
- Challenge checks the reviewer ran:
  - In a clean clone under `env -i PATH HOME CI=1`, real exit codes: `npm ci` 0, `check` 0, `test` 0 (23/23), `build` 0, `test:browser` 0 (5/5).
  - `npm test` again with an empty HOME, `GIT_CONFIG_NOSYSTEM=1`, `TZ=UTC` and `LANG=C.UTF-8`: 23/23. The git fixtures set their own identity.
  - `test:browser` again with no `.data`, `dist` or `test-results`: 5/5.
  - No `.skip`, `.only`, `.todo` or `fixme` anywhere in the tests.
  - The lockfile has Linux x64 bindings for esbuild, rolldown, the TypeScript 7 native binary and lightningcss, and `npm ls` exits 0.
  - Every relative import matches a tracked file's case exactly, which matters on Linux.
  - Playwright defaults with `CI=1` are fine.
  - The concurrency group does not let push and PR runs cancel each other.
- Fixes made during review, in `.github/workflows/ci.yml` and the spec:
  - The actions are bumped to `checkout@v5`, `setup-node@v5` and `upload-artifact@v5`. The v4 versions use the deprecated Node 20 action runtime.
  - The concurrency group is now `${{ github.workflow }}-${{ github.ref }}`.
  - `cancel-in-progress` is now `${{ github.ref != 'refs/heads/main' }}`, so runs on main are never cancelled.
  - `.agentic/spec/07-architecture.md` (Observed) no longer says there is no CI.
- Final checks after the fixes, in the main tree:
  - `npm run check`: exit 0
  - `npm test`: exit 0
  - `npm run build`: exit 0
  - `npm run test:browser`: exit 0, run with a fresh demo data dir and system Chrome via `DASHBOARD_CHROMIUM_PATH`
  - Lint / format: none configured
- Not verified:
  - a real GitHub Actions run
  - `playwright install --with-deps` on Ubuntu
  - the browser tests against Playwright's bundled headless shell; locally they ran against system Chrome
  - `setup-node` caching
  - that the `@v5` action tags resolve. Check this on the first push.
- Optional follow-ups, not filed as tickets: the Playwright config sets no `trace` or `screenshot`, so a failed CI run uploads very little. This fits naturally with T02 or T03.

## T06 review

- Reviewer: a fresh general-purpose sub-agent with no implementation context. It was told not to trust the commit message or the Handoff section.
- Acceptance criteria: all three **pass**.
  - `06-ui-design.md` exists. Its token table matches `:root` in `styles.css` value for value. Spot checks of type, buttons, inputs, badges, accent bars, layout and breakpoints matched the CSS.
  - The split has no behaviour change. With imports and `export` stripped, the new files concatenated in order differ from `1e2f234:src/dashboard/main.tsx` only in the intended edits: inline styles removed, the `review` prop dropped, and the `details` cast removed. `styles.css` is still imported once, in `main.tsx`, before render.
  - The `review` prop and the `Job` cast are gone. No `style=` and no hex colours remain in any TSX file.
- Challenge checks the reviewer ran:
  - It built `1e2f234` from a `git archive` copy and ran the old and new demo side by side. A Playwright comparison covered DOM, attributes, text, bounding boxes and every computed style, for 7 views at 1440, 1200, 1000 and 375 px. Layout was identical. The only differences were the two new class names, `datetime` milliseconds, and `background-position` serialized as `0% 0%` vs `0px 0px` on `.merge-status-grid`, which has no visual effect because there is no background image.
  - It worked through selector specificity against the 1260, 1080 and 720 px media queries for the three new merge-gate rules and the inbox spans. No mismatch.
- Tests added: `src/dashboard/dashboard-structure.browser.ts`, 9 Playwright tests, read-only demo fixtures, independent of order:
  - merge gates flush at desktop and stacked at 375 px
  - inbox title and byline use the tokens, and truncate
  - no inline `style` anywhere under `#root`; exactly one stylesheet
  - tab arrow-key navigation with a roving tabindex
  - finding chat context and prompts reach the worker
  - "Ask in PR chat instead" prefills a full-PR chat
  - filter and search counts
  - settings defaults and the knowledge-editor toggle
  - As a control, 7 of the 9 also pass against the old build. The two token/class tests fail there by design.
- Fixes during review: none to application code. One spec nit was corrected: the settings grid in `06-ui-design.md` now reads `minmax(0, 1.6fr)`, matching the CSS.
- Final checks, re-run in the main tree after the review:
  - `npm run check`: exit 0
  - `npm test`: 5 files, 23 tests passed
  - `npm run build`: ok
  - `rm -rf .data/browser-demo && DASHBOARD_CHROMIUM_PATH=<system Chrome> npm run test:browser`: 14/14 passed (5 existing, 9 new)
  - Lint / format: none configured
- Not verified: states the demo never produces (merge-status error, loading, a failed-job detail, a draft or closed PR, hover/focus states). Their code paths are textually unchanged. Live GitHub mode and non-Chromium browsers were not tested either.

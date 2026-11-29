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

- There is no CI, and no lint or format tooling.
- `vite.config.ts` doesn't register `@vitejs/plugin-react`, even though it is a dev dependency.
- In the dashboard:
  - the tour is plain text, not rendered Markdown
  - diagrams and draft tests are raw `<pre>`
  - many rules in `styles.css` still hardcode greys/greens instead of tokens, and several legacy selectors are unused (listed in `06-ui-design.md`)
- Only the 20 newest jobs get PR summary enrichment (`src/worker/main.ts:78`), and there is no pagination.
- Convex `claim` scans at most 24 jobs per call, so a backlog drains slowly. `history` and `listRecent` sort by `_creationTime`, not `updatedAt`.
- The `repository_disabled` error code exists, but Convex has no repo-settings table; repo settings live on the worker.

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
| T02 | Automated deployment checks from the README | todo | T01 | 00, 07, 08 | backend |
| T03 | Docker compose smoke test | todo | T01 | 07, 08 | backend |
| T04 | Semantic index of repo snapshots on the worker | todo | T01 | 00, 07, 08 | backend |
| T05 | Hybrid retrieval in review context and PR chat | todo | T04 | 00, 07, 08 | backend |
| T06 | Dashboard design spec and component split | implemented (awaiting review) | baseline review | 06 (create), 07, 08 | frontend |
| T07 | Markdown and diagram rendering in tour, chat and extras | todo | T06 | 06, 08 | frontend |
| T08 | Deep links and inbox pagination | todo | T06 | 06, 07, 08 | frontend |

### T01 — CI workflow for check, test, build, browser

- Status: done. Implemented and reviewed 2026-11-29. It has not run on GitHub yet because there is no `origin` remote.
- Blockers: baseline review recorded
- Specs: `07-architecture.md`, `08-milestones.md`
- Layer: backend (tooling)
- Acceptance criteria:
  - [x] `.github/workflows/ci.yml` runs on Node 24 with `npm ci`, then `check`, `test`, `build` and `test:browser` (installing Playwright Chromium), on push and PR.
  - [x] It needs no secrets; the browser tests use demo mode.
  - [x] The README Verify section mentions CI.

### T02 — Automated deployment checks from the README

- Status: todo
- Blockers: T01
- Specs: `00-overview.md`, `07-architecture.md`, `08-milestones.md`
- Layer: backend
- Acceptance criteria:
  - [ ] A test shows that a PR changing a contract used by an unchanged caller pulls that caller into context and produces a finding (with a fake provider).
  - [ ] A test shows that a clean PR publishes no findings.
  - [ ] A test shows that a duplicate webhook delivery does not enqueue or publish twice.
  - [ ] A test shows that a lease expiring during a simulated worker restart gets reclaimed and the job completes once.
  - [ ] All four run in `npm test`. Any check that can't be automated is documented as a manual script in the README.

### T03 — Docker compose smoke test

- Status: todo
- Blockers: T01
- Specs: `07-architecture.md`, `08-milestones.md`
- Layer: backend (deploy)
- Acceptance criteria:
  - [ ] A script or CI job builds the image and starts the worker in demo mode in the container.
  - [ ] The script confirms the dashboard answers on 4311.
  - [ ] The container runs as `node` and the GitHub key is read from the secret path.

### T04 — Semantic index of repo snapshots on the worker

- Status: todo
- Blockers: T01. Confirm the embedding provider and vector store with the user first (recommendations are in `08-milestones.md`).
- Specs: `00-overview.md`, `07-architecture.md`, `08-milestones.md`
- Layer: backend
- Acceptance criteria:
  - [ ] Source chunks for a snapshot are embedded and stored in the worker data dir, and updated incrementally by file hash.
  - [ ] An `EMBEDDING_PROVIDER` setting (or similar) is documented in `.env.example` and the README.
  - [ ] With no provider configured, nothing breaks and FTS5 stays the only retrieval.
  - [ ] A test confirms that no embeddings or chunk text reach Convex.

### T05 — Hybrid retrieval in review context and PR chat

- Status: todo
- Blockers: T04
- Specs: `00-overview.md`, `07-architecture.md`, `08-milestones.md`
- Layer: backend
- Acceptance criteria:
  - [ ] `context.ts` merges semantic hits with FTS5 hits, deduplicated, within the existing snippet budget.
  - [ ] PR chat and the code tour use the same retriever.
  - [ ] A test shows a semantically related file with no shared keywords is retrieved.

### T06 — Dashboard design spec and component split

- Status: implemented 2026-11-29, awaiting `/review-code`.
- Blockers: baseline review recorded
- Specs: create `06-ui-design.md` via `/design-principles` from the current UI; `07-architecture.md`
- Layer: frontend
- Acceptance criteria:
  - [x] `.agentic/spec/06-ui-design.md` exists.
  - [x] `main.tsx` is split into component files with no change in behavior. The Playwright spec still passes.
  - [x] The unused `PRChat` `review` prop and the redundant `Job` casts are removed. The inline colors become CSS variables.

### T07 — Markdown and diagram rendering in tour, chat and extras

- Status: todo
- Blockers: T06
- Specs: `06-ui-design.md`, `08-milestones.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] The tour, chat answers and summaries render sanitized Markdown.
  - [ ] Diagram source renders as a diagram (for example Mermaid), with a fallback to source on error.
  - [ ] Draft tests render as highlighted code.
  - [ ] Playwright covers rendered output in demo mode.

### T08 — Deep links and inbox pagination

- Status: todo
- Blockers: T06
- Specs: `06-ui-design.md`, `07-architecture.md`, `08-milestones.md`
- Layer: frontend. The worker `/api/history` paging param is in scope only if the UI needs it; otherwise split it into its own backend ticket.
- Acceptance criteria:
  - [ ] The URL reflects the selected page, review and tab, and reloading restores them.
  - [ ] The inbox loads more than 20 jobs on demand.
  - [ ] Playwright covers the deep link and pagination.

## Handoff

- Last agent: implement (Claude), T06
- Date: 2026-11-29
- What landed:
  - `.agentic/spec/06-ui-design.md`, written with `/design-principles` from the shipped UI (no reference images exist). It covers the **Observed** mood, tokens, type, layout, components and code structure, plus **Intended** notes for T06–T08 and the undecided items (dark mode, icon set, dead-CSS cleanup).
  - `src/dashboard/main.tsx` now only mounts `<App />`. `App.tsx` has the shell. `format.ts` has `dateFormat`, `jobStatus` and `statusTone`. One file per component in `src/dashboard/components/`: `WorkerStatus`, `GithubEvidenceLink`, `ReviewExtras`, `MergeStatusPanel` (exports the `MergeStatus` type), `CodeTour`, `PRChat`, `ReviewDetail`, `ReviewTable`, `RepositoryForm`, `KnowledgeForm`, `RepositorySection`, `WorkerSettings`.
  - Removed the unused `review` prop from `PRChat` and the `details` cast in `ReviewTable` (`Job` already has `title`, `author`, `changedFiles`).
  - There are no `style` attributes left. The inbox title and byline use the new `.inbox-row-title` / `.inbox-row-byline` classes with the new `--text-secondary` (`#46564a`) and `--text-faint` (`#879188`) tokens. The merge-gate overrides moved into three child-selector rules in `styles.css`; their specificity also beats the mobile media query, as the inline styles did.
- Verification:
  - `check` exit 0, `npm test` 23/23, `build` ok (251 kB), `test:browser` 5/5 (with `DASHBOARD_CHROMIUM_PATH` set to local Chrome).
  - A behaviour-equivalence check against a baseline captured before any change: a throwaway Playwright script drove the demo (every inbox row × review/tour/chat tabs, generated tour, finding chat, settings with the knowledge editor, 375/900/1440 px). It dumped `#root` HTML and computed styles of every element. After the pure split, the HTML and styles were byte-identical. After the cleanups, the only differences were the removed `style` attributes and the two new class names; computed styles were identical. The script was not committed.
- No sub-agents or worktrees were used. This is one refactor in one directory, verified in the main tree; parallel agents would have edited the same files.
- What remains: `/review-code` for T06 (and for T01, still unreviewed). After that, T07 and T08 are unblocked. Both must read `06-ui-design.md`.
- Review status: T01 and T06 not reviewed yet.

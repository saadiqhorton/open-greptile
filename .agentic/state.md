# state.md

This is the ledger for agents working across chat sessions. Read it first, then follow **Active phase**.

## Project

- Brief: Open Greptile is a self-hosted GitHub PR reviewer. It has a Node worker and a Convex job coordinator, and it keeps metadata only in Convex. See [README.md](../README.md).
- Specs: `.agentic/spec/` (`00-overview.md`, `07-architecture.md`, `08-milestones.md`)
- Design spec: `.agentic/spec/06-ui-design.md` (not written yet; run `/design-principles` before T07)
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
  - `PRChat` has an unused `review` prop
  - there are redundant `Job` casts (around `main.tsx:435`) and inline hardcoded colors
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
| T06 | Dashboard design spec and component split | todo | baseline review | 06 (create), 07, 08 | frontend |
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

- Status: todo
- Blockers: baseline review recorded
- Specs: create `06-ui-design.md` via `/design-principles` from the current UI; `07-architecture.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] `.agentic/spec/06-ui-design.md` exists.
  - [ ] `main.tsx` is split into component files with no change in behavior. The Playwright spec still passes.
  - [ ] The unused `PRChat` `review` prop and the redundant `Job` casts are removed. The inline colors become CSS variables.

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

- Last agent: implement (Claude), T01
- Date: 2026-11-29
- What landed:
  - `.github/workflows/ci.yml`: one `verify` job on `ubuntu-latest`, Node 24 with npm cache, `npm ci` → `check` → `test` → `build` → `npx playwright install --with-deps chromium` → `test:browser`. Triggers on every push and pull request, `contents: read`, per-ref concurrency cancel, 20 min timeout, uploads `test-results/` on failure. No secrets referenced.
  - README Verify section names the workflow and says it needs no secrets.
- Verification: all four commands passed locally with a stripped environment (`env -i`, only `PATH`/`HOME`/`CI`, fresh demo data dir, local Chrome via `DASHBOARD_CHROMIUM_PATH`): check exit 0, 23/23 unit tests, build ok, 5/5 browser. The lockfile includes the Linux native bindings (`@rolldown/binding-linux-x64-gnu`, `lightningcss-linux-x64-gnu`), so `npm ci` should work on the runner.
- Not done: the workflow has not run on GitHub; the repo has no remote. Push to a GitHub repo to get the first real run.
- No sub-agents or worktrees were used: the change is two files.
- What remains: `/review-code` for T01. Then T02, T03 (blocked on T01 until reviewed) or T06 (unblocked).
- Review status: T01 reviewed 2026-11-29, see **T01 review**.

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

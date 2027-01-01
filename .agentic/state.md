# state.md

This is the ledger for agents working across chat sessions. Read it first, then follow **Active phase**.

## Project

- Brief: OpenGreptile is a self-hosted GitHub PR reviewer. It has a Node worker and a Convex job coordinator, and it keeps metadata only in Convex. See [README.md](../README.md).
- Specs: `.agentic/spec/` (`00-overview.md`, `06-ui-design.md`, `07-architecture.md`, `08-milestones.md`)
- Design spec: `.agentic/spec/06-ui-design.md` (Observed from the shipped UI on 2026-11-29; read it before any frontend ticket)
- Reference images: none

## Phases

| Phase | Path (relative to `.agentic/`) | Role |
| --- | --- | --- |
| 01 (adoption) | `.` | Adoption baseline on 2026-11-29 |
| 02 (feature parity) | `phases/02-feature-parity` | Greptile parity except other Git hosts, planned 2026-12-21 |

**Active phase:** `phases/02-feature-parity`

### Parity goal run (started 2026-12-25)

Goal: match the publicly documented reference behavior, starting with Flowcheck. Branch: `feat/greptile-parity`. Matrix: `.agentic/spec/parity-matrix.md`, checked by `node scripts/check-parity-matrix.mjs`. Caps: 40 waves for the run, 3 attempts per row. User changed orchestration on 2026-12-25 after Claude's usage limit: Sol orchestrates Luna and DeepSeek V4.1 Flash workers. Product identifiers use OpenGreptile and Flowcheck only; configuration is `.opengreptile/` or `.opengreptile.json`, without old-name fallback.

Owner decision 2026-12-25: OpenGreptile is free and MIT-licensed open source. Billing, credits, subscriptions, seats, payment UI and paid-feature entitlement are out of scope. Review-depth/workload settings remain functional controls. Independent hosting and model-provider costs are not OpenGreptile billing.

| Wave | Agents | Purpose | Result |
| --- | --- | --- | --- |
| 1 | 14 docs + 4 code (Haiku 5.5) | Inventory Greptile's docs and the current code | 1,275 documented items |
| 2 | 32 (Haiku 5.5) | Map seven areas to code | done |
| 3 | 45 (Haiku 5.5) | Map the other seven areas | done; 97 wrong exclusions overturned |
| 4 | 16 tagging + 36 merging (Haiku 5.5) | Merge duplicates into matrix rows | 917 rows: 861 todo, 14 pass, 42 excluded |
| 5 | 12 Haiku 5.5 + 3 Sonnet 5.6, in two launches | Flowcheck modules and the .opengreptile/ config cutover | in progress |
| 6 | 7 Haiku 5.5 + 1 Sonnet 5.6 | Flowcheck routes and dashboard pages | in progress |
| 7 | 1 Haiku 5.5 + 2 Sonnet 5.6 | Flowcheck orchestration, build service, run viewer | in progress |
| 8 | Claude workers, interrupted by usage limit | Dashboard wiring and remaining-area planning | incomplete; no commit |
| 9 | Luna + DeepSeek V4.1 Flash recovery and corrective workers | Recover orchestration, driver, snapshots, forms/navigation; reconcile free-product matrix; build live progress artifact | required gate passed: typecheck, lint, 114 files / 1,602 tests, build; real Docker/browser journey smoke passed; dashboard forms still await HTTP integration |
| 10 | 4 implementation workers + 2 read-only reviewers (Luna + DeepSeek) | Shared runtime service, atomic simulations, publication, preview/comment triggers; parent HTTP composition | required gate passed: 115 files / 1,634 tests; real HTTP/Docker/browser smoke passed; independent review identified publication corrections |
| 11 | DeepSeek corrective workers and parent verification | Recording byte ranges, planner context, naming and evidence reconciliation | required gate passed: 116 files / 1,647 tests; real video seeking passed; matrix now 835 todo, 38 pass, 44 excluded; full browser run 145 passed / 8 failed |
| 12 | DeepSeek corrective workers; Luna unavailable after provider quota | Browser contract repairs, versioned default sandbox, publication and policy/diff ref corrections | required gate passed: typecheck, lint, 116 files / 1,692 tests and build, workspace LSP clean; new `:driver-v1` image built and passed real driver protocol; actual HTTP/Docker/browser journey stored one passed run with a VP9 1280×720 recording and history; publication edge fixture reproduced and fixed; full browser suite 152 passed / 1 failed, the one failure a new Flowcheck locator still being corrected (not green yet) |
| 13 | Corrective/replacement worker cohorts + parent proof, within one logical wave across multiple launches | Enforce Docker egress, rebuild driver-v2 snapshots, package the runtime and expose real model/browser evidence | gate 119 files / 1,775 tests and isolated browser 153/153 passed; subsequent review cleanup races were reproduced and corrected, with 64 runner/network tests and actual Docker cancellation/recovery proof |
| 14 | Two GPT Sol implementation workers + parent integration and independent reviews | Publish documented result sections, expose archived recordings and honor saved live progress | gate 120 files / 1,801 tests and UI 160/160 passed; actual two-recording history, saved-control reload and owned-loopback Octokit publication proofs passed; auth test port-allocation race reproduced and fixed without retries or weaker assertions |
| 15 | Three GPT Sol workers | Prove custom-flow editing, viewer keyboard/outcomes/layout and guided environment setup | all three stopped on the Codex usage limit after writing tests; parent salvaged the three browser files, fixed five test bugs and one real defect (any server error left the flow editor stuck on "Saving…"); 12/12 browser tests and the 1,801-test gate passed; FLOW-36/39/40/43/44/45/56 to pass |
| 16 | 11 Haiku 5.5 workers + 1 scout, then 3 Haiku fixers, orchestrated by Sonnet 5.6 | Test-only rows, status reactions, comment flow links, sidebar gate, repair/Memory links, CLI contract, MCP error codes; settings-surface inventory | gate 128 files / 1,862 tests, browser 191/191 (the last corrected file 11/11); matrix 83 pass / 790 todo / 44 excluded. Held: UI-6 (menu not view-aware), MCP-8 (auth/internal codes), CLI-19 (accepts SHAs), CLI-23 (incomplete exit untested), FLOW-70 (disabled control untested), CFG-7 (no dashboard layer). Session-only `task.agentModelOverrides` points task/sonic/scout at Haiku, reviewer at Sonnet; not saved |
| 17 | 7 Haiku 5.5 workers, orchestrated by Sonnet 5.6 | Dashboard review-settings layer under repository config, plus the held rows | gate 130 files / 1,886 tests, browser 193/196 then the 3 fixes passed 34/34 (inline styles, chat-focus selector, fixture); matrix 90 pass / 783 todo / 44 excluded. Open decision: strictness 3 means P0-only (CFG-4) or "no P2" (SET-1); left unchanged |
| 18 | 7 Haiku 5.5 workers, then a Sonnet 5.6 security review | `/v1` API foundation (bearer keys, RFC 9457 errors, pagination, whoami, repositories, key management UI), remaining settings controls, behaviour proofs, status toggles, docs | gate 134 files / 1,939 tests, typecheck/lint/build, browser 199 pass; matrix 109 pass / 764 todo / 44 excluded. Rows like API-8/43/52 are marked configurable although they are request parameters, so they cannot pass without a dashboard control: classification question for the owner |
| 19 | 6 Haiku workers + 1 test writer, orchestrated by Sonnet 5.6 | Greptile filter keys (default bot exclusion), instruction lists, review footer, skip status comment, repository ids, summary option proofs; two low security findings fixed | gate 136 files / 1,999 tests, browser 199/199; keyword-string follow-up 40/40 focused; matrix 129 pass / 744 todo / 44 excluded. Held for owner: TRIG-16/17 (indexing ignored files would send them to the model; reverted), SET-2 and OUT-36 (rows name `org.review.*` keys), OUT-11..14/29..32/49/50 (`collapsible`/`defaultOpen` keys and ER/class diagrams absent), OUT-48, API-43/48 |
| 20 | 5 Haiku workers, wired and gated by Sonnet 5.6 | CLI settings, API-key login/whoami, output formats, rule-file import, `/v1/custom-rules` applied to reviews, `opengreptile` command | gate 141 files / 2,084 tests, browser 199/199, live smoke of CLI and rules API; matrix 139 pass / 734 todo / 44 excluded. CLI flag rows are `Configurable: yes` and need an owner classification before they can pass |
| 21 | 3 Haiku workers, gated by Sonnet 5.6 | Worker-local MCP server over HTTP `/mcp` with API-key auth; rule, knowledge, repository and review read tools | gate 144 files / 2,133 tests, browser 199/199, live smoke (found and fixed demo job source); matrix 149 pass / 724 todo / 44 excluded |
| 22 | 4 Haiku workers, wired and gated by Sonnet 5.6 | `/v1` review and finding reads, auto-approve (off by default), learned suppression | gate 147 files / 2,164 tests, browser 199/199, auto-approve smoked over HTTP; fixed finding-state timestamps resetting each run and a failing verdict with nothing to post; matrix 164 pass / 709 todo / 44 excluded |
| handoff | owner decisions 2026-12-27 | reclassified 96 CLI/request rows to non-configurable; TRIG-16/17 excluded | matrix 183 pass / 688 todo / 46 excluded |
| 23 | 7 Haiku workers, wired by Sonnet 5.6 | Analytics page, review settings API, Greptile summary keys, Flowcheck-gated auto-approve, captioned walkthrough videos | gate 157 files / 2,267 tests, browser 202/202; matrix 187 pass |
| 24 | 7 Haiku workers and 1 Sonnet audit | on-demand COMMITS review, output controls, `enabled`/`autoReview`, `@bot review`, analytics filters, shortcuts; audit found defects in passed rows (CLI-23, CLI-89, MCP-30, TRIG-13/14/20 fixed; learning, approval, clean-summary and config-size defects reopened) | gate and browser suite pass; matrix 212 pass / 659 todo / 46 excluded |
| 25 | 7 Haiku workers, wired by Sonnet 5.6 | `/v1` DIFF and MERGE_REQUEST reviews, CLI commands over `/v1`, Repositories page, `R` to mark a file reviewed; comment types now survive the engine so type learning can fire | gate and browser suite pass; matrix 232 pass / 639 todo / 46 excluded |
| 26 | 9 Haiku workers and 1 Sonnet audit | `@bot review` instructions, approval and clean-check fixes, `get_analytics_overview`; a second audit reopened 20 rows and their fixes restored 14 | gate and browser suite pass; matrix 225 pass / 646 todo / 46 excluded |
| 27 | 5 Haiku workers; learning done by Sonnet 5.6 | learning from closed pull requests, rule CLI, enforced rules, approval tests, body limits | gate and browser suite pass; matrix 236 pass / 635 todo / 46 excluded |
| 28 | 5 Haiku workers, wired by Sonnet 5.6 | auto-approve filters with dashboard controls, `list_findings` and `get_code_review`, repository API proofs, CLI cancelled exit code | gate and browser suite pass; matrix 255 pass / 616 todo / 46 excluded |
| 29 | 4 Haiku workers and 1 Sonnet audit; audit fixes by Sonnet 5.6 | custom context in config and Settings, pull request MCP tools, key login from stdin; fixed stale approval after a failed review, skipped nested approval rules, dropped `enforced` flag, cancel exit code | gate and browser suite pass; matrix 262 pass / 609 todo / 46 excluded |
| 30 | 5 Haiku workers, wired by Sonnet 5.6 | API key roles (also enforced on `/mcp`), `fixWithAI` setting, deployment discovery; review comments fixed; ticket rows need a Jira/Linear connector | gate and browser suite pass; 267 pass, 604 todo, 46 excluded |
| 31 | 5 Haiku workers, wired by Sonnet 5.6 | analytics tabs, bug cards and PR metrics, custom rule fields, ER and class diagrams, auto-approve proofs; unwired config merge code dropped | gate and browser suite pass; 277 pass, 594 todo, 46 excluded |
| 32 | 3 Haiku workers and 1 Sonnet audit | opt-in summary on clean reviews, comment listing over MCP, local review `-b` and `--instructions`; audit fixes (tab keyboard access, unknown null keys, diagram prompt, network doc) | gate and browser suite pass; 289 pass, 582 todo, 46 excluded |
| 33 | 4 Haiku workers, wired by Sonnet 5.6 | risk levels with a dashboard cap and definitions, answers to `@bot` questions, comment search summaries, `custom-rules:read` | gate and browser suite pass; 300 pass, 571 todo, 46 excluded |
| 34 | 5 Haiku workers | proof sweep of todo rows against current code; summary default (OUT-49) confirmed as a real gap | 305 pass, 566 todo, 46 excluded |
| 35 | 4 Haiku workers, corrected by Sonnet 5.6 | rules CLI behaviour, review and findings filters, comment fields, strictness rejection; reverted a change that dropped inline comments for description targets | gate passes; 323 pass, 548 todo, 46 excluded |
| 36 | 2 Haiku workers and 1 Sonnet audit | audit fixes (same-titled comments, rerun findings, delete guards, SSH remotes), list JSON results, TTY paging, held-back file warnings | gate and browser suite pass; 324 pass, 547 todo, 46 excluded |
| 37 | 3 Haiku workers | changes reverted: they hid findings across a pull request, counted open comments as ignored, or added unused keys | no rows |
| 38 | 3 Haiku workers, wired by Sonnet 5.6 | merge time in history, comment completeness, later-commit addressed state, `review this draft` | gate and browser suite pass; 329 pass, 542 todo, 46 excluded |
| 39 | 3 Haiku scouts to re-audit, 3 Haiku workers, fixed by Sonnet 5.6 | rows already met, CLI rules and paging flags, `--include`, MCP search limit | gate passes; 345 pass, 526 todo, 46 excluded |
| 40 | Sonnet reviewer audit of the rows passed since wave 36, fixes by Sonnet 5.6 | rebase no longer marks findings fixed, directory-prefix patch leak, closing keeps addressed, pattern rules refused; CLI-54 and CLI-86 back to todo | 343 pass, 528 todo, 46 excluded |

Latest completed required gate (wave 14): typecheck, lint, 120 files / 1,801 tests and build passed. The corrected auth harness asks the worker for an OS-assigned port rather than releasing a reservation before binding; the actual worker announced its port, served the API, preserved the cross-origin 403 boundary and persisted a setting (`ephemeral-port-worker-after.json`). The earlier collision and the failing-before port-zero readiness are retained as evidence, not suppressed by retries. The Docker egress boundary, driver-v2 readiness and old-snapshot rejection evidence from wave 13 remain valid.

Actual environment scheduling and snapshot building passed (`observed-snapshot-build-after.json`, `snapshot-build-manifest.json`): root `.data/parity-real-model-proof-v5`, build `8c40fadc-e14b-48ca-b7b2-5d75f2d56e6a`. The proof verified an offline npm dependency, preserved HOME, writable copy-up volumes, redacted build variables with empty runtime values, actual network `none`, and BASE behavior returning `Not saved`. The unmodified configured OpenCode / `deepseek-v4.1-flash` composition then ran the behavioral HEAD change, clicked Save, grounded its passed check in `Saved OpenGreptile`, retained history and produced a 103.8-second VP9 recording (`real-model-flowcheck-after.json`, run `6ceecc3d-2ac0-4ba7-9ea9-3389815c0f0f`). No GitHub publication occurred. The separate actual scripted v2 entrypoint also installed the offline dependency, ran its browser with a managed proxy, clicked Save and recorded PNG/WebM evidence; its container and lease were removed (`scripted-browser-v2-after.json`).

The faithful presentation copy on loopback 4337 now contains two actual configured-model runs of the same saved flow: `6ceecc3d-2ac0-4ba7-9ea9-3389815c0f0f` (103.8-second video) and `06ce9b44-fb51-406a-a832-d07c51c20ffb` (6.84-second video). Both were selected, sought and played through History at 1440px and 375px (`history-two-actual-recordings-ui.json`); npm shot captures at 375/900/1440 were inspected. The second run emitted actual 0/1 and 1/1 progress. An intervening run skipped `awaiting_approval`; that result remains in `history-second-actual-model-before.json`. The actual dashboard saved Live progress Off through reload and restored its prior settings (`live-progress-dashboard-persistence.json`). The owned HTTP presentation explicitly sets `DASHBOARD_HTTPS_PROXY=false`; no production origin policy was weakened. Production report sections and no-report untested results passed the actual Octokit HTTP adapter against an owned loopback GitHub-protocol fixture (`publication-wave14-http.json`, `publication-wave14-zero-report-http.json`), not live GitHub publication. Independent cleanup/publication reviews found no remaining scoped defect; two history capitalization defects failed before and passed after. The read-only progress gallery on 4323 retains eight fixed proof artifacts and native range-seekable media. Historical shared-dist build interference is avoided by sequencing host builds and browser startup.

Historical evidence remains valid within its original boundary: wave 12's driver-v1 required gate and subsequent 153/153 browser result predate the correction. `service-driver-v1-smoke.json` and `demo-service-driver-v1-smoke.json` exercised checkout overlay, background app startup, a real click, a quote-grounded check, VP9 1280×720 recording and stored history with deterministic model fixtures, not live-model quality. `bodyless-admin-after.json`, `panel-simulation-before.json` / `panel-simulation-after.json`, `latest-viewer-deep-link.json` and `publication-edge-before.json` / `publication-edge-after.json` retain the earlier HTTP, panel, seeking and controlled-publication evidence (no live GitHub writes). The before-correction two-container probe (`egress-container-before.json`) proved the ordinary-bridge/proxy-env-only bypass: proxy 403 but direct Node fetch exit 0 to an owned disallowed host. The earlier host-to-target timeout (`egress-boundary-before.json`) was inconclusive, not proof. These are history, not current allowlist behavior; the physical after-proof and meaningful lifecycle/policy/proxy tests restore FLOW-52 and FLOW-53 to `pass`.

Matrix reconciliation preserves 917 rows: 827 todo, 46 pass, 44 excluded; Flowcheck has 34 pass, 37 todo and one billing exclusion. Wave 14 promotes FLOW-26/27/49/50/57/62/65/68 with named passing tests and actual surface evidence; no new exclusions. Wave 13 remains one logical wave across its corrective launches; current work is wave 15 of 40. Luna and DeepSeek agent-provider quotas are exhausted; GPT Sol is the session-only fallback, not saved routing, and the product's configured OpenCode / DeepSeek model is unchanged. No protected-path override has been used; explicit protected-path approval remains required before pending spec/test changes can be committed. Commit is blocked; the broader parity goal is incomplete.

## How to use this ledger

1. Resolve **Active phase**. If it is not `.`, work from that folder's `state.md`.
2. Read the spec files listed on the ticket you are about to implement.
3. Implement only the next unblocked ticket.
4. Update its status and the **Handoff** section before you stop.

After implementation, run `/review-code` with a fresh agent. It should write challenging test cases, check the acceptance criteria and run the full suite.

### Parity handoff (2026-12-27)

**Superseded: read [handoff.md](handoff.md)** (rewritten 2026-12-31). Status then: PR #32 merged as `c4a2f44` and PR #34 merged as `b14d736`; the matrix stands at 433 pass, 385 todo, 99 excluded. The text below describes the run at its 40-wave cap and its numbers are out of date.

The run reached its 40-wave cap. `node scripts/check-parity-matrix.mjs` reports 343 pass, 528 todo, 46 excluded. No row is marked blocked. The goal is not complete.

Remaining rows, grouped by what each group needs before work can start:

| Group | Todo rows | Needs |
| --- | --- | --- |
| Server subsystems: accounts and roles (ACC), review tiers (TIER), security review (SEC), knowledge base (KB), repositories (REPO), analytics (STAT) | 92 | design and storage work; ACC also gates role checks across API, rules and Flowcheck |
| External services: tickets (TICK), other Git hosts (GIT), agent plugins and fix-with-agent (PLUG, FIX) | 68 | credentials or third-party apps to verify against; consider excluding the other Git hosts |
| Self-hosted deployment (DEPL) | 74 | product decisions on Kubernetes, air-gapped and multi-service layouts |
| CLI, API, MCP | 163 | mostly invitations and members, onboarding, review creation options and analytics tools |
| Review output, triggers, config, rules, context, learning, auto-approve, settings, UI, Flowcheck | 131 | feature work; several need the decisions below, and the dashboard's pull request actions need wider GitHub App permissions |

Open product decisions:
- Strictness 3: P0 only (CFG-4) or "no P2" (SET-1). Strictness 1 and 2 currently behave the same.
- Should the strictest folder config apply to the whole pull request (CFG-5)? It conflicts with per-directory precedence (CFG-28).
- `--base` default: CLI-51 wants the default branch, CLI-88 wants exit 2 without `--base`.
- `org.review.*` key names (SET-2, OUT-36), the summary `collapsible` default (OUT-49), the `autoReview` default.
- Post the clean review summary by default (OUT-9, OUT-33, OUT-39).
- Let the dashboard approve, merge and close pull requests (UI-11 and the other shortcuts).

Behaviour changes to review before merge: Dependabot and Renovate are skipped by default; one thumbs-down silences a non-nitpick comment type; auto-approve exists (off by default); an invalid strictness now fails the review; `rules delete` needs a confirmation or `--force`; dashboard API keys can write review rules over `/v1` and `/mcp`.

Known limit: a fix made by amending a commit does not mark its finding addressed, because by date alone it looks like a rebase.

Not verified against real GitHub: review publication, skip comments, auto-approve, draft review on request (all exercised against fake HTTP or injected clients).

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

- There is no lint or format tooling. CI exists (T01) and runs on every push to `main` and every PR.
- `dashboard-sanitizer-challenge.browser.ts` ("very large and deeply nested input") fails on a machine under heavy load: its 20 s per-payload budget is exceeded by `manyTags` (50k `<b>` tags, 20–36 s). It fails the same way on `main` without T09. T10 covers the underlying rendering cost.
- `vite.config.ts` doesn't register `@vitejs/plugin-react`, even though it is a dev dependency.
- Many rules in `styles.css` still hardcode greys/greens instead of tokens, and several legacy selectors are unused (listed in `06-ui-design.md`).
- The inbox pages up to 100 jobs (T08) because Convex `jobs.history` returns only the 100 newest; going further needs Convex cursor pagination. In demo mode, filter counts cover only the loaded pages.
- Convex `claim` scans at most 24 jobs per call, so a backlog drains slowly. `history` and `listRecent` sort by `_creationTime`, not `updatedAt`.
- The `repository_disabled` error code exists, but Convex has no repo-settings table; repo settings live on the worker.
- `npm test` run from the main checkout also picks up test files inside `.claude/worktrees/`. Run `npx vitest run --exclude '.claude/**'`, or remove finished worktrees.
- The main JS bundle is 387 kB after T07 (it was 251 kB). Mermaid adds lazy chunks of about 5.7 MB in all, and Vite warns about chunk size for those chunks only.
- GitHub review-thread replies (`answerThread` in `github.ts`) still answer from the diff hunk only; they don't use the T05 retriever.
- A draft pull request creates one job per head. Without `reviewDrafts` it finishes `filtered` after the preflight (nothing is indexed, modelled or published), and the row stays as evidence in the inbox. The preflight reads `reviewDrafts` from the base commit and falls back to the intake's draft flag when the live pull omits it.
- Per-PR filter patterns are case-sensitive, like `.gitignore` on Linux, and `commentTypes`/`nitpickLevel` changes do not rewrite an already-stored review.
- The rule tester reads the policy from the newest reviewed job's head, and fetches the default branch head into the worker's bare clone when the repository has never been reviewed. It still answers `409 preview_unavailable`, now with a worker-side reason, when the default branch cannot be fetched (App not installed, no Contents read).
- Convex `pullRequests` does not track the current head's draft flag; the draft→ready promotion is a field on the job row, and the promotion-during-preflight race is closed in `finish` rather than by a second lookup.

### Pi Durable review-engine preview (2026-12-22)

Status: opt-in preview only; the existing engine remains the default and nothing here claims Pi is faster or adopted. Worker switch: `REVIEW_ENGINE=pi-durable-preview` together with `MODEL_PROVIDER=opencode` and `OPENCODE_PLAN=go`, which forces `preview` publication, skips semantic indexing and stores `durablePreview: true` on non-comment jobs (`src/worker/jobs.ts`). CLI switch: `npm run review -- --base <sha> --head <sha> --durable-preview [--durable-generation N]`, honoured only for an `opencode`/Go provider (`src/worker/cli.ts`). Sessions and their sqlite call/token ledger live under `DATA_DIR/durable-reviews` and are swept after 30 days (`src/review/durable-retention.ts`).

Publishing a preview review is refused with `409 preview_not_publishable` (`src/worker/main.ts`, `src/worker/store.ts`) and the dashboard disables the action. Limitation: the tool budget is 180000 bytes (`src/review/durable-review.ts`), while the measured replay needs at least 1878071 and 2242732 served diff bytes for PRs #23 and #24, so the large snapshots cannot be covered yet and the rollout decision is undecided.

## First-run doctor and diagnostics (2026-12-21)

- Status: implemented and independently reviewed 2026-12-18 by Astra 6.3; all six findings were fixed and verified in follow-up commits.
- What changed:
  - `npm run doctor` (`src/worker/doctor.ts` + `src/worker/doctor-checks.ts`) checks, in order: the config and every variable the chosen provider needs (including `ANTHROPIC_MODEL`), the private key (exists, PEM RSA, readable by this uid — the Docker `node` uid trap), the App end to end (JWT -> installation token -> installation account -> a real token call), `GITHUB_BOT_LOGIN` against the App slug, the webhook secret, the Convex deployment on `/worker/history` and the `WORKER_TOKEN` it accepts, a real model review of a tiny fixture diff, `DATA_DIR`, the dashboard port and `dist/`. Each line names the exact fix, no secret is printed, and the exit code is 1 when any check fails.
  - Diagnostics: `WorkerError`/`ReviewEngineError` carry a `detail`, every log and stored reason goes through `redact`, `processJob` names the failing stage and the provider/API message, permanent GitHub failures (401/403/404) are not retried five times, and the specific reason is stored on the worker and merged into `/api/history` as `failureReason` (shown in the review detail).
  - A schema-invalid model response is re-asked once with the validation errors and the failing field; a second failure reports the field (`provider_invalid_response` + detail).
  - `MODEL_PROVIDER` with an unknown value is a plain `Error` naming the valid values (`parseProviderName`), not a raw ZodError at import.
  - The draft preflight falls back to the intake's `draft` flag when the live pull omits the field.
  - The rule tester reads the default branch when the repository has never been reviewed, and a 409 carries the reason.
  - `store.ts` opens sqlite on first use with `busy_timeout`, so importing `WorkerError` no longer locks the database (test flakiness).
- Evidence:
  - `src/worker/doctor-checks.test.ts` (36 tests: each check against a fake, fixes named, no secrets printed)
  - `src/worker/config-schema.test.ts` (5: the friendly `MODEL_PROVIDER` error, including a real import in a subprocess that must not print a ZodError)
  - `src/review/providers.test.ts` (8: one repair with the field, a second failure, a fenced answer, no repair for an HTTP refusal, an unreachable provider)
  - `src/worker/policy-source.test.ts` (6: first review, rule tester output, reviewed head preferred, fallback, reasoned 409, bad names)
  - `src/worker/deployment.test.ts` (3 new: draft intake with no live draft field both ways, a GitHub auth failure logged once and not retried with `failureReason`, a provider 401 at the model stage)
  - `src/worker/redact.test.ts` (6)
- The docs/Compose pass that landed first already points at `npm run doctor` (README "First-run traps", `compose.live.yaml`); this branch is the script it names.
- Measured on this machine (2026-12-21, Node 22.23.5): `npm run doctor` with no `.env` exits 1, names the seven missing variables, the unset key, the unset webhook secret, the absent Convex site and the missing default model with `ollama pull qwen2.5-coder:7b`; with a generated key it also reports the real GitHub 404 for a bogus App ID, and with the installed `gpt-oss:20b-cloud` it reports the model's actual schema failure at `(root)` after the repair attempt.
- Not covered: no live App/Convex/Ollama that passes every check was available here, so the passing path of the App, Convex and model checks is exercised against fakes only. The Docker uid case is unit-tested, not reproduced with a root-owned key.

### Review 2026-12-18 (Astra 6.3), fixes

- P1 fixed in `40b29c9`: provider error bodies are redacted before truncation, and doctor output redacts details at the print boundary.
- P1 fixed in `f7c9b20`: the DATA_DIR check uses a UUID probe path with exclusive creation and removes only its own successful probe; tests preserve legacy sentinel and symlink targets.
- P1 fixed in `04f2827`: omitted live draft fields remain undefined, so webhook draft state is the fallback; explicit `false` still promotes a draft.
- P2 fixed in `9bf591b`: provider envelopes are shape-checked and malformed responses become non-retryable provider response errors.
- P2 fixed in `1b53125`: GitHub calls share a retry policy; network errors, 429 and 5xx retry, while other HTTP errors are permanent.
- P2 fixed in `4b1fde8`: the doctor validates the `/worker/history` JSON shape before accepting HTTP 200 as proof of a valid endpoint and token.
- Verification after integration on 2026-12-18: `npm run check` passed; `npm test` passed 345/345; `npm run build` passed; Playwright passed 104/107 using `/usr/bin/chromium`. The three failures were screenshot diffs at inbox 375px, findings 1440px and code 1440px; all functional browser tests passed. The initial browser attempt lacked Playwright's bundled Chromium, so the rerun used system Chromium and a fresh demo data directory. Docker was not rerun. No live credentials were used.
- The two passing challenge tests added during review remain in `src/worker/deployment.test.ts`. No temporary failing probes remain.

### First-run docs and Compose (2026-12-10)

The first-run audit (`ogr-first-run/audit/first-run.md`) compared a clean checkout with the README and the Compose path. This pass changed documentation, the Compose/CI plumbing and one static drift-guard test; no application code under `src/` or `convex/` was touched.

- `compose.yaml` is now the demo run and starts on a clean checkout with no `.env`, no key and no Convex deployment (`command` fixed to `--demo`, no `env_file`, no secret). The live worker is `compose.live.yaml`, layered with `-f compose.yaml -f compose.live.yaml`. `scripts/compose.smoke.yaml` stays, but its job narrowed: demo is the default, so the smoke override now only drops `.env` for the live phase of `npm run test:docker`.
- `compose.live.yaml` makes `.env` optional (`required: false`), so a live run without it starts a paused worker with a working dashboard instead of failing the project.
- `scripts/docker-smoke.sh` now runs both paths (clean-checkout demo, then the live override with a dummy key), refuses to run when something already answers on 4311, and on exit removes the image it built in addition to containers and volumes, printing the reclaimed size.
- `src/worker/docker-config.test.ts` (a static drift guard over the compose files, the script, the Dockerfile and `config.ts`; no application behaviour) was updated to assert the new split: `compose.yaml` carries no `env_file` and no secret, `compose.live.yaml` owns the `.env`, the secret path and the command reset. Without this the guard reads the deleted/renamed pieces and `npm test` fails. It is the only `src/` file in this pass and it conflicts with nothing in `src/worker/main.ts`, `doctor.ts` or the bug-fix work.
- The README's "Connect GitHub and Convex" section was rewritten as an eight-step path with the exact commands, the exact variable names and a worked check per step; "First-run traps" is new.
- Code mismatches found while writing the docs, deliberately not fixed here:
  - The README points at `npm run doctor` as the preflight. That script is not on `main` yet; it is being added in a parallel branch (`saadiqhorton/ogr-doctor`). Until it lands, every step also gives a check that does not need it (`npm start`'s log line, the two curls in step 7).
  - `engines` still asks for `>=24` while Node 22 runs the whole suite. Documented as a warning, not changed.
  - The two high-severity `ws`-via-`convex` advisories (GHSA-37g9-w4hg-h9qr) remain. The fix is a `convex` 1.51.2 lockfile bump, which needs its own test pass.
  - `ANTHROPIC_MODEL` is required by `config.ts` even though `.env.example` listed it as optional. The docs and `.env.example` now match the code; the code is unchanged.
  - Docker demo mode is selected by the Compose `command`, not by the worker: adding `.env` alone does not switch `compose.yaml` to live mode. That is documented rather than made automatic, so a half-configured worker cannot start by accident.
- Verified on 2026-12-10 (Docker 29.10.1, Compose 5.8.1, Node 22.23.5) from a clean clone of the branch with no `.env` and no key: `docker compose up -d --build` 51 s (warm base layers; the audit measured 196.7 s cold), dashboard `200` 1.4 s after `up` returned, `/api/history` reports `"demo":true`, container and PID 1 run as `node`, no key mounted. `npm run test:docker` 22 s with the image cache warm, all checks pass, and it removed its 2.63 GB image; `docker images`, `docker volume ls` and `docker network ls` are clean afterwards. `npm run check` 2.6 s, `npm test` 259 tests in 9 s.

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
| T01 | CI workflow for check, test, build, browser | done (reviewed 2026-11-29; first GitHub run passed 2026-12-07) | baseline review | 07, 08 | backend |
| T02 | Automated deployment checks from the README | done (reviewed 2026-12-07) | T01 | 00, 07, 08 | backend |
| T03 | Docker compose smoke test | done (reviewed 2026-12-07; CI docker-smoke passed, never run locally) | T01 | 07, 08 | backend |
| T04 | Semantic index of repo snapshots on the worker | done (reviewed 2026-12-07) | T01 | 00, 07, 08 | backend |
| T05 | Hybrid retrieval in review context and PR chat | done (reviewed 2026-12-07) | T04 | 00, 07, 08 | backend |
| T06 | Dashboard design spec and component split | done (reviewed 2026-11-29) | baseline review | 06 (create), 07, 08 | frontend |
| T07 | Markdown and diagram rendering in tour, chat and extras | done (reviewed 2026-12-07) | T06 | 06, 08 | frontend |
| T08 | Deep links and inbox pagination | done (reviewed 2026-12-07) | T06 | 06, 07, 08 | frontend |
| T09 | Per-snapshot (or locked) keyword and semantic indexes | done 2026-12-07 (PR #2); `/review-code` pending | T05 | 07 | backend |
| T10 | Cap rendered model output and explain the 100-review inbox limit | done (2026-12-10, awaiting review) | T07, T08 | 06 | frontend |
| T11 | Semantic index follow-ups from the T04 review | done 2026-12-10 (PR #4); `/review-code` pending | T04 | 07 | backend |
| P1-01 | Persist the reviewed diff on the worker | done 2026-12-10 (PR #5); review pending | T11 | 07 | backend |
| P1-02 | Full diff viewer | done 2026-12-10 (PR #5); review pending | P1-01 | 06 | frontend |
| P1-03 | Anchor findings to the code | done 2026-12-10 (PR #5); review pending | P1-02 | 06 | frontend |
| P1-04 | Tour / Full diff switch and diff deep links | done 2026-12-10 (PR #5); review pending | P1-02, P1-03 | 06 | frontend |
| P1-05 | P0/P1/P2 end to end | done 2026-12-10 (Stream B PR #6, pending review) | baseline review | 00, 07 | backend + frontend |
| P1-06 | One-click suggested fixes | done 2026-12-10 (Stream B PR #6, pending review) | P1-05 | 00, 07 | backend |
| P1-07 | Configurable summary sections | done 2026-12-10 (Stream B PR #6, pending review) | P1-05 | 00, 07 | backend |
| P1-08 | Sequence-diagram summary | done 2026-12-10 (Stream B PR #6, pending review) | P1-07 | 07 | backend + frontend |
| P1-09 | Summary target | done 2026-12-10 (Stream B PR #6, pending review) | P1-07 | 00, 07 | backend |
| P1-10 | Badge image | done 2026-12-10 (Stream B PR #6, pending review) | P1-05, P1-07 | 00, 07 | backend |
| P2-01 | Stage timing instrumentation | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-02 | Review status check | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-03 | Per-PR filters | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend + frontend |
| P2-04 | Draft opt-in | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-05 | Comment types and nitpicks | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-06 | Enforce rule severity | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend + frontend |

### T01 — CI workflow for check, test, build, browser

- Status: done. Implemented and reviewed 2026-11-29. The first GitHub run was on 2026-12-07, and the `verify` and `docker-smoke` jobs passed.
- Blockers: baseline review recorded
- Specs: `07-architecture.md`, `08-milestones.md`
- Layer: backend (tooling)
- Acceptance criteria:
  - [x] `.github/workflows/ci.yml` runs on Node 24 with `npm ci`, then `check`, `test`, `build` and `test:browser` (installing Playwright Chromium), on push and PR.
  - [x] It needs no secrets; the browser tests use demo mode.
  - [x] The README Verify section mentions CI.

### T02 — Automated deployment checks from the README

- Status: done 2026-12-07 (commit `4a0ad5d`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

- Status: done 2026-12-07 (commit `7d1ff20`). Reviewed 2026-12-07 (see **Review 2026-12-07**). **Never executed**, because Docker isn't installed on this machine.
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

- Status: done 2026-12-07 (commit `4f16aae`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

- Status: done 2026-12-07 (commit `98e164b`). Reviewed 2026-12-07 (see **Review 2026-12-07**). The first agent was killed mid-way; a second agent reviewed and finished its uncommitted work.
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

- Status: done 2026-12-07 (commit `d00872e`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

- Status: done 2026-12-07 (commit `52193d0`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

### T09 — Per-snapshot (or locked) keyword and semantic indexes

- Status: done 2026-12-07 (PR #2: implementation and tests, ledger records, and two rounds of Codex review fixes). Not yet reviewed by the `/review-code` pass.
- Blockers: T05
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] A test reproduces two concurrent requests on different heads of one repo and shows each gets only its own snapshot's snippets. `src/review/snapshot-index.test.ts` (9 tests: both indexes, interleaved updates, retention, migration, WAL) and `src/worker/index-snapshot.test.ts` (2 tests: two heads reviewed concurrently through `processJob`, then chat and tour on each).
  - [x] Fix with per-snapshot indexes or a per-repository lock; decide with the user, given disk use vs latency. Chose snapshot-scoped rows in the existing per-repository files; the reasoning is below. The user was not asked, because the ticket said to choose whichever the architecture supports and to say why.
  - [x] Consider WAL journal mode for the index databases, and measure it. Enabled, with the numbers below.
- Decision: snapshot-scoped rows, not a lock and not one file per head.
  - A per-repository lock would serialise review, chat and tour for one repository and would have to be held across the embedding call (seconds) and the search, so a chat would wait for a whole review. It also cannot reuse anything, because each request would flip the single index to its own head.
  - One file per head would re-embed the whole repository on every push to the same pull request. That does not fit the three-minute budget, so semantic retrieval would quietly fall back to keyword-only.
  - So both existing files (one per repository) keep their path, and every row records a snapshot key. `snapshotKey(head)` in `src/review/context.ts` is the resolved head commit: the review policy only filters which files of that commit are indexed, so it is not part of the key, and a pull request whose base branch moved still finds the snapshot its review built.
- What changed:
  - Keyword (`context.ts`): `indexed_files(snapshot, path, oid)` primary key and a `snapshot` column on the `source_chunks` FTS5 table; `update` and `search` are scoped by the key the index was opened with.
  - Semantic (`semantic.ts`): `snapshot_files(snapshot, path, oid)` says which files belong to which snapshot; `semantic_files(path, oid)` and `semantic_chunks(path, oid, start)` are a content-addressed cache shared by all retained snapshots, so a file's vectors are embedded once. A search joins through `snapshot_files`, so it only scores its own snapshot's chunks.
  - Retention: `INDEX_SNAPSHOTS = 8` snapshots per file, pruned by a monotone use counter (not a timestamp, so pruning order is deterministic). Pruning the semantic snapshots also deletes vectors no retained snapshot references. A request for an evicted snapshot re-syncs it: the keyword side is cheap, the semantic side re-embeds only what the cache no longer holds.
  - Migration: an index file from before T09 is detected by its missing `snapshot`/`oid` column and dropped on open, then rebuilt by the next update. An index is a cache, so this is safe and needs no version column.
  - WAL: both files open with `journal_mode = WAL` and keep `busy_timeout = 5000`. In-memory indexes (related repositories, the CLI) stay in memory journal mode.
  - The keyword `update` no longer returns early when nothing changed: it now bumps the snapshot's use counter so a snapshot that is only being read is not evicted under the reader. That is one small write per chat message.
- Measurement (throwaway scripts, Linux, Node 22.23.5, 8 cores with load average around 37 from other agents, so medians only):
  - WAL vs rollback journal (DELETE) on the same schema workload (2000 chunks of text plus 384-dimension vectors, write a chunk set then read it back, 24 rounds): median 346 ms (WAL) vs 313 ms (DELETE) in the cleaner run, and 1007 ms vs 256 ms in the worst. Single-writer throughput is unchanged within this noise.
  - The case that matters after T09 is a reader during a write: one thread writes 120 transactions of 5 rows while another reads the same file, 4000 pre-existing rows. Reader p99 was 2.0-4.9 ms with WAL against 5.9-33.7 ms with DELETE, and 1.5-6x more reads completed during the same write workload. `busy_timeout` kept both free of `SQLITE_BUSY`; the journal mode shows up as reader latency.
  - Not measured: real index sizes (a large repository indexes 12 MB of source per snapshot) and the eight-snapshot disk ceiling, which is at most ~96 MB of keyword text plus one shared vector set per retained file, per repository.
- Evidence the tests can fail: making `snapshotKey` return one constant (the pre-T09 behaviour) fails 4 of the 9 engine tests and the worker eviction test, with the old symptom showing up literally (`expected 'export const commonHelper = "beta";' to contain '"alpha"'`). Removing the snapshot rebuild in `answerForReview` fails the worker eviction test on `books.ts`, which only the semantic index can supply.
- Unchanged behaviour: with `EMBEDDING_PROVIDER` unset, review context is the same keyword result as before, within the same snippet and character budget; `retrieveContext`, `RetrievalRequest` and `SemanticSearch` are untouched. The 116 tests that existed before this ticket pass unchanged apart from the new `snapshot` argument on the index APIs.
- Review fix (Codex, P2 on PR #2): PR chat and the code tour could answer from keyword search alone when their snapshot was not in the semantic index (it was evicted, or never built). `answerForReview` now rebuilds the snapshot with `CHAT_INDEX_BUDGET_MS` (20 s) before retrieving, so the question gets semantic context and an unfinished rebuild continues on the next one. `src/worker/index-snapshot.test.ts` has a test for it: nine newer snapshots evict a reviewed head, the test confirms the semantic index is empty for it, and then asserts the chat still returns a file (`books.ts`) that keyword search cannot reach. Removing that rebuild fails the test.
- Second review pass (Codex, two P2s on PR #2):
  - The chat budget was advisory: `SemanticIndex.update` only checked the deadline between file groups, so one embedding request (allowed two minutes) could outlive the 120 s dashboard request. `update` now derives an abort signal from `budgetMs`, cancels the request in flight, and returns `incomplete` with the groups already committed. A caller's abort still throws.
  - `snapshot_meta` was written only at the end of `update`, so a snapshot that failed half way had membership rows but was invisible to retention, which meant intermittent provider failures across new heads could grow the file without limit. The snapshot is now registered (and the file pruned) before any progress is committed.
  - Tests: `snapshot-index.test.ts` gains "stops at the budget while an embedding request is in flight" (a hanging embedder, budget 50 ms, resolves `incomplete` in well under a second, and a caller abort still throws) and "registers a snapshot before it can fail" (ten failing builds leave exactly `INDEX_SNAPSHOTS` rows). Removing the budget handling or the early registration fails them.
- Left for T11 (done there): the vector cache was keyed by (path, blob oid), so a pure rename was still re-embedded, which is exactly T11's second criterion. The key had to drop the path.

### T10 — Cap rendered model output and explain the 100-review inbox limit

- Status: done 2026-12-10 (commit `4f11942`, PR #3). Not yet reviewed.
- Blockers: T07, T08
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] Model Markdown over a size cap is shown as source, with a "show anyway" control. Very large diagrams fall back to source.
  - [x] When the inbox reaches the 100-job window, a note says only the newest 100 reviews are shown.
  - [x] The legacy global `table` and `thead th` rules no longer restyle Markdown tables (they made headers uppercase and nowrap).
  - [x] Playwright covers all three: `src/dashboard/dashboard-output-limits.browser.ts`, 8 tests.
- Notes:
  - The caps live in `markdown.ts`: `markdownSizeLimit` 20,000 characters and `markdownTagLimit` 3,000 `<`. Length alone is not enough. Formatting 50k `<b>` tags (150,000 characters) took 45 s of main-thread time on this machine and 8k tags took 2.8 s, so a second cap counts a cheap proxy for element count (`<`).
  - `Markdown` never parses output over the cap. It renders a note, the first 4,000 characters as source in a `.code-block`, and a `.button.secondary` "Show all N characters" / "Show less" control, all inside the existing `.markdown` wrapper, so `.tour-content`, `.chat-answer` and `.review-summary` keep their look. `markdownPreviewLimit` holds the preview size.
  - `MermaidDiagram` skips mermaid entirely over 4,000 characters (`data-state="oversized"`), so the ~5.7 MB mermaid chunk is not even fetched. It shows the first 4,000 characters and keeps the whole source in a collapsed "Full diagram source" disclosure.
  - The inbox note appears when 100 jobs are loaded: `App.tsx` passes its `maxLimit` (the same 100 the worker clamps to) as `windowLimit`, and `ReviewTable` prints the note instead of "Load more" once the window is full. It never appears while the whole history fits.
  - `styles.css`: the legacy table block is scoped to `.table-container …`, so it only styles the app's own table markup (the inbox renders rows, not a table). `.markdown th, .markdown td` gained `overflow-wrap: break-word`, because without the legacy `nowrap` a narrow column broke words mid-word ("Severit y").
  - T07's `dashboard-sanitizer-challenge.browser.ts` already covered the perf case; its "very large and deeply nested input" test failed before this change on this machine (34.8 s for `manyTags`, over its 20 s budget) and passes in 7.0 s now. Its oversized-diagram test now expects the source fallback instead of `ready`/`failed`.
  - Measured after the change: 50k `<b>` in a tour renders in about 0.2 s, and the 13 hostile inputs in that test together take 7 s.
  - Not covered: `HighlightedCode` (draft tests) has no cap of its own; it highlights whatever the model returns. A draft test over the cap is unlikely and was left out of scope, but it is the next place a huge model payload would land.

### T11 — Semantic index follow-ups from the T04 review

- Status: done 2026-12-10 (PR #4: implementation `62f4632`, plus a follow-up commit that measures the chunk-break threshold against the caller's limit). Not yet reviewed.
- Blockers: T04
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] Lines over 3000 characters (minified files) are split, not silently truncated per chunk. `splitChunkText` in `src/review/semantic.ts`; tests `src/review/semantic.test.ts` ("splits over-long chunk text on line boundaries and never drops characters", "embeds the whole of a minified line, including the text past the character cap").
  - [x] A pure rename (same blob oid) moves chunks instead of re-embedding them. The vector cache is now keyed by blob oid alone and `semantic_chunks` by `(oid, piece)`, with the path on the snapshot's membership row; test `src/review/snapshot-index.test.ts` ("moves the vectors of a pure rename instead of embedding it again") and the rename case in `semantic.challenge.test.ts`.
  - [x] A non-local `http://` base URL with an API key set logs a warning. `cleartextEmbeddingHost` in `src/review/semantic.ts`, warned once by `configuredEmbedder` and read at startup by `main.ts`; tests in `src/review/semantic.test.ts` (the host matrix) and `src/worker/semantic.test.ts` ("warns once when an embedding key would be sent over cleartext http to a non-local host").
  - [x] The shared secret-path filter also excludes `service-account*.json`-style credential files, for both indexes. `SECRET_PATH` in `src/review/context.ts`; test `semantic.challenge.test.ts` ("treats service-account json files as secrets in both indexes") covers `sourceAllowed`, the semantic index and the FTS5 index, plus the secret-file matrix in the test above it.
- What changed:
  - Chunking: a window over `MAX_CHUNK_CHARS` goes through `splitChunkText`, which ends a piece on a line break when that break keeps at least half the budget, otherwise cuts the long line at the cap, and never separates a surrogate pair. Each piece keeps its start line, and `semantic_chunks` gained a `piece` ordinal because all pieces of one minified line start on the same line number. `CHUNKER_VERSION` is now `2`, so stored vectors rebuild on the next update.
  - Rename: `semantic_files(oid)` and `semantic_chunks(oid, piece, start, content, embedding)` are a content-addressed cache; `snapshot_files(snapshot, path, oid)` is the only place a path lives. A file whose oid is cached gets a membership row and no provider call, so a rename, a new head that keeps a file, and two files with identical content all cost one embed or none. A search joins through `snapshot_files` and reports the snapshot's own path, and a hit's text comes from the shared cache. Retention deletes vectors no retained snapshot references, by oid.
  - The embedded text is now the chunk content alone. That is what makes the vector independent of the path: keeping the path in the text would have meant either a path-dependent key or a vector that disagrees with the text it was made from. The cost is that path words are no longer an embedding hint; the diff query still carries every changed path, and paths are still shown with each hit.
  - Cleartext warning: `cleartextEmbeddingHost(provider)` returns `host:port` when a key would go over `http://` to a host that is not `localhost`, `127.*` or `::1`. `configuredEmbedder` warns once per host and never includes the key, and `main.ts` calls it in its `listen` callback, so the message appears at startup. It still warns on the first request if the settings change while the worker runs.
  - Secrets: `SECRET_PATH` gained `[^/]*service[-_]?accounts?[^/]*\.json`, which matches `service-account.json`, `gcp-service-account.json`, `service_account.json` and `serviceaccounts.json`, but not `src/service-account.ts`.
  - Migration: an index file whose vector cache still has a `path` column is dropped and rebuilt on open, like the pre-T09 file. Nothing else about T09 changed: snapshot scoping, the eight-snapshot retention, the use counter, the chat rebuild budget and the WAL settings are untouched, and their tests pass unchanged.
- Evidence the tests can fail (each mutation applied, the named tests run, then the file restored):
  - `splitChunkText` reduced to the old `slice(0, limit)` truncation: both new chunking tests fail, including the missing `tailMarker`.
  - The oid cache replaced with an empty set (pre-T11 behaviour, nothing reused): "moves the vectors of a pure rename", "keeps two heads apart while reusing the vectors of files both heads share" and the rename case in `semantic.challenge.test.ts` fail.
  - The warning disabled in `configuredEmbedder`: the worker warning test fails (the `cleartextEmbeddingHost` matrix is a unit test of the helper and still passes, which is why both exist).
  - The `service-account` alternative removed from `SECRET_PATH`: both secret tests fail.
- Not covered:
  - A real embedding provider and a real rename on a live repository; every test uses a fake embedder.
  - The keyword (FTS5) chunker is unchanged: it has no character cap, so it never truncated. A whole minified line still becomes one FTS5 chunk, which is large but complete, and it is skipped by the snippet budget rather than retrieved. Splitting it would be a behaviour change to keyword chunking that no criterion asked for.
  - The model providers (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `OLLAMA_URL`) have the same cleartext-with-key shape as the embedding provider, and only the embedding path warns. That is what T11 asked for; filing the general case would be a new ticket.
  - The 3000-character cap is not configurable.

### P1-01 — Persist the reviewed diff on the worker

- Status: done 2026-12-10, in https://github.com/saadiqhorton/open-greptile/pull/5 with P1-02 to P1-04 as one pull request. Not yet reviewed.
- Blockers: T11
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] A completed review stores per-file status plus the unified patch on the worker, capped at 60 files / 400 KB, and `GET /api/reviews/:id/files` serves it.
  - [x] A test asserts that no diff and no source text reaches Convex.
  - [x] The worker owns the data and Convex stays metadata only: the diff is part of the stored review in `worker.sqlite`, the detail route drops it, and only the new route returns it.
  - [x] The existing secret-path filter applies to what is persisted.
- What changed:
  - `src/review/diff.ts`: `ReviewDiff` / `ReviewDiffFile` (`path`, `basePath` for a rename, single-letter `status`, `additions`, `deletions`, `patch`, `skipped` at the top), `buildReviewDiff(patches, skipped)` and `diffStats(patch)`. `buildReviewDiff` applies `sourceAllowed` to both sides of every file and enforces `MAX_DIFF_FILES = 60` and `MAX_DIFF_CHARS = 400 KB`, counting what it leaves out in `skipped`. A file that does not fit is left out whole, so every hunks' line numbers stay truthful.
  - `src/review/index.ts`: `runReview` calls `buildReviewDiff(patches, skipped)` on the patches it read anyway (no extra git call), and the early "no patches" return gets an empty diff. `ReviewResult.diff` is optional in `src/review/types.ts`, so a stored review from before this change still loads. Two exports were added; no existing symbol was renamed.
  - `src/worker/review-files.ts`: `reviewFiles(review)` returns the stored diff, or an empty one for an older review. `src/worker/main.ts` routes `GET /api/reviews/(id)/files` before the detail route and drops `diff` from the detail response.
  - `src/worker/demo.ts`: every completed demo review carries a five-file unified diff generated with `git diff` from a fixture repository (M/A/M/M/R, +115/−12), so demo mode shows a real diff. The flagship review (#142) also cites one unchanged file, which becomes the outside-diff group.
- Evidence:
  - `src/review/diff.test.ts` (5 tests): status/counts/patch, header lines not counted, the file cap, the size cap, and `.env.local`, `config/service-account.json`, `src/credentials.ts`, `deploy/id_rsa` and a rename from `infra/secrets.yaml` all excluded.
  - `src/review/review.test.ts` "persists the reviewed diff with per-file status and leaves secret paths out": runs the real git fixture and asserts the hunk that holds the finding, and that `.env.local` is nowhere in the diff.
  - `src/worker/review-files.test.ts` (3): the payload, an old review without a diff, and a stored diff without `skipped`.
  - `src/worker/jobs.test.ts`: `saveReview` receives the diff, and the coordinator traffic contains no `diff --git`, patch line or `src/private.ts`.
  - `src/worker/deployment.test.ts`: through the real Convex routes, the stored review has the diff and the `reviewJobs` documents contain no `diff --git`, `@@ -` or `return '120'`.
  - `src/dashboard/dashboard-diff.browser.ts` "a review without a stored diff is explained, and the skipped count is shown" fetches the real endpoint (and a mocked one for the empty and `skipped` states).
- Not covered: a real PR whose review hits the 60-file or 400 KB cap (the review engine caps patches at 30 files / 24 KB first, so the persisted diff is what the model actually read); the demo `changedFiles` counts still differ from the fixture's five files.

### P1-02 — Full diff viewer

- Status: done 2026-12-10 (PR #5). Not yet reviewed.
- Blockers: P1-01
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] The review pane renders a file tree and a syntax-highlighted unified diff.
  - [x] Files collapse individually, and the tree navigates with the keyboard.
  - [x] Playwright proves it at 375 and 1440 px.
- What changed:
  - `src/dashboard/diff.ts` (pure): `parsePatch` (drops the file header, numbers both sides of every hunk, keeps hunk and no-newline rows), `findRow`, `anchorFindings`, `languageForPath` (the languages `src/dashboard/markdown.ts` already registers; anything else is plain escaped text), plus the tour and reference helpers used by P1-03 and P1-04.
  - `src/dashboard/components/DiffViewer.tsx`: the tree (`role="tree"`, roving tabindex, arrows/Home/End, Left/Right collapse/expand, Enter jumps), the per-file header (`aria-expanded`, status letter, `+n −m`), and the rows. Highlighting reuses `highlight()` from `markdown.ts`, one line at a time, so the output is escaped by highlight.js and uses the existing `--code-*` and `hljs*` classes. A file over 120,000 characters is not highlighted, to bound the work.
  - `src/dashboard/styles.css`: new classes only, with `--canvas`/`--surface`/`--code-*`/`--green`/`--red`/`--amber` tokens; the file tree is 190 px beside the diff and stacks above it at 720 px; horizontal scrolling is confined to `.diff-body`.
  - `src/dashboard/api.ts`: `ReviewDiff` / `ReviewDiffFile` types and the optional `Finding.side`.
- Evidence: `src/dashboard/diff.test.ts` (13 unit tests for the helpers) and `src/dashboard/dashboard-diff.browser.ts` — "the full diff shows a file tree and a syntax-highlighted unified diff" (5 files, statuses, hunk/add/delete rows, `.hljs-keyword`, no page overflow at 1440), "each file collapses, and the file tree navigates with the keyboard", "the diff stays readable at 375 px without scrolling the page sideways" (single column, tree above diff, no page overflow).
- Not covered: a diff long enough to need the 60-file/400 KB caps; Firefox and WebKit.

### P1-03 — Anchor findings to the code

- Status: done 2026-12-10 (PR #5). Not yet reviewed.
- Blockers: P1-02
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] Every finding renders inside its file's diff at the cited line, with the code visible.
  - [x] Findings outside the diff get their own group.
  - [x] Clicking a tour or chat reference scrolls to the finding.
- What changed:
  - `src/dashboard/components/FindingCard.tsx` extracts the existing card markup unchanged (severity bar, badges, location, body, suggestion, actions), gaining optional `id`/`targeted`/`onViewInDiff`. The review tab, the diff and the outside group all use it.
  - `DiffViewer` places a finding after the row whose side matches (`RIGHT` → new line, `LEFT` → old line). A finding whose line is not in the persisted hunks, or whose file is not in the diff, is listed under "Findings outside the diff", with the existing "Outside diff" badge for the ones the review already called outside.
  - The review-tab card has a "View in diff" action; the diff card has "Ask in PR chat" and "Copy fix prompt", wired to the same handlers as before.
- Evidence: `src/dashboard/diff.test.ts` (`findRow`, `anchorFindings`) and `src/dashboard/dashboard-diff.browser.ts` "findings render inside their file's diff at the cited line, and outside findings get their own group" — line 74's row precedes its card and contains `idempotencyKey`, line 32's contains `adjustment.amount || undefined`, and the third finding is in `.diff-outside` with `src/ledger/summary.ts:18`.
- Not covered: findings on a renamed file's old path (the review engine already rejects those), and a file with several findings on one line (rendered in index order, not tested).

### P1-04 — Tour / Full diff switch and diff deep links

- Status: done 2026-12-10 (PR #5). Not yet reviewed.
- Blockers: P1-02, P1-03
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] The review exposes Tour and Full diff tabs.
  - [x] `?tab=diff&file=…&line=…` deep-links to a file and line and survives reload.
  - [x] The tour's file headings link into the diff.
  - [x] The existing tour still works, and chat still works.
- What changed:
  - `src/dashboard/location.ts`: `ReviewTab` gains `diff`; the location gains optional `file` and `line`, read only on the diff tab and only when the path is repository-relative without `..` and the line is a positive integer. `locationSearch` writes them only with `tab=diff`, so the rest of the URL contract from T08 is unchanged. Tab and file changes still `replace`, page and review changes still `push`.
  - `src/dashboard/components/ReviewDetail.tsx`: a fourth tab, "Full diff". The diff is fetched from `/files` only when the diff or tour tab is opened (once per job). `target` comes from the URL; a tour heading, a chat reference or "View in diff" navigates to `tab=diff&file&line`.
  - `src/dashboard/components/CodeTour.tsx`: `splitTourSections` (in `diff.ts`) turns a `### <changed path>` heading into an anchor row with a "View in diff →" button and renders that section's Markdown under it. A tour whose headings do not match the diff renders as one Markdown block, as before, and `.tour-content` still wraps the whole tour.
  - `src/dashboard/components/PRChat.tsx`: an assistant answer gets a "Jump to the diff" row of `path:line` buttons for the findings it cites (`findingReferences`), so a chat reference is clickable. Nothing else about chat changed.
- Evidence: `src/dashboard/location.test.ts` (the deep link, the file/line ignored off the diff tab, unsafe paths and out-of-range lines, the round trip) and `src/dashboard/dashboard-diff.browser.ts` — "a deep link to a file and line survives a reload" (`toBeInViewport` before and after `reload()`), "a tour file heading opens the diff at the finding" (the tour still renders afterwards), "a chat reference jumps to the finding in the diff".
- Existing tests updated: `dashboard-structure.browser.ts` expects four tabs and four steps in the arrow-key walk; `dashboard-rendering.browser.ts` expects the tour's matching heading as an anchor row instead of an `<h3>`, and keeps Stream B's `P1` label; `dashboard-sanitizer-challenge.browser.ts` inspects model markup inside the Markdown wrappers (the new wrapper classes are the app's, not the model's); `dashboard-badge.browser.ts` expects `P1 · 3 findings` because the flagship demo review now carries two inline findings and one outside-diff finding.
- Not covered: a real model tour whose headings are not `### <path>` (falls back to the previous single block); a deep link to a line whose file is not in the diff (opens the diff, scrolls to the outside group).

### P1-05 — P0/P1/P2 end to end

- Status: done 2026-12-10. Part of https://github.com/saadiqhorton/open-greptile/pull/6 (Phase 1 output parity), not yet reviewed.
- Blockers: baseline review
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] The model schema, stored reviews, dashboard badges, GitHub comment text and the badge image use `P0`/`P1`/`P2`. `providers.ts` validates the enum; `src/review/severity.ts` owns the type, rank and mapping; `store.loadReview` migrates; `ReviewDetail.tsx` and `styles.css` use P-levels; the summary table and inline comment headers print them; `badge.ts` prints the highest P-level.
  - [x] A review stored before the change still renders. `migrateReviewSeverities` maps `critical`→`P0`, `high`→`P1`, `medium`/`low`→`P2` on read, so no rewrite is needed. Convex `severityCounts` accepts both shapes and normalizes to `p0`/`p1`/`p2`; old documents keep validating because the legacy keys stay optional.
  - [x] Tests cover the mapping and the migration. `src/review/severity.test.ts` (4 tests: mapping, ordering/confidence, counts, migration identity), `src/worker/store.test.ts` (a legacy row inserted directly into SQLite is migrated by `loadReview`), `src/worker/github.test.ts` (the published table and comment use P1), `src/dashboard/dashboard-rendering.browser.ts` ("finding cards use P-level severity badges").
- Decision: `medium` and `low` both map to `P2`, because Greptile's scale has three levels. Strictness 3 still keeps only `P0`; strictness 1 and 2 both keep every P-level. Dropping `P2` by default would have hidden the medium findings the old default kept, so `P1`/`P2` are not used as a new strictness threshold.
- Convex migration detail: `severityCounts` in `convex/schema.ts` has optional `p0`/`p1`/`p2` and optional legacy keys; `normalizeSeverityCounts` folds `medium + low` into `p2` on read and on the worker finish route.

### P1-06 — One-click suggested fixes

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-05
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] A suggestion that maps to a changed line posts a GitHub suggestion block. `renderFindingComment` in `src/review/summary.ts` emits one only when the model marks the suggestion as a literal replacement (`suggestionIsReplacement`), it is a single line, the finding anchors to a `RIGHT` line that `isAddedLine` proves is a `+` row of the patch, and no newline sneaks in; the fence grows if the suggestion contains backticks. A prose remediation, an old stored suggestion without the flag, a multi-line suggestion and an outside-diff finding stay text. `suggestionText` in `src/review/index.ts` keeps the replacement's leading indentation through validation, because the block is applied as source (Codex reviews P1 on PR #6).
  - [x] A multi-line or outside-diff suggestion stays text. A newline, a `LEFT`/deletion anchor, a context line, a missing patch or an anchored finding moved to `outsideDiff` keeps a plain **Suggested fix** paragraph.
  - [x] Tests cover both cases plus a published-review fixture. `src/review/summary.test.ts` (five suggestion tests, including several hunks and a hostile fence) and `src/worker/github.test.ts` (three published-payload tests: block, multi-line text, outside-diff table with no inline comment).

### P1-07 — Configurable summary sections

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-05
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] `.greptile/config.json` can enable/disable and collapse/default-open the text summary, findings table, confidence score and sequence diagram. `summary.<section>` accepts a boolean or `{ enabled, collapsed }`; the zod schema is part of `ReviewPolicy`, next to ignore patterns, strictness and rules. `ReviewPolicy.summary(paths)` cascades from the repository root to the nearest config that applies to a changed file.
  - [x] The published body changes accordingly, with a test per section. `src/review/summary.test.ts` uses `it.each` over the four sections (disabled removes its marker and content) plus an open/collapsed assertion; `src/review/policy.test.ts` covers defaults, booleans, collapse, cascade, malformed config and strictness; `src/worker/github.test.ts` asserts the default body's sections and table. An outside-diff finding keeps its body and suggested fix under the table, because it gets no inline comment (Codex review P2 on PR #6).
- Note: the effective settings are stored on the review (`ReviewResult.summarySettings`), so publishing uses the same policy revision the review read. A config change applies on the next review; there is no live re-render of an already-stored review. The root config also applies to a revision with no reviewable patches, because such a review still needs its `target` for the clean description sync (Codex review P2 on PR #6).

### P1-08 — Sequence-diagram summary

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-07
- Specs: `07-architecture.md`
- Acceptance criteria:
  - [x] A multi-file PR produces a Mermaid `sequenceDiagram` section (flowchart fallback). The review input sets `diagramRequested` for a change of more than one file when the diagram section is enabled; the prompt asks for a runtime sequence, a flowchart is also accepted, and `verifyResult` stores a source beginning `sequenceDiagram`, `flowchart` or `graph`.
  - [x] It renders on GitHub and in the dashboard. GitHub gets a fenced `mermaid` block inside the configurable section; the dashboard already renders `result.diagram` through `MermaidDiagram`, and the demo's multi-file review now uses a sequence diagram so the existing browser diagram test exercises it.
  - [x] Oversized or unsafe source degrades to text. `diagramBlock` refuses `%%{`, `click`, `javascript:`, HTML, a backtick fence break and anything over 4,000 characters, and the summary renders the source in a `text` fence instead of a `mermaid` one. The dashboard keeps its own 4,000-character cap and render-error fallback from T10.
  - Tests: `src/review/summary.review.test.ts` (a real two-file git fixture and a fake provider: diagram requested and stored, and no request when disabled), `src/review/summary.test.ts` (three diagram tests), `src/dashboard/dashboard-rendering.browser.ts` (the demo diagram renders and its source contains `sequenceDiagram`), plus the existing Mermaid sanitizer/oversize browser tests.
- Not covered: a real model's diagram quality. A model that returns no diagram still gets a summary without that section.

### P1-09 — Summary target

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-07
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] `summaryTarget: review | description | both` posts to the PR description with an idempotent marker that preserves human-written text. `summary.target` in `.greptile/config.json`, with a top-level `summaryTarget` alias for the roadmap's name (`summary.target` wins); `renderDescriptionBlock` wraps the body in `<!-- open-greptile:summary:start/end -->`, and `mergeDescription` removes any earlier block and keeps every line outside it.
  - [x] Repeated reviews update in place. A repeated publish for the same head finds its review marker and rewrites the same description block; a new head replaces the block instead of appending. `review` and `both` still post inline finding comments; `description` posts a marker-only review body that points at the description. A clean automatic review, which posts no inline review, still calls `syncSummaryDescription` so a description summary clears the findings of the previous failing review (Codex review P2 on PR #6).
  - [x] Stubbed-Octokit tests. `publishReviewWith` takes the narrow `PublishClient` that Octokit is wrapped into, so `src/worker/github.test.ts` asserts the exact `createReview` and `pulls.update` payloads: description-only, both, repeated head, new head and the badge embed.
- Not covered: a live PR description update; the tests use a stub and the deployment tests still replace `publishReview` with a mock.

### P1-10 — Badge image

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-05, P1-07
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] `GET /badge/:owner/:repo/:pr.svg` returns a cached shields-style badge with verdict and finding count and no source text. `src/worker/badge.ts` renders from `{ verdict, findings, highest }` only; `reviewJobFor` selects the completed review job and skips follow-up comment jobs, which save no review (Codex review P2 on PR #6); `main.ts` answers 404 for an unknown/incomplete review, sends `cache-control: public, max-age=60` and an ETag (304 on a match), and caches the response for 60 s.
  - [x] The summary can embed it. With `summary.badge: true` and `PUBLIC_URL` set, the body embeds `[![Open Greptile: P1 · 2 findings](https://…/badge/owner/repo/pr.svg)](…)`; `PUBLIC_URL`'s host is also added to the dashboard host allow-list so GitHub's image request passes.
  - Tests: `src/worker/badge.test.ts` (facts, highest P-level across outside-diff findings, clean/incomplete, no path/title/source, TTL cache), `src/worker/github.test.ts` (embed payload), `src/dashboard/dashboard-badge.browser.ts` (SVG content type, ETag 304, clean badge, unknown 404, no source substrings).
- Note: the badge endpoint is intentionally unauthenticated so GitHub's image proxy can fetch it. It exposes only the verdict, the count and the highest P-level; keep that invariant if the badge is extended. The worker stores those facts per PR in a local `badges` table, so the badge does not depend on the coordinator's 100-job history window; the history lookup remains as a fallback for reviews written before this change (Codex review P2 on PR #6).

### P2-01 — Stage timing instrumentation

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] Each review records fetch / index / model / publish timings on the worker, never in Convex. `src/worker/timings.ts` (`stageTimer`, `recordReviewTimings`) persists a row per review in `worker.sqlite` (`timings`); `jobs.ts` wraps `fetchRepository` and the publish step, and `ReviewOptions.record` carries the engine's own `index` and `model` stages out of `runReview`. The engine reports `index` and `model` through `ReviewOptions.record`, which cannot advance the worker's stage boundary, so `jobs.ts` calls `timer.mark()` before publication and stores wall-clock `total`; the stages cannot overlap and the total is not the stage sum. Evidence: `src/worker/timings.test.ts` (percentiles, summary, "does not double-count the engine stages in the publish stage or the total" with an injected clock, the over-budget warning, and a row with no diff, path or finding), `src/worker/jobs.test.ts` ("records fetch, index, model and publish stage timings on the worker": the saved row, and no stage name in the coordinator traffic), and `src/worker/deployment.test.ts`, which runs a real review through Convex and then asserts `timingStats()` has a fetch, model and total for it.
  - [x] `GET /api/stats` reports p50 and p95. Nearest-rank percentiles over the newest 200 review rows (`summarizeTimings`), per stage and for the total, plus the review count, the slow count and `slowMs`. Evidence: `dashboard-automation.browser.ts` ("the stats endpoint reports p50 and p95 stage timings and no source": 12 demo reviews, `p95 >= p50 > 0` for every stage, total p95 under the budget, and no `src/` or diff text in the payload).
  - [x] A review exceeding 3 minutes logs a warning. `slowReviewMs = 180_000`; the warning names the pull request and the stage breakdown and nothing else. Evidence: `timings.test.ts` ("records a review and warns past three minutes without any source in the line": no warning at 128 s, one warning at 193 s containing `acme/app#7` and `193s`, and `slowReviews` counted once).
- Measured on the demo (`GET /api/stats` in demo mode, 12 fixture reviews): fetch p50 3.54 s / p95 7.32 s; index 1.22 s / 3.11 s; model 51.9 s / 96.4 s; publish 1.18 s / 2.24 s; total p50 57.8 s / p95 109.1 s. Demo mode runs no model, so those rows are a fixture shaped like a real review; the same summariser is what a live worker reports.
- Measured on a real pipeline run instead (throwaway script, this repository at three commit pairs, the real git snapshot and FTS5 index, a fake Ollama provider, Node 22.23.5): fetch p50 210 ms / p95 234 ms; index 667 ms / 1226 ms; model 16 ms / 40 ms (fake provider); total p50 0.89 s / p95 1.39 s. The instrumentation is real; the model stage is the only one that needs a live provider before the three-minute claim can be verified.
- Not covered: a publish stage against live GitHub; a review that fails mid-way records nothing (the finish path is unchanged).

### P2-02 — Review status check

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] Publishing creates or updates exactly one check run per head commit. `reviewCheckName` is a fixed name; `upsertReviewCheck` lists the ref's runs, takes the newest run with that name and head, updates it, and only creates when there is none. Every return path of `publishReviewWith` reports it (a saved publication and a found prior review included), and a clean automatic review reports one from `jobs.ts`. Evidence: `src/worker/github.test.ts` ("creates exactly one check run per head and never a second one": the exact create payload, then one update of id 900 and still one create; "reports the check for every publish path, including one that was already posted"). One check run, never a second.
  - [x] Conclusion by verdict (success / neutral / failure, neutral for an incomplete review). `reviewCheckFacts` maps clean → success, findings → failure, incomplete → neutral. Evidence: "maps the verdict onto the conclusion, with neutral for an incomplete review".
  - [x] Updated on rerun and when a newer head supersedes an older one. A rerun updates the existing run; `supersedeReviewCheckFor` closes the older head's run as neutral with "superseded" when `processJob` finds `stale_revision`. Evidence: the update-on-repeat test above, "closes the older head's run as superseded when a newer head arrives" (the old run neutral, the new head gets its own single run), and `jobs.test.ts` ("reports a check run for a clean automatic review and closes it when the head is superseded").
- The check output carries the count and the highest P-level only; the test asserts no path, title or source line in the payload. A checks-API failure is logged and never fails a publication that already succeeded ("does not fail a publish that already succeeded when the checks API is down").
- Not covered: a live check run on github.com, and a second run created by GitHub's own re-run button (the updater always picks the newest id so it is not stranded, but older duplicates are not deleted).

### P2-03 — Per-PR filters

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend + frontend
- Acceptance criteria:
  - [x] Label, author, base-branch and title/description globs decide whether to review, with `.gitignore`-style patterns. `filters.{labels,authors,baseBranches,title,description}` in `.greptile/config.json`, matched by `src/review/filters.ts`: `*` and `?` wildcards, a leading `!` re-includes, the last matching pattern in a field decides, and a match means skip. Evidence: `src/review/filters.test.ts` (5 tests: the wildcard matrix including a multi-line description, every field, negation and last-match-wins, field order, the reason format) and the three new `policy.test.ts` cases (root-only, malformed block ignored).
  - [x] A skipped PR finishes with a distinct `filtered` outcome carrying which rule matched. The decision is `reviewPreflight` in `src/review/index.ts`, run after the fetch and before the index, the model or any publication; it reads the policy at the base commit and the pull-request facts `fetchRepository` reads from the live pull, so a removed label or an edited title applies to the next rerun. The job finishes with Convex status `filtered` and the rule is stored in the worker's `filter_reasons` table. Evidence: `jobs.test.ts` ("finishes a filtered pull request without indexing, calling the model or publishing": the finish payload is only `{ status: 'filtered', draft: false }`, no timings, no model, no publish, and `wip` nowhere in the coordinator traffic); `deployment.test.ts` ("skips a pull request that a filter matches, keeps the reason on the worker, and still reviews the next one") runs the real routes, asserts `filtered` in Convex, `label: wip` from the worker store, no model input, no publish, no check run, and reviews a control PR whose live facts no longer carry the label (the label-removal-rerun case).
  - [x] The dashboard shows that reason on the row. `GET /api/history` merges the worker-held reason, `jobOutcome` labels the row `Filtered`, the byline reads `reason: label: wip`, and the detail pane explains the skip and offers a rerun. Evidence: `dashboard-automation.browser.ts` ("a filtered pull request shows the rule that skipped it").
- Decision: the intake cannot read the repository config (there is no checkout and the PR title and body must not cross to Convex), so the job is still enqueued and the preflight decides before any review work. That is what makes the skip explainable on a row, which the ticket asks for.
- Not covered: a filter change taking effect without a new review job; case-insensitive matching (patterns are case-sensitive, like `.gitignore` on Linux).

### P2-04 — Draft opt-in

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] `reviewDrafts: true` reviews drafts; the default still ignores them. The webhook now enqueues a draft with `draft: true` (metadata only, no title or body) instead of dropping it, and `reviewPreflight` finishes it as `filtered` with the reason `draft` unless the root config opts in. Evidence: `webhook.test.ts` ("enqueues a draft with the flag instead of dropping it"), `policy.test.ts` (the opt-in, root-only), and `deployment.test.ts` ("ignores a draft by default and reviews it when the base branch opts in": no model call and `filtered` in the default case, `completed` with a model call when the base commit sets `reviewDrafts`).
  - [x] `ready_for_review` promotes an existing draft job rather than creating a second one. Convex `enqueue` re-queues the same row (generation + 1, attempts reset) when the draft flag clears, and `finish` keeps the job queued when a promotion lands during the draft preflight. Evidence: `convex/jobs.test.ts` ("keeps one job for a draft and re-queues it when the pull request is ready for review": one row before and after, generation 2, draft cleared, one claim; "a draft promotion that lands during the draft preflight keeps the job queued").
  - [x] Drafts are never auto-approved. The publisher only ever posts `event: 'COMMENT'`, and a job that was not opened from a draft cannot publish against a draft revision. Evidence: `github.test.ts` ("publishes a draft review as a comment, never as an approval": `COMMENT`, no `APPROVE` or `REQUEST_CHANGES` anywhere in the payload, and the check run reports the verdict; "refuses to publish a job that was not opened from a draft against a draft revision").
- Trade-off: every draft head now creates one cheap job that finishes `filtered` (no index, model, check run or comment). The alternative, reading `reviewDrafts` at intake, needs a cached policy and would make the decision invisible in the inbox.

### P2-05 — Comment types and nitpicks

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] `commentTypes: [logic, syntax, style]` plus a nitpick level, enforced **after** finding validation. The model schema gained `category` and `nitpick` plus the prompt instruction; `ReviewPolicy.commentTypes(path)` and `nitpickLimit(path)` cascade from the root to the nearest config (`off` = 0, `low` = 1, `high` = unlimited, the default); `verifyResult` applies them after the source-line, severity and dedupe checks. Evidence: `policy.test.ts` ("keeps every type and nitpick by default, and filters by the nearest config", "maps the nitpick level to a cap and ignores a malformed value") and `review.test.ts` ("enforces the configured types and nitpick level after validating each citation": only the logic P1 and the one allowed nitpick survive, and a disabled-type finding with a bad citation is still counted as unverified, proving the order).
  - [x] A disabled type never appears in stored findings, the dashboard or the published body. There is one enforcement point, the stored review: `/api/reviews/:id` and `renderSummary` / `renderFindingComment` read exactly those findings. Evidence: the engine test asserts the hidden titles and text are absent from the whole stored result; `deployment.test.ts` ("stores and publishes only the comment types the base config allows") runs a real review through Convex with a base config of `commentTypes: ["logic"]` and asserts the stored review (what `/api/reviews/:id` serves and what the summary reads) and the `publishReview` argument contain only the logic finding.
- Not covered: changing `commentTypes` never rewrites an already-stored review; only the model supplies `category`, so a provider that omits it fails schema validation as before.

### P2-06 — Enforce rule severity

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend + frontend
- Acceptance criteria:
  - [x] A structured rule's `low`/`medium`/`high` filters findings instead of only being prefixed into the prompt. `ReviewPolicy.minimumSeverity(path)` now takes the strictest of the strictness setting and every active rule whose scope covers the path, mapping the rule label through `normalizeSeverity` in `src/review/severity.ts` (one mapping, not a second one); the `[high]` prefix stays in the prompt. Evidence: `policy.test.ts` ("raises the minimum severity for the paths a rule covers", "respects disabled rules and a nested override", including strictness P0 + a high rule) and `review.test.ts` ("drops a finding below the severity a structured rule sets for its scope": a P2 under a `high` rule is dropped, a P1 under it and a P2 outside its scope are kept, and the rule still reaches the prompt).
  - [x] The dashboard gets a rule tester that shows what would be posted for a sample diff. `POST /api/policy/preview` runs `src/review/preview.ts` over the sample diff with the repository's policy (demo mode loads a fixture config through the same loader) and returns the changed files, the rules in force, the minimum severity per file, the comment settings, a verdict per severity × type sample plus one nitpick, and the rendered GitHub comment for a posted sample. The Settings page renders it as `PolicyTester` with new classes that reuse the existing tokens. Evidence: `src/review/preview.test.ts` (4 tests: changed paths and the cap, the rules and minimum severity, every decision reason including the disabled type and the spent nitpick budget, and an empty diff) and `dashboard-automation.browser.ts` ("the rule tester shows what would be posted for a sample diff": the rule text, `Minimum severity P1`, `Comment types logic, syntax`, the filtered reasons, and the posted `**P0 · Sample finding**` comment).
- Consequence of the single mapping: `medium` and `low` both map to P2 (the P1-05 decision), so only `high` raises the bar to P1. Documented rather than adding a second severity scale.
- Not covered: a live-mode preview for a repository that has never been reviewed (the endpoint answers 409 `preview_unavailable`; demo mode always works).

### P1 review fixes (Codex, 2026-12-10)

Three P2s from the automated review on PR #5, each with a regression test that fails without the fix:

- Aborting the `/files` request by leaving the diff or tour tab left the "already requested" marker set, so the next visit never fetched and showed "Loading the reviewed diff…" forever. The effect cleanup now clears the marker (and `diffError`) for an unfinished request. `dashboard-diff.browser.ts` "leaving a code tab before its diff arrives does not strand the viewer" holds the first response with `page.route` until after the tab switch, then expects a second request and the rendered file.
- The deep-link file whitelist only allowed `[\w.@+/-]`, so a path the dashboard itself wrote (`app/users/[id]/page.tsx`, `app/(auth)/login/page.tsx`, a space) was dropped on reload. Validation now rejects only a leading slash, a backslash, a `..` segment, a control character and an over-long value. `location.test.ts` covers both sides.
- A deep link to a file without a line selected the file but never scrolled to it. The viewer falls back to the file section when there is no line or finding to centre. `dashboard-diff.browser.ts` "a deep link to a file without a line still scrolls to that file".

Both browser tests were run with the fixes reverted to confirm they fail.

### P2 review fixes (Codex, 2026-12-21)

Four P2s from the automated review on the Phase 2 pull request, each fixed on the branch with a regression test:

- The publish timing included the index and model stages a second time, because `record()` does not advance the stage boundary, so `/api/stats` inflated publish and the total and could produce a false three-minute warning. `stageTimer` now exposes `mark()` and `elapsed()`, `jobs.ts` resets the boundary before publication and stores the wall-clock total, and `summarizeTimings` prefers that total over the stage sum. `timings.test.ts` "does not double-count the engine stages in the publish stage or the total" drives it with an injected clock (publish 10 ms, not 290 ms).
- A `*pattern*` filter could not match a multi-line pull-request description, because `.` does not cross a line break, so a PR that should be skipped was reviewed. `globMatch` compiles with the `s` flag; `filters.test.ts` has the multi-line case.
- The PR facts were captured at webhook time, so removing a `wip` label (which GitHub reports as a `labeled`/`unlabeled` event the intake ignores) and rerunning still filtered the PR. `fetchRepository` now reads the facts from the live pull it already fetches, the webhook facts cache is gone, and the deployment test's control PR is the same PR with the label removed.
- The GitHub App setup in the README only asked for Checks read, which cannot create a check run. The README now asks for Checks read/write, says the check is skipped with a warning when the permission is missing, and notes that an existing installation must accept the upgrade.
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

- There is no lint or format tooling. CI exists (T01) and runs on every push to `main` and every PR.
- `dashboard-sanitizer-challenge.browser.ts` ("very large and deeply nested input") fails on a machine under heavy load: its 20 s per-payload budget is exceeded by `manyTags` (50k `<b>` tags, 20–36 s). It fails the same way on `main` without T09. T10 covers the underlying rendering cost.
- `vite.config.ts` doesn't register `@vitejs/plugin-react`, even though it is a dev dependency.
- Many rules in `styles.css` still hardcode greys/greens instead of tokens, and several legacy selectors are unused (listed in `06-ui-design.md`).
- The inbox pages up to 100 jobs (T08) because Convex `jobs.history` returns only the 100 newest; going further needs Convex cursor pagination. In demo mode, filter counts cover only the loaded pages.
- Convex `claim` scans at most 24 jobs per call, so a backlog drains slowly. `history` and `listRecent` sort by `_creationTime`, not `updatedAt`.
- The `repository_disabled` error code exists, but Convex has no repo-settings table; repo settings live on the worker.
- `npm test` run from the main checkout also picks up test files inside `.claude/worktrees/`. Run `npx vitest run --exclude '.claude/**'`, or remove finished worktrees.
- The main JS bundle is 387 kB after T07 (it was 251 kB). Mermaid adds lazy chunks of about 5.7 MB in all, and Vite warns about chunk size for those chunks only.
- GitHub review-thread replies (`answerThread` in `github.ts`) still answer from the diff hunk only; they don't use the T05 retriever.
- A draft pull request creates one job per head. Without `reviewDrafts` it finishes `filtered` after the preflight (nothing is indexed, modelled or published), and the row stays as evidence in the inbox. The preflight reads `reviewDrafts` from the base commit and falls back to the intake's draft flag when the live pull omits it.
- Per-PR filter patterns are case-sensitive, like `.gitignore` on Linux, and `commentTypes`/`nitpickLevel` changes do not rewrite an already-stored review.
- The rule tester reads the policy from the newest reviewed job's head, and fetches the default branch head into the worker's bare clone when the repository has never been reviewed. It still answers `409 preview_unavailable`, now with a worker-side reason, when the default branch cannot be fetched (App not installed, no Contents read).
- Convex `pullRequests` does not track the current head's draft flag; the draft→ready promotion is a field on the job row, and the promotion-during-preflight race is closed in `finish` rather than by a second lookup.

## First-run doctor and diagnostics (2026-12-21)

- Status: implemented and independently reviewed 2026-12-18 by Astra 6.3; all six findings were fixed and verified in follow-up commits.
- What changed:
  - `npm run doctor` (`src/worker/doctor.ts` + `src/worker/doctor-checks.ts`) checks, in order: the config and every variable the chosen provider needs (including `ANTHROPIC_MODEL`), the private key (exists, PEM RSA, readable by this uid — the Docker `node` uid trap), the App end to end (JWT -> installation token -> installation account -> a real token call), `GITHUB_BOT_LOGIN` against the App slug, the webhook secret, the Convex deployment on `/worker/history` and the `WORKER_TOKEN` it accepts, a real model review of a tiny fixture diff, `DATA_DIR`, the dashboard port and `dist/`. Each line names the exact fix, no secret is printed, and the exit code is 1 when any check fails.
  - Diagnostics: `WorkerError`/`ReviewEngineError` carry a `detail`, every log and stored reason goes through `redact`, `processJob` names the failing stage and the provider/API message, permanent GitHub failures (401/403/404) are not retried five times, and the specific reason is stored on the worker and merged into `/api/history` as `failureReason` (shown in the review detail).
  - A schema-invalid model response is re-asked once with the validation errors and the failing field; a second failure reports the field (`provider_invalid_response` + detail).
  - `MODEL_PROVIDER` with an unknown value is a plain `Error` naming the valid values (`parseProviderName`), not a raw ZodError at import.
  - The draft preflight falls back to the intake's `draft` flag when the live pull omits the field.
  - The rule tester reads the default branch when the repository has never been reviewed, and a 409 carries the reason.
  - `store.ts` opens sqlite on first use with `busy_timeout`, so importing `WorkerError` no longer locks the database (test flakiness).
- Evidence:
  - `src/worker/doctor-checks.test.ts` (36 tests: each check against a fake, fixes named, no secrets printed)
  - `src/worker/config-schema.test.ts` (5: the friendly `MODEL_PROVIDER` error, including a real import in a subprocess that must not print a ZodError)
  - `src/review/providers.test.ts` (8: one repair with the field, a second failure, a fenced answer, no repair for an HTTP refusal, an unreachable provider)
  - `src/worker/policy-source.test.ts` (6: first review, rule tester output, reviewed head preferred, fallback, reasoned 409, bad names)
  - `src/worker/deployment.test.ts` (3 new: draft intake with no live draft field both ways, a GitHub auth failure logged once and not retried with `failureReason`, a provider 401 at the model stage)
  - `src/worker/redact.test.ts` (6)
- The docs/Compose pass that landed first already points at `npm run doctor` (README "First-run traps", `compose.live.yaml`); this branch is the script it names.
- Measured on this machine (2026-12-21, Node 22.23.5): `npm run doctor` with no `.env` exits 1, names the seven missing variables, the unset key, the unset webhook secret, the absent Convex site and the missing default model with `ollama pull qwen2.5-coder:7b`; with a generated key it also reports the real GitHub 404 for a bogus App ID, and with the installed `gpt-oss:20b-cloud` it reports the model's actual schema failure at `(root)` after the repair attempt.
- Not covered: no live App/Convex/Ollama that passes every check was available here, so the passing path of the App, Convex and model checks is exercised against fakes only. The Docker uid case is unit-tested, not reproduced with a root-owned key.

### Review 2026-12-18 (Astra 6.3), fixes

- P1 fixed in `40b29c9`: provider error bodies are redacted before truncation, and doctor output redacts details at the print boundary.
- P1 fixed in `f7c9b20`: the DATA_DIR check uses a UUID probe path with exclusive creation and removes only its own successful probe; tests preserve legacy sentinel and symlink targets.
- P1 fixed in `04f2827`: omitted live draft fields remain undefined, so webhook draft state is the fallback; explicit `false` still promotes a draft.
- P2 fixed in `9bf591b`: provider envelopes are shape-checked and malformed responses become non-retryable provider response errors.
- P2 fixed in `1b53125`: GitHub calls share a retry policy; network errors, 429 and 5xx retry, while other HTTP errors are permanent.
- P2 fixed in `4b1fde8`: the doctor validates the `/worker/history` JSON shape before accepting HTTP 200 as proof of a valid endpoint and token.
- Verification after integration on 2026-12-18: `npm run check` passed; `npm test` passed 345/345; `npm run build` passed; Playwright passed 104/107 using `/usr/bin/chromium`. The three failures were screenshot diffs at inbox 375px, findings 1440px and code 1440px; all functional browser tests passed. The initial browser attempt lacked Playwright's bundled Chromium, so the rerun used system Chromium and a fresh demo data directory. Docker was not rerun. No live credentials were used.
- The two passing challenge tests added during review remain in `src/worker/deployment.test.ts`. No temporary failing probes remain.

### First-run docs and Compose (2026-12-10)

The first-run audit (`ogr-first-run/audit/first-run.md`) compared a clean checkout with the README and the Compose path. This pass changed documentation, the Compose/CI plumbing and one static drift-guard test; no application code under `src/` or `convex/` was touched.

- `compose.yaml` is now the demo run and starts on a clean checkout with no `.env`, no key and no Convex deployment (`command` fixed to `--demo`, no `env_file`, no secret). The live worker is `compose.live.yaml`, layered with `-f compose.yaml -f compose.live.yaml`. `scripts/compose.smoke.yaml` stays, but its job narrowed: demo is the default, so the smoke override now only drops `.env` for the live phase of `npm run test:docker`.
- `compose.live.yaml` makes `.env` optional (`required: false`), so a live run without it starts a paused worker with a working dashboard instead of failing the project.
- `scripts/docker-smoke.sh` now runs both paths (clean-checkout demo, then the live override with a dummy key), refuses to run when something already answers on 4311, and on exit removes the image it built in addition to containers and volumes, printing the reclaimed size.
- `src/worker/docker-config.test.ts` (a static drift guard over the compose files, the script, the Dockerfile and `config.ts`; no application behaviour) was updated to assert the new split: `compose.yaml` carries no `env_file` and no secret, `compose.live.yaml` owns the `.env`, the secret path and the command reset. Without this the guard reads the deleted/renamed pieces and `npm test` fails. It is the only `src/` file in this pass and it conflicts with nothing in `src/worker/main.ts`, `doctor.ts` or the bug-fix work.
- The README's "Connect GitHub and Convex" section was rewritten as an eight-step path with the exact commands, the exact variable names and a worked check per step; "First-run traps" is new.
- Code mismatches found while writing the docs, deliberately not fixed here:
  - The README points at `npm run doctor` as the preflight. That script is not on `main` yet; it is being added in a parallel branch (`saadiqhorton/ogr-doctor`). Until it lands, every step also gives a check that does not need it (`npm start`'s log line, the two curls in step 7).
  - `engines` still asks for `>=24` while Node 22 runs the whole suite. Documented as a warning, not changed.
  - The two high-severity `ws`-via-`convex` advisories (GHSA-37g9-w4hg-h9qr) remain. The fix is a `convex` 1.51.2 lockfile bump, which needs its own test pass.
  - `ANTHROPIC_MODEL` is required by `config.ts` even though `.env.example` listed it as optional. The docs and `.env.example` now match the code; the code is unchanged.
  - Docker demo mode is selected by the Compose `command`, not by the worker: adding `.env` alone does not switch `compose.yaml` to live mode. That is documented rather than made automatic, so a half-configured worker cannot start by accident.
- Verified on 2026-12-10 (Docker 29.10.1, Compose 5.8.1, Node 22.23.5) from a clean clone of the branch with no `.env` and no key: `docker compose up -d --build` 51 s (warm base layers; the audit measured 196.7 s cold), dashboard `200` 1.4 s after `up` returned, `/api/history` reports `"demo":true`, container and PID 1 run as `node`, no key mounted. `npm run test:docker` 22 s with the image cache warm, all checks pass, and it removed its 2.63 GB image; `docker images`, `docker volume ls` and `docker network ls` are clean afterwards. `npm run check` 2.6 s, `npm test` 259 tests in 9 s.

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
| T01 | CI workflow for check, test, build, browser | done (reviewed 2026-11-29; first GitHub run passed 2026-12-07) | baseline review | 07, 08 | backend |
| T02 | Automated deployment checks from the README | done (reviewed 2026-12-07) | T01 | 00, 07, 08 | backend |
| T03 | Docker compose smoke test | done (reviewed 2026-12-07; CI docker-smoke passed, never run locally) | T01 | 07, 08 | backend |
| T04 | Semantic index of repo snapshots on the worker | done (reviewed 2026-12-07) | T01 | 00, 07, 08 | backend |
| T05 | Hybrid retrieval in review context and PR chat | done (reviewed 2026-12-07) | T04 | 00, 07, 08 | backend |
| T06 | Dashboard design spec and component split | done (reviewed 2026-11-29) | baseline review | 06 (create), 07, 08 | frontend |
| T07 | Markdown and diagram rendering in tour, chat and extras | done (reviewed 2026-12-07) | T06 | 06, 08 | frontend |
| T08 | Deep links and inbox pagination | done (reviewed 2026-12-07) | T06 | 06, 07, 08 | frontend |
| T09 | Per-snapshot (or locked) keyword and semantic indexes | done 2026-12-07 (PR #2); `/review-code` pending | T05 | 07 | backend |
| T10 | Cap rendered model output and explain the 100-review inbox limit | done (2026-12-10, awaiting review) | T07, T08 | 06 | frontend |
| T11 | Semantic index follow-ups from the T04 review | done 2026-12-10 (PR #4); `/review-code` pending | T04 | 07 | backend |
| P1-01 | Persist the reviewed diff on the worker | done 2026-12-10 (PR #5); review pending | T11 | 07 | backend |
| P1-02 | Full diff viewer | done 2026-12-10 (PR #5); review pending | P1-01 | 06 | frontend |
| P1-03 | Anchor findings to the code | done 2026-12-10 (PR #5); review pending | P1-02 | 06 | frontend |
| P1-04 | Tour / Full diff switch and diff deep links | done 2026-12-10 (PR #5); review pending | P1-02, P1-03 | 06 | frontend |
| P1-05 | P0/P1/P2 end to end | done 2026-12-10 (Stream B PR #6, pending review) | baseline review | 00, 07 | backend + frontend |
| P1-06 | One-click suggested fixes | done 2026-12-10 (Stream B PR #6, pending review) | P1-05 | 00, 07 | backend |
| P1-07 | Configurable summary sections | done 2026-12-10 (Stream B PR #6, pending review) | P1-05 | 00, 07 | backend |
| P1-08 | Sequence-diagram summary | done 2026-12-10 (Stream B PR #6, pending review) | P1-07 | 07 | backend + frontend |
| P1-09 | Summary target | done 2026-12-10 (Stream B PR #6, pending review) | P1-07 | 00, 07 | backend |
| P1-10 | Badge image | done 2026-12-10 (Stream B PR #6, pending review) | P1-05, P1-07 | 00, 07 | backend |
| P2-01 | Stage timing instrumentation | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-02 | Review status check | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-03 | Per-PR filters | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend + frontend |
| P2-04 | Draft opt-in | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-05 | Comment types and nitpicks | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend |
| P2-06 | Enforce rule severity | done 2026-12-21 (Phase 2 PR); review pending | baseline review | 07 | backend + frontend |

### T01 — CI workflow for check, test, build, browser

- Status: done. Implemented and reviewed 2026-11-29. The first GitHub run was on 2026-12-07, and the `verify` and `docker-smoke` jobs passed.
- Blockers: baseline review recorded
- Specs: `07-architecture.md`, `08-milestones.md`
- Layer: backend (tooling)
- Acceptance criteria:
  - [x] `.github/workflows/ci.yml` runs on Node 24 with `npm ci`, then `check`, `test`, `build` and `test:browser` (installing Playwright Chromium), on push and PR.
  - [x] It needs no secrets; the browser tests use demo mode.
  - [x] The README Verify section mentions CI.

### T02 — Automated deployment checks from the README

- Status: done 2026-12-07 (commit `4a0ad5d`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

- Status: done 2026-12-07 (commit `7d1ff20`). Reviewed 2026-12-07 (see **Review 2026-12-07**). **Never executed**, because Docker isn't installed on this machine.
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

- Status: done 2026-12-07 (commit `4f16aae`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

- Status: done 2026-12-07 (commit `98e164b`). Reviewed 2026-12-07 (see **Review 2026-12-07**). The first agent was killed mid-way; a second agent reviewed and finished its uncommitted work.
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

- Status: done 2026-12-07 (commit `d00872e`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

- Status: done 2026-12-07 (commit `52193d0`). Reviewed 2026-12-07 (see **Review 2026-12-07**).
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

### T09 — Per-snapshot (or locked) keyword and semantic indexes

- Status: done 2026-12-07 (PR #2: implementation and tests, ledger records, and two rounds of Codex review fixes). Not yet reviewed by the `/review-code` pass.
- Blockers: T05
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] A test reproduces two concurrent requests on different heads of one repo and shows each gets only its own snapshot's snippets. `src/review/snapshot-index.test.ts` (9 tests: both indexes, interleaved updates, retention, migration, WAL) and `src/worker/index-snapshot.test.ts` (2 tests: two heads reviewed concurrently through `processJob`, then chat and tour on each).
  - [x] Fix with per-snapshot indexes or a per-repository lock; decide with the user, given disk use vs latency. Chose snapshot-scoped rows in the existing per-repository files; the reasoning is below. The user was not asked, because the ticket said to choose whichever the architecture supports and to say why.
  - [x] Consider WAL journal mode for the index databases, and measure it. Enabled, with the numbers below.
- Decision: snapshot-scoped rows, not a lock and not one file per head.
  - A per-repository lock would serialise review, chat and tour for one repository and would have to be held across the embedding call (seconds) and the search, so a chat would wait for a whole review. It also cannot reuse anything, because each request would flip the single index to its own head.
  - One file per head would re-embed the whole repository on every push to the same pull request. That does not fit the three-minute budget, so semantic retrieval would quietly fall back to keyword-only.
  - So both existing files (one per repository) keep their path, and every row records a snapshot key. `snapshotKey(head)` in `src/review/context.ts` is the resolved head commit: the review policy only filters which files of that commit are indexed, so it is not part of the key, and a pull request whose base branch moved still finds the snapshot its review built.
- What changed:
  - Keyword (`context.ts`): `indexed_files(snapshot, path, oid)` primary key and a `snapshot` column on the `source_chunks` FTS5 table; `update` and `search` are scoped by the key the index was opened with.
  - Semantic (`semantic.ts`): `snapshot_files(snapshot, path, oid)` says which files belong to which snapshot; `semantic_files(path, oid)` and `semantic_chunks(path, oid, start)` are a content-addressed cache shared by all retained snapshots, so a file's vectors are embedded once. A search joins through `snapshot_files`, so it only scores its own snapshot's chunks.
  - Retention: `INDEX_SNAPSHOTS = 8` snapshots per file, pruned by a monotone use counter (not a timestamp, so pruning order is deterministic). Pruning the semantic snapshots also deletes vectors no retained snapshot references. A request for an evicted snapshot re-syncs it: the keyword side is cheap, the semantic side re-embeds only what the cache no longer holds.
  - Migration: an index file from before T09 is detected by its missing `snapshot`/`oid` column and dropped on open, then rebuilt by the next update. An index is a cache, so this is safe and needs no version column.
  - WAL: both files open with `journal_mode = WAL` and keep `busy_timeout = 5000`. In-memory indexes (related repositories, the CLI) stay in memory journal mode.
  - The keyword `update` no longer returns early when nothing changed: it now bumps the snapshot's use counter so a snapshot that is only being read is not evicted under the reader. That is one small write per chat message.
- Measurement (throwaway scripts, Linux, Node 22.23.5, 8 cores with load average around 37 from other agents, so medians only):
  - WAL vs rollback journal (DELETE) on the same schema workload (2000 chunks of text plus 384-dimension vectors, write a chunk set then read it back, 24 rounds): median 346 ms (WAL) vs 313 ms (DELETE) in the cleaner run, and 1007 ms vs 256 ms in the worst. Single-writer throughput is unchanged within this noise.
  - The case that matters after T09 is a reader during a write: one thread writes 120 transactions of 5 rows while another reads the same file, 4000 pre-existing rows. Reader p99 was 2.0-4.9 ms with WAL against 5.9-33.7 ms with DELETE, and 1.5-6x more reads completed during the same write workload. `busy_timeout` kept both free of `SQLITE_BUSY`; the journal mode shows up as reader latency.
  - Not measured: real index sizes (a large repository indexes 12 MB of source per snapshot) and the eight-snapshot disk ceiling, which is at most ~96 MB of keyword text plus one shared vector set per retained file, per repository.
- Evidence the tests can fail: making `snapshotKey` return one constant (the pre-T09 behaviour) fails 4 of the 9 engine tests and the worker eviction test, with the old symptom showing up literally (`expected 'export const commonHelper = "beta";' to contain '"alpha"'`). Removing the snapshot rebuild in `answerForReview` fails the worker eviction test on `books.ts`, which only the semantic index can supply.
- Unchanged behaviour: with `EMBEDDING_PROVIDER` unset, review context is the same keyword result as before, within the same snippet and character budget; `retrieveContext`, `RetrievalRequest` and `SemanticSearch` are untouched. The 116 tests that existed before this ticket pass unchanged apart from the new `snapshot` argument on the index APIs.
- Review fix (Codex, P2 on PR #2): PR chat and the code tour could answer from keyword search alone when their snapshot was not in the semantic index (it was evicted, or never built). `answerForReview` now rebuilds the snapshot with `CHAT_INDEX_BUDGET_MS` (20 s) before retrieving, so the question gets semantic context and an unfinished rebuild continues on the next one. `src/worker/index-snapshot.test.ts` has a test for it: nine newer snapshots evict a reviewed head, the test confirms the semantic index is empty for it, and then asserts the chat still returns a file (`books.ts`) that keyword search cannot reach. Removing that rebuild fails the test.
- Second review pass (Codex, two P2s on PR #2):
  - The chat budget was advisory: `SemanticIndex.update` only checked the deadline between file groups, so one embedding request (allowed two minutes) could outlive the 120 s dashboard request. `update` now derives an abort signal from `budgetMs`, cancels the request in flight, and returns `incomplete` with the groups already committed. A caller's abort still throws.
  - `snapshot_meta` was written only at the end of `update`, so a snapshot that failed half way had membership rows but was invisible to retention, which meant intermittent provider failures across new heads could grow the file without limit. The snapshot is now registered (and the file pruned) before any progress is committed.
  - Tests: `snapshot-index.test.ts` gains "stops at the budget while an embedding request is in flight" (a hanging embedder, budget 50 ms, resolves `incomplete` in well under a second, and a caller abort still throws) and "registers a snapshot before it can fail" (ten failing builds leave exactly `INDEX_SNAPSHOTS` rows). Removing the budget handling or the early registration fails them.
- Left for T11 (done there): the vector cache was keyed by (path, blob oid), so a pure rename was still re-embedded, which is exactly T11's second criterion. The key had to drop the path.

### T10 — Cap rendered model output and explain the 100-review inbox limit

- Status: done 2026-12-10 (commit `4f11942`, PR #3). Not yet reviewed.
- Blockers: T07, T08
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] Model Markdown over a size cap is shown as source, with a "show anyway" control. Very large diagrams fall back to source.
  - [x] When the inbox reaches the 100-job window, a note says only the newest 100 reviews are shown.
  - [x] The legacy global `table` and `thead th` rules no longer restyle Markdown tables (they made headers uppercase and nowrap).
  - [x] Playwright covers all three: `src/dashboard/dashboard-output-limits.browser.ts`, 8 tests.
- Notes:
  - The caps live in `markdown.ts`: `markdownSizeLimit` 20,000 characters and `markdownTagLimit` 3,000 `<`. Length alone is not enough. Formatting 50k `<b>` tags (150,000 characters) took 45 s of main-thread time on this machine and 8k tags took 2.8 s, so a second cap counts a cheap proxy for element count (`<`).
  - `Markdown` never parses output over the cap. It renders a note, the first 4,000 characters as source in a `.code-block`, and a `.button.secondary` "Show all N characters" / "Show less" control, all inside the existing `.markdown` wrapper, so `.tour-content`, `.chat-answer` and `.review-summary` keep their look. `markdownPreviewLimit` holds the preview size.
  - `MermaidDiagram` skips mermaid entirely over 4,000 characters (`data-state="oversized"`), so the ~5.7 MB mermaid chunk is not even fetched. It shows the first 4,000 characters and keeps the whole source in a collapsed "Full diagram source" disclosure.
  - The inbox note appears when 100 jobs are loaded: `App.tsx` passes its `maxLimit` (the same 100 the worker clamps to) as `windowLimit`, and `ReviewTable` prints the note instead of "Load more" once the window is full. It never appears while the whole history fits.
  - `styles.css`: the legacy table block is scoped to `.table-container …`, so it only styles the app's own table markup (the inbox renders rows, not a table). `.markdown th, .markdown td` gained `overflow-wrap: break-word`, because without the legacy `nowrap` a narrow column broke words mid-word ("Severit y").
  - T07's `dashboard-sanitizer-challenge.browser.ts` already covered the perf case; its "very large and deeply nested input" test failed before this change on this machine (34.8 s for `manyTags`, over its 20 s budget) and passes in 7.0 s now. Its oversized-diagram test now expects the source fallback instead of `ready`/`failed`.
  - Measured after the change: 50k `<b>` in a tour renders in about 0.2 s, and the 13 hostile inputs in that test together take 7 s.
  - Not covered: `HighlightedCode` (draft tests) has no cap of its own; it highlights whatever the model returns. A draft test over the cap is unlikely and was left out of scope, but it is the next place a huge model payload would land.

### T11 — Semantic index follow-ups from the T04 review

- Status: done 2026-12-10 (PR #4: implementation `62f4632`, plus a follow-up commit that measures the chunk-break threshold against the caller's limit). Not yet reviewed.
- Blockers: T04
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] Lines over 3000 characters (minified files) are split, not silently truncated per chunk. `splitChunkText` in `src/review/semantic.ts`; tests `src/review/semantic.test.ts` ("splits over-long chunk text on line boundaries and never drops characters", "embeds the whole of a minified line, including the text past the character cap").
  - [x] A pure rename (same blob oid) moves chunks instead of re-embedding them. The vector cache is now keyed by blob oid alone and `semantic_chunks` by `(oid, piece)`, with the path on the snapshot's membership row; test `src/review/snapshot-index.test.ts` ("moves the vectors of a pure rename instead of embedding it again") and the rename case in `semantic.challenge.test.ts`.
  - [x] A non-local `http://` base URL with an API key set logs a warning. `cleartextEmbeddingHost` in `src/review/semantic.ts`, warned once by `configuredEmbedder` and read at startup by `main.ts`; tests in `src/review/semantic.test.ts` (the host matrix) and `src/worker/semantic.test.ts` ("warns once when an embedding key would be sent over cleartext http to a non-local host").
  - [x] The shared secret-path filter also excludes `service-account*.json`-style credential files, for both indexes. `SECRET_PATH` in `src/review/context.ts`; test `semantic.challenge.test.ts` ("treats service-account json files as secrets in both indexes") covers `sourceAllowed`, the semantic index and the FTS5 index, plus the secret-file matrix in the test above it.
- What changed:
  - Chunking: a window over `MAX_CHUNK_CHARS` goes through `splitChunkText`, which ends a piece on a line break when that break keeps at least half the budget, otherwise cuts the long line at the cap, and never separates a surrogate pair. Each piece keeps its start line, and `semantic_chunks` gained a `piece` ordinal because all pieces of one minified line start on the same line number. `CHUNKER_VERSION` is now `2`, so stored vectors rebuild on the next update.
  - Rename: `semantic_files(oid)` and `semantic_chunks(oid, piece, start, content, embedding)` are a content-addressed cache; `snapshot_files(snapshot, path, oid)` is the only place a path lives. A file whose oid is cached gets a membership row and no provider call, so a rename, a new head that keeps a file, and two files with identical content all cost one embed or none. A search joins through `snapshot_files` and reports the snapshot's own path, and a hit's text comes from the shared cache. Retention deletes vectors no retained snapshot references, by oid.
  - The embedded text is now the chunk content alone. That is what makes the vector independent of the path: keeping the path in the text would have meant either a path-dependent key or a vector that disagrees with the text it was made from. The cost is that path words are no longer an embedding hint; the diff query still carries every changed path, and paths are still shown with each hit.
  - Cleartext warning: `cleartextEmbeddingHost(provider)` returns `host:port` when a key would go over `http://` to a host that is not `localhost`, `127.*` or `::1`. `configuredEmbedder` warns once per host and never includes the key, and `main.ts` calls it in its `listen` callback, so the message appears at startup. It still warns on the first request if the settings change while the worker runs.
  - Secrets: `SECRET_PATH` gained `[^/]*service[-_]?accounts?[^/]*\.json`, which matches `service-account.json`, `gcp-service-account.json`, `service_account.json` and `serviceaccounts.json`, but not `src/service-account.ts`.
  - Migration: an index file whose vector cache still has a `path` column is dropped and rebuilt on open, like the pre-T09 file. Nothing else about T09 changed: snapshot scoping, the eight-snapshot retention, the use counter, the chat rebuild budget and the WAL settings are untouched, and their tests pass unchanged.
- Evidence the tests can fail (each mutation applied, the named tests run, then the file restored):
  - `splitChunkText` reduced to the old `slice(0, limit)` truncation: both new chunking tests fail, including the missing `tailMarker`.
  - The oid cache replaced with an empty set (pre-T11 behaviour, nothing reused): "moves the vectors of a pure rename", "keeps two heads apart while reusing the vectors of files both heads share" and the rename case in `semantic.challenge.test.ts` fail.
  - The warning disabled in `configuredEmbedder`: the worker warning test fails (the `cleartextEmbeddingHost` matrix is a unit test of the helper and still passes, which is why both exist).
  - The `service-account` alternative removed from `SECRET_PATH`: both secret tests fail.
- Not covered:
  - A real embedding provider and a real rename on a live repository; every test uses a fake embedder.
  - The keyword (FTS5) chunker is unchanged: it has no character cap, so it never truncated. A whole minified line still becomes one FTS5 chunk, which is large but complete, and it is skipped by the snippet budget rather than retrieved. Splitting it would be a behaviour change to keyword chunking that no criterion asked for.
  - The model providers (`OPENAI_BASE_URL`, `ANTHROPIC_BASE_URL`, `OLLAMA_URL`) have the same cleartext-with-key shape as the embedding provider, and only the embedding path warns. That is what T11 asked for; filing the general case would be a new ticket.
  - The 3000-character cap is not configurable.

### P1-01 — Persist the reviewed diff on the worker

- Status: done 2026-12-10, in https://github.com/saadiqhorton/open-greptile/pull/5 with P1-02 to P1-04 as one pull request. Not yet reviewed.
- Blockers: T11
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] A completed review stores per-file status plus the unified patch on the worker, capped at 60 files / 400 KB, and `GET /api/reviews/:id/files` serves it.
  - [x] A test asserts that no diff and no source text reaches Convex.
  - [x] The worker owns the data and Convex stays metadata only: the diff is part of the stored review in `worker.sqlite`, the detail route drops it, and only the new route returns it.
  - [x] The existing secret-path filter applies to what is persisted.
- What changed:
  - `src/review/diff.ts`: `ReviewDiff` / `ReviewDiffFile` (`path`, `basePath` for a rename, single-letter `status`, `additions`, `deletions`, `patch`, `skipped` at the top), `buildReviewDiff(patches, skipped)` and `diffStats(patch)`. `buildReviewDiff` applies `sourceAllowed` to both sides of every file and enforces `MAX_DIFF_FILES = 60` and `MAX_DIFF_CHARS = 400 KB`, counting what it leaves out in `skipped`. A file that does not fit is left out whole, so every hunks' line numbers stay truthful.
  - `src/review/index.ts`: `runReview` calls `buildReviewDiff(patches, skipped)` on the patches it read anyway (no extra git call), and the early "no patches" return gets an empty diff. `ReviewResult.diff` is optional in `src/review/types.ts`, so a stored review from before this change still loads. Two exports were added; no existing symbol was renamed.
  - `src/worker/review-files.ts`: `reviewFiles(review)` returns the stored diff, or an empty one for an older review. `src/worker/main.ts` routes `GET /api/reviews/(id)/files` before the detail route and drops `diff` from the detail response.
  - `src/worker/demo.ts`: every completed demo review carries a five-file unified diff generated with `git diff` from a fixture repository (M/A/M/M/R, +115/−12), so demo mode shows a real diff. The flagship review (#142) also cites one unchanged file, which becomes the outside-diff group.
- Evidence:
  - `src/review/diff.test.ts` (5 tests): status/counts/patch, header lines not counted, the file cap, the size cap, and `.env.local`, `config/service-account.json`, `src/credentials.ts`, `deploy/id_rsa` and a rename from `infra/secrets.yaml` all excluded.
  - `src/review/review.test.ts` "persists the reviewed diff with per-file status and leaves secret paths out": runs the real git fixture and asserts the hunk that holds the finding, and that `.env.local` is nowhere in the diff.
  - `src/worker/review-files.test.ts` (3): the payload, an old review without a diff, and a stored diff without `skipped`.
  - `src/worker/jobs.test.ts`: `saveReview` receives the diff, and the coordinator traffic contains no `diff --git`, patch line or `src/private.ts`.
  - `src/worker/deployment.test.ts`: through the real Convex routes, the stored review has the diff and the `reviewJobs` documents contain no `diff --git`, `@@ -` or `return '120'`.
  - `src/dashboard/dashboard-diff.browser.ts` "a review without a stored diff is explained, and the skipped count is shown" fetches the real endpoint (and a mocked one for the empty and `skipped` states).
- Not covered: a real PR whose review hits the 60-file or 400 KB cap (the review engine caps patches at 30 files / 24 KB first, so the persisted diff is what the model actually read); the demo `changedFiles` counts still differ from the fixture's five files.

### P1-02 — Full diff viewer

- Status: done 2026-12-10 (PR #5). Not yet reviewed.
- Blockers: P1-01
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] The review pane renders a file tree and a syntax-highlighted unified diff.
  - [x] Files collapse individually, and the tree navigates with the keyboard.
  - [x] Playwright proves it at 375 and 1440 px.
- What changed:
  - `src/dashboard/diff.ts` (pure): `parsePatch` (drops the file header, numbers both sides of every hunk, keeps hunk and no-newline rows), `findRow`, `anchorFindings`, `languageForPath` (the languages `src/dashboard/markdown.ts` already registers; anything else is plain escaped text), plus the tour and reference helpers used by P1-03 and P1-04.
  - `src/dashboard/components/DiffViewer.tsx`: the tree (`role="tree"`, roving tabindex, arrows/Home/End, Left/Right collapse/expand, Enter jumps), the per-file header (`aria-expanded`, status letter, `+n −m`), and the rows. Highlighting reuses `highlight()` from `markdown.ts`, one line at a time, so the output is escaped by highlight.js and uses the existing `--code-*` and `hljs*` classes. A file over 120,000 characters is not highlighted, to bound the work.
  - `src/dashboard/styles.css`: new classes only, with `--canvas`/`--surface`/`--code-*`/`--green`/`--red`/`--amber` tokens; the file tree is 190 px beside the diff and stacks above it at 720 px; horizontal scrolling is confined to `.diff-body`.
  - `src/dashboard/api.ts`: `ReviewDiff` / `ReviewDiffFile` types and the optional `Finding.side`.
- Evidence: `src/dashboard/diff.test.ts` (13 unit tests for the helpers) and `src/dashboard/dashboard-diff.browser.ts` — "the full diff shows a file tree and a syntax-highlighted unified diff" (5 files, statuses, hunk/add/delete rows, `.hljs-keyword`, no page overflow at 1440), "each file collapses, and the file tree navigates with the keyboard", "the diff stays readable at 375 px without scrolling the page sideways" (single column, tree above diff, no page overflow).
- Not covered: a diff long enough to need the 60-file/400 KB caps; Firefox and WebKit.

### P1-03 — Anchor findings to the code

- Status: done 2026-12-10 (PR #5). Not yet reviewed.
- Blockers: P1-02
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] Every finding renders inside its file's diff at the cited line, with the code visible.
  - [x] Findings outside the diff get their own group.
  - [x] Clicking a tour or chat reference scrolls to the finding.
- What changed:
  - `src/dashboard/components/FindingCard.tsx` extracts the existing card markup unchanged (severity bar, badges, location, body, suggestion, actions), gaining optional `id`/`targeted`/`onViewInDiff`. The review tab, the diff and the outside group all use it.
  - `DiffViewer` places a finding after the row whose side matches (`RIGHT` → new line, `LEFT` → old line). A finding whose line is not in the persisted hunks, or whose file is not in the diff, is listed under "Findings outside the diff", with the existing "Outside diff" badge for the ones the review already called outside.
  - The review-tab card has a "View in diff" action; the diff card has "Ask in PR chat" and "Copy fix prompt", wired to the same handlers as before.
- Evidence: `src/dashboard/diff.test.ts` (`findRow`, `anchorFindings`) and `src/dashboard/dashboard-diff.browser.ts` "findings render inside their file's diff at the cited line, and outside findings get their own group" — line 74's row precedes its card and contains `idempotencyKey`, line 32's contains `adjustment.amount || undefined`, and the third finding is in `.diff-outside` with `src/ledger/summary.ts:18`.
- Not covered: findings on a renamed file's old path (the review engine already rejects those), and a file with several findings on one line (rendered in index order, not tested).

### P1-04 — Tour / Full diff switch and diff deep links

- Status: done 2026-12-10 (PR #5). Not yet reviewed.
- Blockers: P1-02, P1-03
- Specs: `06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] The review exposes Tour and Full diff tabs.
  - [x] `?tab=diff&file=…&line=…` deep-links to a file and line and survives reload.
  - [x] The tour's file headings link into the diff.
  - [x] The existing tour still works, and chat still works.
- What changed:
  - `src/dashboard/location.ts`: `ReviewTab` gains `diff`; the location gains optional `file` and `line`, read only on the diff tab and only when the path is repository-relative without `..` and the line is a positive integer. `locationSearch` writes them only with `tab=diff`, so the rest of the URL contract from T08 is unchanged. Tab and file changes still `replace`, page and review changes still `push`.
  - `src/dashboard/components/ReviewDetail.tsx`: a fourth tab, "Full diff". The diff is fetched from `/files` only when the diff or tour tab is opened (once per job). `target` comes from the URL; a tour heading, a chat reference or "View in diff" navigates to `tab=diff&file&line`.
  - `src/dashboard/components/CodeTour.tsx`: `splitTourSections` (in `diff.ts`) turns a `### <changed path>` heading into an anchor row with a "View in diff →" button and renders that section's Markdown under it. A tour whose headings do not match the diff renders as one Markdown block, as before, and `.tour-content` still wraps the whole tour.
  - `src/dashboard/components/PRChat.tsx`: an assistant answer gets a "Jump to the diff" row of `path:line` buttons for the findings it cites (`findingReferences`), so a chat reference is clickable. Nothing else about chat changed.
- Evidence: `src/dashboard/location.test.ts` (the deep link, the file/line ignored off the diff tab, unsafe paths and out-of-range lines, the round trip) and `src/dashboard/dashboard-diff.browser.ts` — "a deep link to a file and line survives a reload" (`toBeInViewport` before and after `reload()`), "a tour file heading opens the diff at the finding" (the tour still renders afterwards), "a chat reference jumps to the finding in the diff".
- Existing tests updated: `dashboard-structure.browser.ts` expects four tabs and four steps in the arrow-key walk; `dashboard-rendering.browser.ts` expects the tour's matching heading as an anchor row instead of an `<h3>`, and keeps Stream B's `P1` label; `dashboard-sanitizer-challenge.browser.ts` inspects model markup inside the Markdown wrappers (the new wrapper classes are the app's, not the model's); `dashboard-badge.browser.ts` expects `P1 · 3 findings` because the flagship demo review now carries two inline findings and one outside-diff finding.
- Not covered: a real model tour whose headings are not `### <path>` (falls back to the previous single block); a deep link to a line whose file is not in the diff (opens the diff, scrolls to the outside group).

### P1-05 — P0/P1/P2 end to end

- Status: done 2026-12-10. Part of https://github.com/saadiqhorton/open-greptile/pull/6 (Phase 1 output parity), not yet reviewed.
- Blockers: baseline review
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] The model schema, stored reviews, dashboard badges, GitHub comment text and the badge image use `P0`/`P1`/`P2`. `providers.ts` validates the enum; `src/review/severity.ts` owns the type, rank and mapping; `store.loadReview` migrates; `ReviewDetail.tsx` and `styles.css` use P-levels; the summary table and inline comment headers print them; `badge.ts` prints the highest P-level.
  - [x] A review stored before the change still renders. `migrateReviewSeverities` maps `critical`→`P0`, `high`→`P1`, `medium`/`low`→`P2` on read, so no rewrite is needed. Convex `severityCounts` accepts both shapes and normalizes to `p0`/`p1`/`p2`; old documents keep validating because the legacy keys stay optional.
  - [x] Tests cover the mapping and the migration. `src/review/severity.test.ts` (4 tests: mapping, ordering/confidence, counts, migration identity), `src/worker/store.test.ts` (a legacy row inserted directly into SQLite is migrated by `loadReview`), `src/worker/github.test.ts` (the published table and comment use P1), `src/dashboard/dashboard-rendering.browser.ts` ("finding cards use P-level severity badges").
- Decision: `medium` and `low` both map to `P2`, because Greptile's scale has three levels. Strictness 3 still keeps only `P0`; strictness 1 and 2 both keep every P-level. Dropping `P2` by default would have hidden the medium findings the old default kept, so `P1`/`P2` are not used as a new strictness threshold.
- Convex migration detail: `severityCounts` in `convex/schema.ts` has optional `p0`/`p1`/`p2` and optional legacy keys; `normalizeSeverityCounts` folds `medium + low` into `p2` on read and on the worker finish route.

### P1-06 — One-click suggested fixes

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-05
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] A suggestion that maps to a changed line posts a GitHub suggestion block. `renderFindingComment` in `src/review/summary.ts` emits one only when the model marks the suggestion as a literal replacement (`suggestionIsReplacement`), it is a single line, the finding anchors to a `RIGHT` line that `isAddedLine` proves is a `+` row of the patch, and no newline sneaks in; the fence grows if the suggestion contains backticks. A prose remediation, an old stored suggestion without the flag, a multi-line suggestion and an outside-diff finding stay text. `suggestionText` in `src/review/index.ts` keeps the replacement's leading indentation through validation, because the block is applied as source (Codex reviews P1 on PR #6).
  - [x] A multi-line or outside-diff suggestion stays text. A newline, a `LEFT`/deletion anchor, a context line, a missing patch or an anchored finding moved to `outsideDiff` keeps a plain **Suggested fix** paragraph.
  - [x] Tests cover both cases plus a published-review fixture. `src/review/summary.test.ts` (five suggestion tests, including several hunks and a hostile fence) and `src/worker/github.test.ts` (three published-payload tests: block, multi-line text, outside-diff table with no inline comment).

### P1-07 — Configurable summary sections

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-05
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] `.greptile/config.json` can enable/disable and collapse/default-open the text summary, findings table, confidence score and sequence diagram. `summary.<section>` accepts a boolean or `{ enabled, collapsed }`; the zod schema is part of `ReviewPolicy`, next to ignore patterns, strictness and rules. `ReviewPolicy.summary(paths)` cascades from the repository root to the nearest config that applies to a changed file.
  - [x] The published body changes accordingly, with a test per section. `src/review/summary.test.ts` uses `it.each` over the four sections (disabled removes its marker and content) plus an open/collapsed assertion; `src/review/policy.test.ts` covers defaults, booleans, collapse, cascade, malformed config and strictness; `src/worker/github.test.ts` asserts the default body's sections and table. An outside-diff finding keeps its body and suggested fix under the table, because it gets no inline comment (Codex review P2 on PR #6).
- Note: the effective settings are stored on the review (`ReviewResult.summarySettings`), so publishing uses the same policy revision the review read. A config change applies on the next review; there is no live re-render of an already-stored review. The root config also applies to a revision with no reviewable patches, because such a review still needs its `target` for the clean description sync (Codex review P2 on PR #6).

### P1-08 — Sequence-diagram summary

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-07
- Specs: `07-architecture.md`
- Acceptance criteria:
  - [x] A multi-file PR produces a Mermaid `sequenceDiagram` section (flowchart fallback). The review input sets `diagramRequested` for a change of more than one file when the diagram section is enabled; the prompt asks for a runtime sequence, a flowchart is also accepted, and `verifyResult` stores a source beginning `sequenceDiagram`, `flowchart` or `graph`.
  - [x] It renders on GitHub and in the dashboard. GitHub gets a fenced `mermaid` block inside the configurable section; the dashboard already renders `result.diagram` through `MermaidDiagram`, and the demo's multi-file review now uses a sequence diagram so the existing browser diagram test exercises it.
  - [x] Oversized or unsafe source degrades to text. `diagramBlock` refuses `%%{`, `click`, `javascript:`, HTML, a backtick fence break and anything over 4,000 characters, and the summary renders the source in a `text` fence instead of a `mermaid` one. The dashboard keeps its own 4,000-character cap and render-error fallback from T10.
  - Tests: `src/review/summary.review.test.ts` (a real two-file git fixture and a fake provider: diagram requested and stored, and no request when disabled), `src/review/summary.test.ts` (three diagram tests), `src/dashboard/dashboard-rendering.browser.ts` (the demo diagram renders and its source contains `sequenceDiagram`), plus the existing Mermaid sanitizer/oversize browser tests.
- Not covered: a real model's diagram quality. A model that returns no diagram still gets a summary without that section.

### P1-09 — Summary target

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-07
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] `summaryTarget: review | description | both` posts to the PR description with an idempotent marker that preserves human-written text. `summary.target` in `.greptile/config.json`, with a top-level `summaryTarget` alias for the roadmap's name (`summary.target` wins); `renderDescriptionBlock` wraps the body in `<!-- open-greptile:summary:start/end -->`, and `mergeDescription` removes any earlier block and keeps every line outside it.
  - [x] Repeated reviews update in place. A repeated publish for the same head finds its review marker and rewrites the same description block; a new head replaces the block instead of appending. `review` and `both` still post inline finding comments; `description` posts a marker-only review body that points at the description. A clean automatic review, which posts no inline review, still calls `syncSummaryDescription` so a description summary clears the findings of the previous failing review (Codex review P2 on PR #6).
  - [x] Stubbed-Octokit tests. `publishReviewWith` takes the narrow `PublishClient` that Octokit is wrapped into, so `src/worker/github.test.ts` asserts the exact `createReview` and `pulls.update` payloads: description-only, both, repeated head, new head and the badge embed.
- Not covered: a live PR description update; the tests use a stub and the deployment tests still replace `publishReview` with a mock.

### P1-10 — Badge image

- Status: done 2026-12-10 (Stream B PR #6, pending review).
- Blockers: P1-05, P1-07
- Specs: `00-overview.md`, `07-architecture.md`
- Acceptance criteria:
  - [x] `GET /badge/:owner/:repo/:pr.svg` returns a cached shields-style badge with verdict and finding count and no source text. `src/worker/badge.ts` renders from `{ verdict, findings, highest }` only; `reviewJobFor` selects the completed review job and skips follow-up comment jobs, which save no review (Codex review P2 on PR #6); `main.ts` answers 404 for an unknown/incomplete review, sends `cache-control: public, max-age=60` and an ETag (304 on a match), and caches the response for 60 s.
  - [x] The summary can embed it. With `summary.badge: true` and `PUBLIC_URL` set, the body embeds `[![Open Greptile: P1 · 2 findings](https://…/badge/owner/repo/pr.svg)](…)`; `PUBLIC_URL`'s host is also added to the dashboard host allow-list so GitHub's image request passes.
  - Tests: `src/worker/badge.test.ts` (facts, highest P-level across outside-diff findings, clean/incomplete, no path/title/source, TTL cache), `src/worker/github.test.ts` (embed payload), `src/dashboard/dashboard-badge.browser.ts` (SVG content type, ETag 304, clean badge, unknown 404, no source substrings).
- Note: the badge endpoint is intentionally unauthenticated so GitHub's image proxy can fetch it. It exposes only the verdict, the count and the highest P-level; keep that invariant if the badge is extended. The worker stores those facts per PR in a local `badges` table, so the badge does not depend on the coordinator's 100-job history window; the history lookup remains as a fallback for reviews written before this change (Codex review P2 on PR #6).

### P2-01 — Stage timing instrumentation

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] Each review records fetch / index / model / publish timings on the worker, never in Convex. `src/worker/timings.ts` (`stageTimer`, `recordReviewTimings`) persists a row per review in `worker.sqlite` (`timings`); `jobs.ts` wraps `fetchRepository` and the publish step, and `ReviewOptions.record` carries the engine's own `index` and `model` stages out of `runReview`. The engine reports `index` and `model` through `ReviewOptions.record`, which cannot advance the worker's stage boundary, so `jobs.ts` calls `timer.mark()` before publication and stores wall-clock `total`; the stages cannot overlap and the total is not the stage sum. Evidence: `src/worker/timings.test.ts` (percentiles, summary, "does not double-count the engine stages in the publish stage or the total" with an injected clock, the over-budget warning, and a row with no diff, path or finding), `src/worker/jobs.test.ts` ("records fetch, index, model and publish stage timings on the worker": the saved row, and no stage name in the coordinator traffic), and `src/worker/deployment.test.ts`, which runs a real review through Convex and then asserts `timingStats()` has a fetch, model and total for it.
  - [x] `GET /api/stats` reports p50 and p95. Nearest-rank percentiles over the newest 200 review rows (`summarizeTimings`), per stage and for the total, plus the review count, the slow count and `slowMs`. Evidence: `dashboard-automation.browser.ts` ("the stats endpoint reports p50 and p95 stage timings and no source": 12 demo reviews, `p95 >= p50 > 0` for every stage, total p95 under the budget, and no `src/` or diff text in the payload).
  - [x] A review exceeding 3 minutes logs a warning. `slowReviewMs = 180_000`; the warning names the pull request and the stage breakdown and nothing else. Evidence: `timings.test.ts` ("records a review and warns past three minutes without any source in the line": no warning at 128 s, one warning at 193 s containing `acme/app#7` and `193s`, and `slowReviews` counted once).
- Measured on the demo (`GET /api/stats` in demo mode, 12 fixture reviews): fetch p50 3.54 s / p95 7.32 s; index 1.22 s / 3.11 s; model 51.9 s / 96.4 s; publish 1.18 s / 2.24 s; total p50 57.8 s / p95 109.1 s. Demo mode runs no model, so those rows are a fixture shaped like a real review; the same summariser is what a live worker reports.
- Measured on a real pipeline run instead (throwaway script, this repository at three commit pairs, the real git snapshot and FTS5 index, a fake Ollama provider, Node 22.23.5): fetch p50 210 ms / p95 234 ms; index 667 ms / 1226 ms; model 16 ms / 40 ms (fake provider); total p50 0.89 s / p95 1.39 s. The instrumentation is real; the model stage is the only one that needs a live provider before the three-minute claim can be verified.
- Not covered: a publish stage against live GitHub; a review that fails mid-way records nothing (the finish path is unchanged).

### P2-02 — Review status check

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] Publishing creates or updates exactly one check run per head commit. `reviewCheckName` is a fixed name; `upsertReviewCheck` lists the ref's runs, takes the newest run with that name and head, updates it, and only creates when there is none. Every return path of `publishReviewWith` reports it (a saved publication and a found prior review included), and a clean automatic review reports one from `jobs.ts`. Evidence: `src/worker/github.test.ts` ("creates exactly one check run per head and never a second one": the exact create payload, then one update of id 900 and still one create; "reports the check for every publish path, including one that was already posted"). One check run, never a second.
  - [x] Conclusion by verdict (success / neutral / failure, neutral for an incomplete review). `reviewCheckFacts` maps clean → success, findings → failure, incomplete → neutral. Evidence: "maps the verdict onto the conclusion, with neutral for an incomplete review".
  - [x] Updated on rerun and when a newer head supersedes an older one. A rerun updates the existing run; `supersedeReviewCheckFor` closes the older head's run as neutral with "superseded" when `processJob` finds `stale_revision`. Evidence: the update-on-repeat test above, "closes the older head's run as superseded when a newer head arrives" (the old run neutral, the new head gets its own single run), and `jobs.test.ts` ("reports a check run for a clean automatic review and closes it when the head is superseded").
- The check output carries the count and the highest P-level only; the test asserts no path, title or source line in the payload. A checks-API failure is logged and never fails a publication that already succeeded ("does not fail a publish that already succeeded when the checks API is down").
- Not covered: a live check run on github.com, and a second run created by GitHub's own re-run button (the updater always picks the newest id so it is not stranded, but older duplicates are not deleted).

### P2-03 — Per-PR filters

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend + frontend
- Acceptance criteria:
  - [x] Label, author, base-branch and title/description globs decide whether to review, with `.gitignore`-style patterns. `filters.{labels,authors,baseBranches,title,description}` in `.greptile/config.json`, matched by `src/review/filters.ts`: `*` and `?` wildcards, a leading `!` re-includes, the last matching pattern in a field decides, and a match means skip. Evidence: `src/review/filters.test.ts` (5 tests: the wildcard matrix including a multi-line description, every field, negation and last-match-wins, field order, the reason format) and the three new `policy.test.ts` cases (root-only, malformed block ignored).
  - [x] A skipped PR finishes with a distinct `filtered` outcome carrying which rule matched. The decision is `reviewPreflight` in `src/review/index.ts`, run after the fetch and before the index, the model or any publication; it reads the policy at the base commit and the pull-request facts `fetchRepository` reads from the live pull, so a removed label or an edited title applies to the next rerun. The job finishes with Convex status `filtered` and the rule is stored in the worker's `filter_reasons` table. Evidence: `jobs.test.ts` ("finishes a filtered pull request without indexing, calling the model or publishing": the finish payload is only `{ status: 'filtered', draft: false }`, no timings, no model, no publish, and `wip` nowhere in the coordinator traffic); `deployment.test.ts` ("skips a pull request that a filter matches, keeps the reason on the worker, and still reviews the next one") runs the real routes, asserts `filtered` in Convex, `label: wip` from the worker store, no model input, no publish, no check run, and reviews a control PR whose live facts no longer carry the label (the label-removal-rerun case).
  - [x] The dashboard shows that reason on the row. `GET /api/history` merges the worker-held reason, `jobOutcome` labels the row `Filtered`, the byline reads `reason: label: wip`, and the detail pane explains the skip and offers a rerun. Evidence: `dashboard-automation.browser.ts` ("a filtered pull request shows the rule that skipped it").
- Decision: the intake cannot read the repository config (there is no checkout and the PR title and body must not cross to Convex), so the job is still enqueued and the preflight decides before any review work. That is what makes the skip explainable on a row, which the ticket asks for.
- Not covered: a filter change taking effect without a new review job; case-insensitive matching (patterns are case-sensitive, like `.gitignore` on Linux).

### P2-04 — Draft opt-in

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] `reviewDrafts: true` reviews drafts; the default still ignores them. The webhook now enqueues a draft with `draft: true` (metadata only, no title or body) instead of dropping it, and `reviewPreflight` finishes it as `filtered` with the reason `draft` unless the root config opts in. Evidence: `webhook.test.ts` ("enqueues a draft with the flag instead of dropping it"), `policy.test.ts` (the opt-in, root-only), and `deployment.test.ts` ("ignores a draft by default and reviews it when the base branch opts in": no model call and `filtered` in the default case, `completed` with a model call when the base commit sets `reviewDrafts`).
  - [x] `ready_for_review` promotes an existing draft job rather than creating a second one. Convex `enqueue` re-queues the same row (generation + 1, attempts reset) when the draft flag clears, and `finish` keeps the job queued when a promotion lands during the draft preflight. Evidence: `convex/jobs.test.ts` ("keeps one job for a draft and re-queues it when the pull request is ready for review": one row before and after, generation 2, draft cleared, one claim; "a draft promotion that lands during the draft preflight keeps the job queued").
  - [x] Drafts are never auto-approved. The publisher only ever posts `event: 'COMMENT'`, and a job that was not opened from a draft cannot publish against a draft revision. Evidence: `github.test.ts` ("publishes a draft review as a comment, never as an approval": `COMMENT`, no `APPROVE` or `REQUEST_CHANGES` anywhere in the payload, and the check run reports the verdict; "refuses to publish a job that was not opened from a draft against a draft revision").
- Trade-off: every draft head now creates one cheap job that finishes `filtered` (no index, model, check run or comment). The alternative, reading `reviewDrafts` at intake, needs a cached policy and would make the decision invisible in the inbox.

### P2-05 — Comment types and nitpicks

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend
- Acceptance criteria:
  - [x] `commentTypes: [logic, syntax, style]` plus a nitpick level, enforced **after** finding validation. The model schema gained `category` and `nitpick` plus the prompt instruction; `ReviewPolicy.commentTypes(path)` and `nitpickLimit(path)` cascade from the root to the nearest config (`off` = 0, `low` = 1, `high` = unlimited, the default); `verifyResult` applies them after the source-line, severity and dedupe checks. Evidence: `policy.test.ts` ("keeps every type and nitpick by default, and filters by the nearest config", "maps the nitpick level to a cap and ignores a malformed value") and `review.test.ts` ("enforces the configured types and nitpick level after validating each citation": only the logic P1 and the one allowed nitpick survive, and a disabled-type finding with a bad citation is still counted as unverified, proving the order).
  - [x] A disabled type never appears in stored findings, the dashboard or the published body. There is one enforcement point, the stored review: `/api/reviews/:id` and `renderSummary` / `renderFindingComment` read exactly those findings. Evidence: the engine test asserts the hidden titles and text are absent from the whole stored result; `deployment.test.ts` ("stores and publishes only the comment types the base config allows") runs a real review through Convex with a base config of `commentTypes: ["logic"]` and asserts the stored review (what `/api/reviews/:id` serves and what the summary reads) and the `publishReview` argument contain only the logic finding.
- Not covered: changing `commentTypes` never rewrites an already-stored review; only the model supplies `category`, so a provider that omits it fails schema validation as before.

### P2-06 — Enforce rule severity

- Status: done 2026-12-21, Phase 2 pull request. Not yet reviewed.
- Blockers: baseline review
- Specs: `07-architecture.md`
- Layer: backend + frontend
- Acceptance criteria:
  - [x] A structured rule's `low`/`medium`/`high` filters findings instead of only being prefixed into the prompt. `ReviewPolicy.minimumSeverity(path)` now takes the strictest of the strictness setting and every active rule whose scope covers the path, mapping the rule label through `normalizeSeverity` in `src/review/severity.ts` (one mapping, not a second one); the `[high]` prefix stays in the prompt. Evidence: `policy.test.ts` ("raises the minimum severity for the paths a rule covers", "respects disabled rules and a nested override", including strictness P0 + a high rule) and `review.test.ts` ("drops a finding below the severity a structured rule sets for its scope": a P2 under a `high` rule is dropped, a P1 under it and a P2 outside its scope are kept, and the rule still reaches the prompt).
  - [x] The dashboard gets a rule tester that shows what would be posted for a sample diff. `POST /api/policy/preview` runs `src/review/preview.ts` over the sample diff with the repository's policy (demo mode loads a fixture config through the same loader) and returns the changed files, the rules in force, the minimum severity per file, the comment settings, a verdict per severity × type sample plus one nitpick, and the rendered GitHub comment for a posted sample. The Settings page renders it as `PolicyTester` with new classes that reuse the existing tokens. Evidence: `src/review/preview.test.ts` (4 tests: changed paths and the cap, the rules and minimum severity, every decision reason including the disabled type and the spent nitpick budget, and an empty diff) and `dashboard-automation.browser.ts` ("the rule tester shows what would be posted for a sample diff": the rule text, `Minimum severity P1`, `Comment types logic, syntax`, the filtered reasons, and the posted `**P0 · Sample finding**` comment).
- Consequence of the single mapping: `medium` and `low` both map to P2 (the P1-05 decision), so only `high` raises the bar to P1. Documented rather than adding a second severity scale.
- Not covered: a live-mode preview for a repository that has never been reviewed (the endpoint answers 409 `preview_unavailable`; demo mode always works).

### P1 review fixes (Codex, 2026-12-10)

Three P2s from the automated review on PR #5, each with a regression test that fails without the fix:

- Aborting the `/files` request by leaving the diff or tour tab left the "already requested" marker set, so the next visit never fetched and showed "Loading the reviewed diff…" forever. The effect cleanup now clears the marker (and `diffError`) for an unfinished request. `dashboard-diff.browser.ts` "leaving a code tab before its diff arrives does not strand the viewer" holds the first response with `page.route` until after the tab switch, then expects a second request and the rendered file.
- The deep-link file whitelist only allowed `[\w.@+/-]`, so a path the dashboard itself wrote (`app/users/[id]/page.tsx`, `app/(auth)/login/page.tsx`, a space) was dropped on reload. Validation now rejects only a leading slash, a backslash, a `..` segment, a control character and an over-long value. `location.test.ts` covers both sides.
- A deep link to a file without a line selected the file but never scrolled to it. The viewer falls back to the file section when there is no line or finding to centre. `dashboard-diff.browser.ts` "a deep link to a file without a line still scrolls to that file".

Both browser tests were run with the fixes reverted to confirm they fail.

### P2 review fixes (Codex, 2026-12-21)

Four P2s from the automated review on the Phase 2 pull request, each fixed on the branch with a regression test:

- The publish timing included the index and model stages a second time, because `record()` does not advance the stage boundary, so `/api/stats` inflated publish and the total and could produce a false three-minute warning. `stageTimer` now exposes `mark()` and `elapsed()`, `jobs.ts` resets the boundary before publication and stores the wall-clock total, and `summarizeTimings` prefers that total over the stage sum. `timings.test.ts` "does not double-count the engine stages in the publish stage or the total" drives it with an injected clock (publish 10 ms, not 290 ms).
- A `*pattern*` filter could not match a multi-line pull-request description, because `.` does not cross a line break, so a PR that should be skipped was reviewed. `globMatch` compiles with the `s` flag; `filters.test.ts` has the multi-line case.
- The PR facts were captured at webhook time, so removing a `wip` label (which GitHub reports as a `labeled`/`unlabeled` event the intake ignores) and rerunning still filtered the PR. `fetchRepository` now reads the facts from the live pull it already fetches, the webhook facts cache is gone, and the deployment test's control PR is the same PR with the label removed.
- The GitHub App setup in the README only asked for Checks read, which cannot create a check run. The README now asks for Checks read/write, says the check is skipped with a warning when the permission is missing, and notes that an existing installation must accept the upgrade.

## Flowcheck (branch `feat/flowcheck`)

Spec: `.agentic/spec/09-flowcheck.md`. User docs: `docs/flowcheck.md`. Ticket backend: `local`.
Flowcheck is a feature name chosen to avoid reusing a competitor's name (see the project memory note).

| ID | Title | Status | Blockers | Specs to read | Layer |
| --- | --- | --- | --- | --- | --- |
| FC-01 | Code graph and blast radius | done 2026-12-20 (feat/flowcheck); review pending | baseline review | 09 | backend |
| FC-02 | Flow files, approval, candidates | done 2026-12-20; review pending | FC-01 | 09 | backend |
| FC-03 | Sandbox config, docker args, egress proxy, checkout | done 2026-12-20; review pending | FC-02 | 09 | backend |
| FC-04 | Sandbox image and in-container runner (browser and desktop) | done 2026-12-20; browser flows verified in Docker, desktop passes on an empty virtual display | FC-03 | 09 | backend |
| FC-05 | Orchestrator (runFlowcheck) | done 2026-12-20; review pending | FC-04 | 09 | backend |
| FC-06 | Evidence, PR comment, worker hook | done 2026-12-20; live PR comment not verified | FC-05 | 09 | backend |
| FC-07 | Dashboard API and panel | done 2026-12-20; checked in a browser at 1280 and 390 px with seeded data | FC-06 | 06, 09 | frontend |
| FC-08 | Convex finish counts | done 2026-12-20; review pending | FC-06 | 07, 09 | backend |

### Not yet verified
- A live GitHub pull request receiving the comment.
- Allowlist network mode in a container, and the Tailscale path (no tailnet available).
- Desktop flows against a real GUI application.
- The panel on the real Findings tab with a live worker (checked only in demo mode).

## Handoff


- Last agent: implement (dispatched worker), P2-01 to P2-06 (Phase 2 automation, one pull request); before that: implement (dispatched worker), P1-01 to P1-04 (stream A, PR #5); implement (dispatched worker), P1-05 to P1-10 (Stream B, PR #6); implement (worker), T11; implement (worker), T10; implement (dispatched worker), T09. Before that: implement (Claude coordinator), T02, T03, T04, T05, T07, T08
- Date: 2026-12-21
- How it ran:
  - P2-01 to P2-06 were implemented by one dispatched worker in the `ogr-p2-automation` worktree, branched from `main` at `6ea03d8`, as one pull request in ticket order: the branch was rebased onto `8e70eef` (PR #9, the diff clip and tree label fix) with no conflicts, and re-verified; one implementation commit for all six tickets (the preflight, policy, timing and check-run changes share the same files, so splitting them per ticket would have been a patch-surgery exercise rather than a reviewable history) and one ledger and spec commit, kept separate so a rebase only has to resolve this file. They are one artefact: the preflight decides filters and drafts, the preflight path and the check run are what "decide and report like an automation" means, and the comment settings and rule severity are the same policy object the rule tester previews. `DiffViewer.tsx` and the diff CSS block were not touched (another worker owns them); `styles.css` gained one new block at the end for the rule tester. `.agentic/state.md` is the expected conflict with any branch that also edits this ledger.
  - P1-05 to P1-10 were implemented by one dispatched worker in the `ogr-p1-output` worktree, branched from `main` at `b1ae60f`, and landed as one pull request rather than six. The diff-view work (P1-01 to P1-04) runs in parallel in `ogr-p1-diff`; this branch keeps its edits to `src/review/index.ts`, `src/worker/main.ts` and `src/dashboard/components/ReviewDetail.tsx` surgical and does not rename their symbols.
  - The branch was rebased onto `a57a396` (PR #7, the dashboard design pass) before merge. The only conflict was `src/dashboard/styles.css`; main's restyle won, and this branch's severity work stayed semantic: the `P0`/`P1`/`P2` labels, the `data-severity`/`data-tone` attributes in `ReviewDetail.tsx`, and one mapping in `src/review/severity.ts`, with no colour or badge markup in the review output.
  - T10 was implemented by a dispatched worker in its own worktree (`ogr-t10-dashboard`), based on `main` after PR #1 merged (`db92026`). Its branch is `saadiqhorton/ogr-t10-dashboard`, PR #3 against `main`.
  - T11 was implemented by a dispatched worker in its own worktree (`ogr-t11-semantic`), branched from `main` after T09 (`b3e4d60`) and T10 (`e38e255`) merged. Its branch is `saadiqhorton/ogr-t11-semantic`.
  - Earlier tickets each had their own sub-agent worktree under `.claude/worktrees/`.
  - T02, T03, T04, T07 and T08 ran in parallel. T05 ran after T04 merged.
  - The coordinator merged each branch into `docs/adopt-agentic-engineering` with `--no-ff`. The only conflict was in README (T02 vs T03), resolved by keeping both texts.
  - A usage-limit stop and a session restart interrupted the agents. They were resumed from their saved worktrees; see T05's status for how it was finished.
  - T09 was implemented in its own worktree (`ogr-t09-index`, branched from the PR #1 branch) and opened as https://github.com/saadiqhorton/open-greptile/pull/2 against `main`, because PR #1 was merged into `main` as `db92026` while T09 was in progress. Its base commit is in `main`, so the PR diff is only T09.
- Verification for P2-01 to P2-06 on this worktree (`saadiqhorton/ogr-p2-automation`), on Node v22.23.5 (Linux; the repo asks for 24 and CI runs 24), with `npm ci` first:
  - `npm run check`: exit 0
  - `npm test`: 30 files, 258/258 passed (28 files, 219/219 before this phase; 39 new)
  - `npm run build`: ok
  - `rm -rf .data/browser-demo && npm run test:browser`: 104/104 passed before the rebase (101 before, 3 new in `dashboard-automation.browser.ts`), and 107/107 after rebasing onto `8e70eef` (PR #9 added three diff-view tests)
  - `GET /api/stats` on the demo: 12 reviews, fetch p50 3.54 s / p95 7.32 s, index 1.22 s / 3.11 s, model 51.9 s / 96.4 s, publish 1.18 s / 2.24 s, total p50 57.8 s / p95 109.1 s. See P2-01 for the real (fake-provider) measurement of the same code path.
- Not verified for this phase:
  - live GitHub: the check-run payloads, the draft→ready promotion, and a draft review published as a comment are all stubbed precisely (`github.test.ts`, `convex/jobs.test.ts`) but never sent to api.github.com, which is still unverified.
  - a real model's `category` and `nitpick` values; the prompt asks for them and the schema requires them, and every test uses a fake provider.
  - the live-mode rule tester (it needs a reviewed repository on the worker); demo mode and `preview.test.ts` cover the logic.
- Verification for P1-01 to P1-04 on this worktree (`saadiqhorton/ogr-p1-diff`), on Node v22.23.5 (Linux; CI runs 24), with `/usr/bin/chromium` in `DASHBOARD_CHROMIUM_PATH`, after the final rebase onto `64ab97a` (Stream B) and the design pass (`a57a396`):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 27 files, 219/219 passed (191 before this stream, 28 new)
  - `npm run build`: ok
  - `rm -rf .data/browser-demo && npm run test:browser`: 97/97 passed (87 before this stream, 10 new in `dashboard-diff.browser.ts`)
  - The new browser tests were also run on their own at 1440 and 375 px before the whole suite.
  - This machine was under heavy load (load average ~45 on 8 cores) for several runs; one run at that load lost the demo web server part-way through and produced connection-refused and 30 s timeouts, and the sanitizer's 20 s `longLine` budget was exceeded once. The same tests passed on a clean run, and the final run above was clean.
  - Mutation checks were not run for this stream (unlike T09-T11); the caps, the secret filter and the deep-link validation each have a unit test and the demo fixtures make the UI path observable. A `/review-code` pass should write the challenge cases.
- Verification for P1-05 to P1-10 on the `ogr-p1-output` worktree, on Node v22.23.5 (Linux; the repo's `engines` asks for 24 and CI runs 24):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 24 files, 191/191 passed (136 before Stream B, 55 new)
  - `npm run build`: ok
  - `npm run test:browser`: 87/87 passed against a fresh demo data dir and a demo worker started on 4318, after the rebase (80 before Stream B, 3 new Stream B tests, 4 visual tests from PR #7). Port 4317 was held by the concurrent diff-view worker's demo, so the suite was run with `DASHBOARD_DEMO_URL=http://127.0.0.1:4318`. One existing sanitizer test hardcoded `127.0.0.1:4317` when collecting third-party requests; it now derives the origin from `page.url()`, which is the only test-only change outside the new files.
  - One full unit run after the rebase failed `deployment.challenge.test.ts` ("supersedes an older head...") under heavy load; the test passed on its own and the full suite passed 191/191 on the next run. That test is unchanged by this branch.
- Codex reviewed PR #6 four times; every finding was fixed on the branch before merge:
  - P1: `verifyResult` trimmed a suggestion's leading whitespace, so a one-click suggestion could lose the indentation that matters in Python and other indentation-sensitive code. `suggestionText` now keeps the replacement's indentation and only drops blank lines at the ends.
  - P2: outside-diff findings lost their explanation because they get no inline comment. The findings section now adds an "Outside the diff" list with body and suggested fix.
  - P2: the badge could select a follow-up comment job, which completes without saving a review. `reviewJobFor` now picks a completed review job (`commentId === undefined`).
  - Second review, P1: a one-line remediation sentence could be applied as source because the schema did not distinguish literal replacement code from prose. The model now sets `suggestionIsReplacement`, the renderer requires it, and a missing or false flag keeps the suggestion as text (old stored reviews included).
  - Second review, P2: a clean automatic review never refreshed a description summary. `jobs.ts` now calls `syncSummaryDescription` for a clean automatic review when the target includes the description.
  - Third review, P2s: the summary config is applied from the root even when a revision has no reviewable patches; badge facts are stored per PR in the worker database instead of relying on the 100-job history window; and a replacement over the 1,000-character storage cap is no longer marked as one-click applicable.
  - Fourth review, P2s: the description is synced before `beginPublication`, so a transient GET/PATCH failure cannot strand the reservation and block every retry for that head; and `syncDescription` receives the `beforePost` generation guard, so the early-return (already published) paths cannot overwrite the description from a stale request.- Verification for T11 on this worktree, on Node v22.23.5 (Linux; the repo's `engines` asks for 24 and CI runs 24):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 17 files, 136/136 passed (130 before this ticket, 6 new)
  - `npm run build`: ok
  - `rm -rf .data/browser-demo && npm run test:browser`: 80/80 passed. No dashboard source changed, but `main.ts` (which `demo:free` starts) now reads the embedding settings at startup, so the demo path is covered too.
  - The pre-change baseline on the same machine was 17 files, 130/130.
- Verification for T10 on this worktree, on Node v26.7.0 (Linux, Playwright's bundled Chromium):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 15 files, 116/116 passed
  - `npm run build`: ok, 388 kB main bundle
  - `rm -rf .data/browser-demo && npm run test:browser`: 80/80 passed (72 existing, 8 new in `dashboard-output-limits.browser.ts`)
  - The pre-change baseline on the same machine was 71/72: `dashboard-sanitizer-challenge.browser.ts` "very large and deeply nested input" failed with `manyTags: 34800 ms` against its 20 s budget, which is the bug this ticket fixes.
- Verification history on `docs/adopt-agentic-engineering` (2026-12-07, `npm run check`, `npx vitest run --exclude '.claude/**'`, `npm run build`, `test:browser`): check exit 0, 10 files 49/49 unit tests, build ok, 26/26 browser tests.
- Verification after T09 (same commands, Node 22.23.5 on Linux; the branch also ran green in CI on PR #2, `verify` and `docker-smoke`):
  - `npm run check`: exit 0
  - `npm test`: 17 files, 130/130
  - `npm run build`: ok
  - `npm run test:browser`: 71/72 on this machine, and 71/72 on a pristine `origin/main` worktree (see below). CI's `verify` job, which runs the same suite, passed, so the suite is 72/72 on a quiet machine.
  - The one failure is `dashboard-sanitizer-challenge.browser.ts:216` ("very large and deeply nested input"): its 20 s per-payload budget is exceeded by `manyTags` (50k `<b>` tags) at 20–36 s. It failed identically on a pristine `origin/main` worktree, and this machine was carrying four other agents' suites at load average ~30. The test is T10's subject and predates T09; the dashboard sources are untouched by T09 (`git diff 4bdb3a3 -- src/dashboard` is empty), and the demo tour endpoint that the test drives is generated synchronously without the index.
- Not verified:
  - the Docker smoke test locally (no Docker). CI's `docker-smoke` job passed on PR #2 and PR #3.
  - real embedding providers
  - live (non-demo) GitHub mode
  - browsers other than Chromium, and the capped views outside the demo fixtures
- GitHub:
  - `origin` is `https://github.com/saadiqhorton/open-greptile.git`.
  - Before adding it, both branches and their history were scanned for secrets. The scan was clean: only `.env.example` placeholders and the smoke script's runtime dummy key.
  - Pushed 2026-12-07 with `gh` (signed in as the repo owner) as a one-off credential helper. The repo is public. PR #1 (`docs/adopt-agentic-engineering` → `main`) merged 2026-12-10 as `db92026`. New ticket branches should be cut from `main`.
  - T09 is PR https://github.com/saadiqhorton/open-greptile/pull/2 (`saadiqhorton/ogr-t09-index` → `main`): implementation and tests, ledger records, and the Codex review fixes. The branch was rebased onto `main` after T10 merged (`e38e255`), so the PR merges cleanly; `verify` and `docker-smoke` passed before the rebase and are rerun on the rebased head. Individual commit hashes are in the pull request rather than here, because a rebase rewrites them.
  - T10 is PR https://github.com/saadiqhorton/open-greptile/pull/3 (`saadiqhorton/ogr-t10-dashboard` → `main`), merged 2026-12-10 as `e38e255`.
  - T11 is PR https://github.com/saadiqhorton/open-greptile/pull/4 (`saadiqhorton/ogr-t11-semantic` → `main`), based on `main` at `b3e4d60` (T09 merged).
  - P1-01 to P1-04 are one pull request, https://github.com/saadiqhorton/open-greptile/pull/5 (`saadiqhorton/ogr-p1-diff` → `main`), cut from `main` at `b1ae60f` (T11 merged). The four tickets are deliberately one PR because they are one artefact: the diff, its viewer, the anchored findings and the links into it. The branch also rebases over the concurrent GitHub-output-parity work if `main` moves; `.agentic/state.md` is the only expected conflict.
- What remains:
  - P2-01 to P2-06 are implemented and waiting for review (`/review-code`). They are the Phase 2 automation pull request against `main`; the ledger is the only expected conflict with a concurrent branch. Review tiers, the policy editor and auto-approve are deliberately not started: auto-approve in particular needs its own test matrix.
  - P1-01 to P1-04 (PR #5) are implemented and waiting for review (`/review-code`). The other stream of the Phase 1 successor plan (GitHub output parity, then P1-11 legibility and P1-12 screenshot baselines) owns its own tickets and PR; this branch deliberately touches `src/review/index.ts`, `src/review/types.ts`, `src/worker/github.ts` and `src/worker/main.ts` only additively.
  - T09, T10 and T11 are implemented and waiting for review (`/review-code`). T11 is the last ticket in that list.
  - P1-05 to P1-10 are implemented and waiting for review (`/review-code`). The Stream B pull request is https://github.com/saadiqhorton/open-greptile/pull/6 against `main`; watch its checks and reviews, then merge after the diff-view pull request if `state.md` conflicts.
  - T09, T10 and T11 are implemented and waiting for review (`/review-code`).  - Remove finished worktrees: `git worktree remove` for each one under `.claude/worktrees/` and `ogr-t10-dashboard` / `ogr-t09-index` once merged.
- Review status: Phase 2 (P2-01 to P2-06) is not yet reviewed. PR #12's six findings were fixed after Astra 6.3's 2026-12-18 review; see **Review 2026-12-18, fixes** above. T01 and T06 reviewed 2026-11-29. T02–T05, T07 and T08 reviewed 2026-12-07 (see **Review 2026-12-07**). T09–T11 were filed by that review; T09, T10 and T11 were implemented 2026-12-07, 2026-12-10 and 2026-12-10 and are not yet reviewed.

### Dashboard design pass (2026-12-10)

- Board bounded to the viewport (inbox list and review pane scroll, not the page); stacked and bounded at ≤900 px. Selecting a row resets the pane and, when stacked, scrolls it into view.
- Inter Variable self-hosted via `@fontsource-variable/inter`; type steps 11/12/13/14/16/20, secondary text ≥4.5:1, `.text-action` and chips ≥28 px.
- Inbox row rebuilt to three lines (~72 px); GitHub link appears on hover, focus and selection. First-run state offers "Connect a repository"; empty filters offer "Clear search and filters"; skeletons reserve the board geometry.
- Screenshot baselines (`src/dashboard/dashboard-visual.browser.ts`, PNGs in `src/dashboard/__screenshots__/`) at 375, 900 and 1440 px: closes P1-12. Update with `--update-snapshots` when a visual change is intended.
- Not done: `ReviewDetail.tsx` internals (clean-review copy repeats, the diff viewer surface) wait for stream A to land.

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

## Review 2026-12-07

- Reviewers: five fresh Sonnet sub-agents with no implementation context, one per ticket (T07 and T08 shared one because the browser suite uses a fixed port). Each worked in its own worktree reset to `ec7bed3` and was told not to trust commit messages or this ledger. Their branches were merged into `docs/adopt-agentic-engineering` with no conflicts.
- Note: the reviewers' worktrees were created from `main` (`b35b2ff`), not from the working branch. Each noticed and ran `git reset --hard ec7bed3` before reviewing.

### T02 (commit `1a70939`)

- All 5 criteria pass. No bugs found, and no production code changed.
- Mutation checks: each mutation below made its test fail.
  - turning off keyword retrieval
  - the `enqueue` duplicate guard
  - the lease expiry check, and separately the lease-identity check
  - `invalidateOlderRevision`
  - `maxAttempts`
  - the policy filter
- Added `src/worker/deployment.challenge.test.ts` (13 tests):
  - a newer push superseding a running job, and older heads dropped
  - redeliveries with a different action
  - rejected deliveries: bad or empty signature, foreign installation, draft
  - lease renew and expiry races
  - backoff of 5/10/20/40 s, then failure on attempt 5; repeated dying workers fail with `lease_expired`
  - a provider 503 requeues the job
  - an ignored-path caller is excluded, with a control case
- Not covered: the 25 s heartbeat timer, and repeated provider failure through `processJob`.

### T03 (commit `741ab09`)

- All 3 criteria pass on reading the script and config. Docker isn't available locally, but the CI `docker-smoke` job passed on GitHub run 47979178143. The reviewer did not confirm that run's commit.
- Fixed: the signal trap could exit 0 after Ctrl-C. EXIT now cleans up; INT exits 130 and TERM exits 143.
- Added `src/worker/docker-config.test.ts` (3 tests). They keep these aligned across the Dockerfile, compose files, script and `config.ts`:
  - the secret path and env var name
  - `--demo`
  - port 4311
  - `USER node`
- Minor, not filed: a crashed container takes the full 60 s to fail; the Compose ≥ 2.24 requirement is only a comment.

### T04 (commit `0df01cc`)

- All 4 criteria pass. The privacy test is structural: it covers the only Convex path, `renew`/`finish`.
- Mutation checks: `redirect: follow` with an always-sent auth header, and removing the hash skip. Both made tests fail.
- Added `src/review/semantic.challenge.test.ts` (16 tests):
  - renames, duplicate content, binary, empty, oversized, CRLF and unicode files
  - abort mid-batch, and concurrent updates
  - bad vectors: wrong count, NaN, infinity, zero, mixed dimensions
  - secrets never embedded
  - the key never logged
  - bearer header only sent when a key is set
- Fixed in `src/review/semantic.ts`:
  1. Infinite-norm vectors were stored as NaN or zero; they now throw `provider_response`.
  2. A dimension change with the same model name failed forever; the index now rebuilds.
  3. The 3000-character chunk cap could split a surrogate pair.
- Follow-ups filed as T11.

### T05 (commit `239c4b8`)

- All 3 criteria pass. No code bugs found.
- Mutation testing: 10 mutations of `retrieveContext`. The existing tests killed 8. Removing the fusion sort and removing the overlap boost survived until the reviewer added fusion-order tests.
- Added `src/review/retrieval.challenge.test.ts` (23 tests):
  - budget boundaries, and `maxSnippets` of 0
  - fusion order
  - query caps, stopword-only questions, empty or huge diffs
  - abort and failure fallback
  - secret and ignored paths, renames and deletes
  - prompt injection in a retrieved file staying as data
- Not tested: the non-demo `/chat` and `/tour` HTTP handlers. `main.ts` starts its server at import, so there is no handler to call in a test; `answerForReview` is covered instead.
- Filed T09 for shared per-repository index contention.
- Not filed (pre-existing): when git reports a rename as delete plus add, the added file can come back as context.

### T07 and T08 (commit `564031c`)

- All criteria for both tickets pass, after the fixes below.
- Sanitizer and Mermaid: about 45 hostile payloads were neutralized, and Mermaid `click` and `%%{init}%%` overrides never executed.
- Fixed:
  1. Model HTML could keep dashboard class names and restyle or imitate the UI. Only `code-block`, `hljs*` and `language-*` classes survive now.
  2. `template`, `marquee`, `blink`, `canvas`, `dialog`, `slot` and `noscript` are now forbidden.
  3. Deeply nested blockquotes overflowed the stack and unmounted the dashboard. Rendering now falls back to escaped text.
  4. A deep link to a job at positions 81–100 fell back to job 0 (`App.tsx`: `moreOnServer` / `loadingMore` split).
  5. The legacy `table { min-width }` rule made Markdown tables scroll sideways at 375 px.
  6. "Load more" dropped focus to `<body>` while loading; it now uses `aria-disabled`.
- Design spec: tokens, no inline `style`, and the button and focus rules are all followed. There is no overflow at 375/900/1440 px; the reviewer only viewed the 375 px screenshot.
- Added:
  - `src/dashboard/location.test.ts` (12 tests)
  - `dashboard-sanitizer-challenge.browser.ts` (10 tests)
  - `dashboard-review-challenge.browser.ts` (36 tests, with a mocked 250-job history)
- Follow-ups filed as T10.
- Not tested: live history, browsers other than Chrome, Mermaid types other than flowchart and sequence.

### Final checks (main checkout, after all merges)

- `npm run check`: exit 0
- `npx vitest run --exclude '.claude/**'`: 15 files, 116/116 passed
- `npm run build`: exit 0
- `rm -rf .data/browser-demo && DASHBOARD_CHROMIUM_PATH=<system Chrome> npm run test:browser`: 72/72 passed
- Lint / format: none configured



- Last agent: implement (dispatched worker), P2-01 to P2-06 (Phase 2 automation, one pull request); before that: implement (dispatched worker), P1-01 to P1-04 (stream A, PR #5); implement (dispatched worker), P1-05 to P1-10 (Stream B, PR #6); implement (worker), T11; implement (worker), T10; implement (dispatched worker), T09. Before that: implement (Claude coordinator), T02, T03, T04, T05, T07, T08
- Date: 2026-12-21
- How it ran:
  - P2-01 to P2-06 were implemented by one dispatched worker in the `ogr-p2-automation` worktree, branched from `main` at `6ea03d8`, as one pull request in ticket order: the branch was rebased onto `8e70eef` (PR #9, the diff clip and tree label fix) with no conflicts, and re-verified; one implementation commit for all six tickets (the preflight, policy, timing and check-run changes share the same files, so splitting them per ticket would have been a patch-surgery exercise rather than a reviewable history) and one ledger and spec commit, kept separate so a rebase only has to resolve this file. They are one artefact: the preflight decides filters and drafts, the preflight path and the check run are what "decide and report like an automation" means, and the comment settings and rule severity are the same policy object the rule tester previews. `DiffViewer.tsx` and the diff CSS block were not touched (another worker owns them); `styles.css` gained one new block at the end for the rule tester. `.agentic/state.md` is the expected conflict with any branch that also edits this ledger.
  - P1-05 to P1-10 were implemented by one dispatched worker in the `ogr-p1-output` worktree, branched from `main` at `b1ae60f`, and landed as one pull request rather than six. The diff-view work (P1-01 to P1-04) runs in parallel in `ogr-p1-diff`; this branch keeps its edits to `src/review/index.ts`, `src/worker/main.ts` and `src/dashboard/components/ReviewDetail.tsx` surgical and does not rename their symbols.
  - The branch was rebased onto `a57a396` (PR #7, the dashboard design pass) before merge. The only conflict was `src/dashboard/styles.css`; main's restyle won, and this branch's severity work stayed semantic: the `P0`/`P1`/`P2` labels, the `data-severity`/`data-tone` attributes in `ReviewDetail.tsx`, and one mapping in `src/review/severity.ts`, with no colour or badge markup in the review output.
  - T10 was implemented by a dispatched worker in its own worktree (`ogr-t10-dashboard`), based on `main` after PR #1 merged (`db92026`). Its branch is `saadiqhorton/ogr-t10-dashboard`, PR #3 against `main`.
  - T11 was implemented by a dispatched worker in its own worktree (`ogr-t11-semantic`), branched from `main` after T09 (`b3e4d60`) and T10 (`e38e255`) merged. Its branch is `saadiqhorton/ogr-t11-semantic`.
  - Earlier tickets each had their own sub-agent worktree under `.claude/worktrees/`.
  - T02, T03, T04, T07 and T08 ran in parallel. T05 ran after T04 merged.
  - The coordinator merged each branch into `docs/adopt-agentic-engineering` with `--no-ff`. The only conflict was in README (T02 vs T03), resolved by keeping both texts.
  - A usage-limit stop and a session restart interrupted the agents. They were resumed from their saved worktrees; see T05's status for how it was finished.
  - T09 was implemented in its own worktree (`ogr-t09-index`, branched from the PR #1 branch) and opened as https://github.com/saadiqhorton/open-greptile/pull/2 against `main`, because PR #1 was merged into `main` as `db92026` while T09 was in progress. Its base commit is in `main`, so the PR diff is only T09.
- Verification for P2-01 to P2-06 on this worktree (`saadiqhorton/ogr-p2-automation`), on Node v22.23.5 (Linux; the repo asks for 24 and CI runs 24), with `npm ci` first:
  - `npm run check`: exit 0
  - `npm test`: 30 files, 258/258 passed (28 files, 219/219 before this phase; 39 new)
  - `npm run build`: ok
  - `rm -rf .data/browser-demo && npm run test:browser`: 104/104 passed before the rebase (101 before, 3 new in `dashboard-automation.browser.ts`), and 107/107 after rebasing onto `8e70eef` (PR #9 added three diff-view tests)
  - `GET /api/stats` on the demo: 12 reviews, fetch p50 3.54 s / p95 7.32 s, index 1.22 s / 3.11 s, model 51.9 s / 96.4 s, publish 1.18 s / 2.24 s, total p50 57.8 s / p95 109.1 s. See P2-01 for the real (fake-provider) measurement of the same code path.
- Not verified for this phase:
  - live GitHub: the check-run payloads, the draft→ready promotion, and a draft review published as a comment are all stubbed precisely (`github.test.ts`, `convex/jobs.test.ts`) but never sent to api.github.com, which is still unverified.
  - a real model's `category` and `nitpick` values; the prompt asks for them and the schema requires them, and every test uses a fake provider.
  - the live-mode rule tester (it needs a reviewed repository on the worker); demo mode and `preview.test.ts` cover the logic.
- Verification for P1-01 to P1-04 on this worktree (`saadiqhorton/ogr-p1-diff`), on Node v22.23.5 (Linux; CI runs 24), with `/usr/bin/chromium` in `DASHBOARD_CHROMIUM_PATH`, after the final rebase onto `64ab97a` (Stream B) and the design pass (`a57a396`):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 27 files, 219/219 passed (191 before this stream, 28 new)
  - `npm run build`: ok
  - `rm -rf .data/browser-demo && npm run test:browser`: 97/97 passed (87 before this stream, 10 new in `dashboard-diff.browser.ts`)
  - The new browser tests were also run on their own at 1440 and 375 px before the whole suite.
  - This machine was under heavy load (load average ~45 on 8 cores) for several runs; one run at that load lost the demo web server part-way through and produced connection-refused and 30 s timeouts, and the sanitizer's 20 s `longLine` budget was exceeded once. The same tests passed on a clean run, and the final run above was clean.
  - Mutation checks were not run for this stream (unlike T09-T11); the caps, the secret filter and the deep-link validation each have a unit test and the demo fixtures make the UI path observable. A `/review-code` pass should write the challenge cases.
- Verification for P1-05 to P1-10 on the `ogr-p1-output` worktree, on Node v22.23.5 (Linux; the repo's `engines` asks for 24 and CI runs 24):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 24 files, 191/191 passed (136 before Stream B, 55 new)
  - `npm run build`: ok
  - `npm run test:browser`: 87/87 passed against a fresh demo data dir and a demo worker started on 4318, after the rebase (80 before Stream B, 3 new Stream B tests, 4 visual tests from PR #7). Port 4317 was held by the concurrent diff-view worker's demo, so the suite was run with `DASHBOARD_DEMO_URL=http://127.0.0.1:4318`. One existing sanitizer test hardcoded `127.0.0.1:4317` when collecting third-party requests; it now derives the origin from `page.url()`, which is the only test-only change outside the new files.
  - One full unit run after the rebase failed `deployment.challenge.test.ts` ("supersedes an older head...") under heavy load; the test passed on its own and the full suite passed 191/191 on the next run. That test is unchanged by this branch.
- Codex reviewed PR #6 four times; every finding was fixed on the branch before merge:
  - P1: `verifyResult` trimmed a suggestion's leading whitespace, so a one-click suggestion could lose the indentation that matters in Python and other indentation-sensitive code. `suggestionText` now keeps the replacement's indentation and only drops blank lines at the ends.
  - P2: outside-diff findings lost their explanation because they get no inline comment. The findings section now adds an "Outside the diff" list with body and suggested fix.
  - P2: the badge could select a follow-up comment job, which completes without saving a review. `reviewJobFor` now picks a completed review job (`commentId === undefined`).
  - Second review, P1: a one-line remediation sentence could be applied as source because the schema did not distinguish literal replacement code from prose. The model now sets `suggestionIsReplacement`, the renderer requires it, and a missing or false flag keeps the suggestion as text (old stored reviews included).
  - Second review, P2: a clean automatic review never refreshed a description summary. `jobs.ts` now calls `syncSummaryDescription` for a clean automatic review when the target includes the description.
  - Third review, P2s: the summary config is applied from the root even when a revision has no reviewable patches; badge facts are stored per PR in the worker database instead of relying on the 100-job history window; and a replacement over the 1,000-character storage cap is no longer marked as one-click applicable.
  - Fourth review, P2s: the description is synced before `beginPublication`, so a transient GET/PATCH failure cannot strand the reservation and block every retry for that head; and `syncDescription` receives the `beforePost` generation guard, so the early-return (already published) paths cannot overwrite the description from a stale request.- Verification for T11 on this worktree, on Node v22.23.5 (Linux; the repo's `engines` asks for 24 and CI runs 24):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 17 files, 136/136 passed (130 before this ticket, 6 new)
  - `npm run build`: ok
  - `rm -rf .data/browser-demo && npm run test:browser`: 80/80 passed. No dashboard source changed, but `main.ts` (which `demo:free` starts) now reads the embedding settings at startup, so the demo path is covered too.
  - The pre-change baseline on the same machine was 17 files, 130/130.
- Verification for T10 on this worktree, on Node v26.7.0 (Linux, Playwright's bundled Chromium):
  - `npm ci`, then `npm run check`: exit 0
  - `npm test`: 15 files, 116/116 passed
  - `npm run build`: ok, 388 kB main bundle
  - `rm -rf .data/browser-demo && npm run test:browser`: 80/80 passed (72 existing, 8 new in `dashboard-output-limits.browser.ts`)
  - The pre-change baseline on the same machine was 71/72: `dashboard-sanitizer-challenge.browser.ts` "very large and deeply nested input" failed with `manyTags: 34800 ms` against its 20 s budget, which is the bug this ticket fixes.
- Verification history on `docs/adopt-agentic-engineering` (2026-12-07, `npm run check`, `npx vitest run --exclude '.claude/**'`, `npm run build`, `test:browser`): check exit 0, 10 files 49/49 unit tests, build ok, 26/26 browser tests.
- Verification after T09 (same commands, Node 22.23.5 on Linux; the branch also ran green in CI on PR #2, `verify` and `docker-smoke`):
  - `npm run check`: exit 0
  - `npm test`: 17 files, 130/130
  - `npm run build`: ok
  - `npm run test:browser`: 71/72 on this machine, and 71/72 on a pristine `origin/main` worktree (see below). CI's `verify` job, which runs the same suite, passed, so the suite is 72/72 on a quiet machine.
  - The one failure is `dashboard-sanitizer-challenge.browser.ts:216` ("very large and deeply nested input"): its 20 s per-payload budget is exceeded by `manyTags` (50k `<b>` tags) at 20–36 s. It failed identically on a pristine `origin/main` worktree, and this machine was carrying four other agents' suites at load average ~30. The test is T10's subject and predates T09; the dashboard sources are untouched by T09 (`git diff 4bdb3a3 -- src/dashboard` is empty), and the demo tour endpoint that the test drives is generated synchronously without the index.
- Not verified:
  - the Docker smoke test locally (no Docker). CI's `docker-smoke` job passed on PR #2 and PR #3.
  - real embedding providers
  - live (non-demo) GitHub mode
  - browsers other than Chromium, and the capped views outside the demo fixtures
- GitHub:
  - `origin` is `https://github.com/saadiqhorton/open-greptile.git`.
  - Before adding it, both branches and their history were scanned for secrets. The scan was clean: only `.env.example` placeholders and the smoke script's runtime dummy key.
  - Pushed 2026-12-07 with `gh` (signed in as the repo owner) as a one-off credential helper. The repo is public. PR #1 (`docs/adopt-agentic-engineering` → `main`) merged 2026-12-10 as `db92026`. New ticket branches should be cut from `main`.
  - T09 is PR https://github.com/saadiqhorton/open-greptile/pull/2 (`saadiqhorton/ogr-t09-index` → `main`): implementation and tests, ledger records, and the Codex review fixes. The branch was rebased onto `main` after T10 merged (`e38e255`), so the PR merges cleanly; `verify` and `docker-smoke` passed before the rebase and are rerun on the rebased head. Individual commit hashes are in the pull request rather than here, because a rebase rewrites them.
  - T10 is PR https://github.com/saadiqhorton/open-greptile/pull/3 (`saadiqhorton/ogr-t10-dashboard` → `main`), merged 2026-12-10 as `e38e255`.
  - T11 is PR https://github.com/saadiqhorton/open-greptile/pull/4 (`saadiqhorton/ogr-t11-semantic` → `main`), based on `main` at `b3e4d60` (T09 merged).
  - P1-01 to P1-04 are one pull request, https://github.com/saadiqhorton/open-greptile/pull/5 (`saadiqhorton/ogr-p1-diff` → `main`), cut from `main` at `b1ae60f` (T11 merged). The four tickets are deliberately one PR because they are one artefact: the diff, its viewer, the anchored findings and the links into it. The branch also rebases over the concurrent GitHub-output-parity work if `main` moves; `.agentic/state.md` is the only expected conflict.
- What remains:
  - P2-01 to P2-06 are implemented and waiting for review (`/review-code`). They are the Phase 2 automation pull request against `main`; the ledger is the only expected conflict with a concurrent branch. Review tiers, the policy editor and auto-approve are deliberately not started: auto-approve in particular needs its own test matrix.
  - P1-01 to P1-04 (PR #5) are implemented and waiting for review (`/review-code`). The other stream of the Phase 1 successor plan (GitHub output parity, then P1-11 legibility and P1-12 screenshot baselines) owns its own tickets and PR; this branch deliberately touches `src/review/index.ts`, `src/review/types.ts`, `src/worker/github.ts` and `src/worker/main.ts` only additively.
  - T09, T10 and T11 are implemented and waiting for review (`/review-code`). T11 is the last ticket in that list.
  - P1-05 to P1-10 are implemented and waiting for review (`/review-code`). The Stream B pull request is https://github.com/saadiqhorton/open-greptile/pull/6 against `main`; watch its checks and reviews, then merge after the diff-view pull request if `state.md` conflicts.
  - T09, T10 and T11 are implemented and waiting for review (`/review-code`).  - Remove finished worktrees: `git worktree remove` for each one under `.claude/worktrees/` and `ogr-t10-dashboard` / `ogr-t09-index` once merged.
- Review status: Phase 2 (P2-01 to P2-06) is not yet reviewed. PR #12's six findings were fixed after Astra 6.3's 2026-12-18 review; see **Review 2026-12-18, fixes** above. T01 and T06 reviewed 2026-11-29. T02–T05, T07 and T08 reviewed 2026-12-07 (see **Review 2026-12-07**). T09–T11 were filed by that review; T09, T10 and T11 were implemented 2026-12-07, 2026-12-10 and 2026-12-10 and are not yet reviewed.

### Dashboard design pass (2026-12-10)

- Board bounded to the viewport (inbox list and review pane scroll, not the page); stacked and bounded at ≤900 px. Selecting a row resets the pane and, when stacked, scrolls it into view.
- Inter Variable self-hosted via `@fontsource-variable/inter`; type steps 11/12/13/14/16/20, secondary text ≥4.5:1, `.text-action` and chips ≥28 px.
- Inbox row rebuilt to three lines (~72 px); GitHub link appears on hover, focus and selection. First-run state offers "Connect a repository"; empty filters offer "Clear search and filters"; skeletons reserve the board geometry.
- Screenshot baselines (`src/dashboard/dashboard-visual.browser.ts`, PNGs in `src/dashboard/__screenshots__/`) at 375, 900 and 1440 px: closes P1-12. Update with `--update-snapshots` when a visual change is intended.
- Not done: `ReviewDetail.tsx` internals (clean-review copy repeats, the diff viewer surface) wait for stream A to land.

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

## Review 2026-12-07

- Reviewers: five fresh Sonnet sub-agents with no implementation context, one per ticket (T07 and T08 shared one because the browser suite uses a fixed port). Each worked in its own worktree reset to `ec7bed3` and was told not to trust commit messages or this ledger. Their branches were merged into `docs/adopt-agentic-engineering` with no conflicts.
- Note: the reviewers' worktrees were created from `main` (`b35b2ff`), not from the working branch. Each noticed and ran `git reset --hard ec7bed3` before reviewing.

### T02 (commit `1a70939`)

- All 5 criteria pass. No bugs found, and no production code changed.
- Mutation checks: each mutation below made its test fail.
  - turning off keyword retrieval
  - the `enqueue` duplicate guard
  - the lease expiry check, and separately the lease-identity check
  - `invalidateOlderRevision`
  - `maxAttempts`
  - the policy filter
- Added `src/worker/deployment.challenge.test.ts` (13 tests):
  - a newer push superseding a running job, and older heads dropped
  - redeliveries with a different action
  - rejected deliveries: bad or empty signature, foreign installation, draft
  - lease renew and expiry races
  - backoff of 5/10/20/40 s, then failure on attempt 5; repeated dying workers fail with `lease_expired`
  - a provider 503 requeues the job
  - an ignored-path caller is excluded, with a control case
- Not covered: the 25 s heartbeat timer, and repeated provider failure through `processJob`.

### T03 (commit `741ab09`)

- All 3 criteria pass on reading the script and config. Docker isn't available locally, but the CI `docker-smoke` job passed on GitHub run 47979178143. The reviewer did not confirm that run's commit.
- Fixed: the signal trap could exit 0 after Ctrl-C. EXIT now cleans up; INT exits 130 and TERM exits 143.
- Added `src/worker/docker-config.test.ts` (3 tests). They keep these aligned across the Dockerfile, compose files, script and `config.ts`:
  - the secret path and env var name
  - `--demo`
  - port 4311
  - `USER node`
- Minor, not filed: a crashed container takes the full 60 s to fail; the Compose ≥ 2.24 requirement is only a comment.

### T04 (commit `0df01cc`)

- All 4 criteria pass. The privacy test is structural: it covers the only Convex path, `renew`/`finish`.
- Mutation checks: `redirect: follow` with an always-sent auth header, and removing the hash skip. Both made tests fail.
- Added `src/review/semantic.challenge.test.ts` (16 tests):
  - renames, duplicate content, binary, empty, oversized, CRLF and unicode files
  - abort mid-batch, and concurrent updates
  - bad vectors: wrong count, NaN, infinity, zero, mixed dimensions
  - secrets never embedded
  - the key never logged
  - bearer header only sent when a key is set
- Fixed in `src/review/semantic.ts`:
  1. Infinite-norm vectors were stored as NaN or zero; they now throw `provider_response`.
  2. A dimension change with the same model name failed forever; the index now rebuilds.
  3. The 3000-character chunk cap could split a surrogate pair.
- Follow-ups filed as T11.

### T05 (commit `239c4b8`)

- All 3 criteria pass. No code bugs found.
- Mutation testing: 10 mutations of `retrieveContext`. The existing tests killed 8. Removing the fusion sort and removing the overlap boost survived until the reviewer added fusion-order tests.
- Added `src/review/retrieval.challenge.test.ts` (23 tests):
  - budget boundaries, and `maxSnippets` of 0
  - fusion order
  - query caps, stopword-only questions, empty or huge diffs
  - abort and failure fallback
  - secret and ignored paths, renames and deletes
  - prompt injection in a retrieved file staying as data
- Not tested: the non-demo `/chat` and `/tour` HTTP handlers. `main.ts` starts its server at import, so there is no handler to call in a test; `answerForReview` is covered instead.
- Filed T09 for shared per-repository index contention.
- Not filed (pre-existing): when git reports a rename as delete plus add, the added file can come back as context.

### T07 and T08 (commit `564031c`)

- All criteria for both tickets pass, after the fixes below.
- Sanitizer and Mermaid: about 45 hostile payloads were neutralized, and Mermaid `click` and `%%{init}%%` overrides never executed.
- Fixed:
  1. Model HTML could keep dashboard class names and restyle or imitate the UI. Only `code-block`, `hljs*` and `language-*` classes survive now.
  2. `template`, `marquee`, `blink`, `canvas`, `dialog`, `slot` and `noscript` are now forbidden.
  3. Deeply nested blockquotes overflowed the stack and unmounted the dashboard. Rendering now falls back to escaped text.
  4. A deep link to a job at positions 81–100 fell back to job 0 (`App.tsx`: `moreOnServer` / `loadingMore` split).
  5. The legacy `table { min-width }` rule made Markdown tables scroll sideways at 375 px.
  6. "Load more" dropped focus to `<body>` while loading; it now uses `aria-disabled`.
- Design spec: tokens, no inline `style`, and the button and focus rules are all followed. There is no overflow at 375/900/1440 px; the reviewer only viewed the 375 px screenshot.
- Added:
  - `src/dashboard/location.test.ts` (12 tests)
  - `dashboard-sanitizer-challenge.browser.ts` (10 tests)
  - `dashboard-review-challenge.browser.ts` (36 tests, with a mocked 250-job history)
- Follow-ups filed as T10.
- Not tested: live history, browsers other than Chrome, Mermaid types other than flowchart and sequence.

### Final checks (main checkout, after all merges)

- `npm run check`: exit 0
- `npx vitest run --exclude '.claude/**'`: 15 files, 116/116 passed
- `npm run build`: exit 0
- `rm -rf .data/browser-demo && DASHBOARD_CHROMIUM_PATH=<system Chrome> npm run test:browser`: 72/72 passed
- Lint / format: none configured

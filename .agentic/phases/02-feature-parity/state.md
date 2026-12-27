# state.md — Phase 02: feature parity

Ledger for this phase only. Read `.agentic/state.md` first; this phase is **Active** there. Work one unblocked ticket per fresh session, then run `review-code` in a new session.

## Phase

- Name: feature parity with Greptile (excluding other Git hosts)
- Folder: `.agentic/phases/02-feature-parity/`
- Parent: `.agentic/` (initial adoption)
- Brief: vertical-slice feature tickets. See `spec/00-overview.md` for scope, constraints, and decisions.

## How to use this ledger

1. Read `spec/00-overview.md` once.
2. Pick the first ticket with status `todo` whose blockers are `done`. Skip any ticket marked `blocked` by an open decision.
3. Read the spec files listed on the ticket, then implement it.
4. Set the status to `implemented, awaiting review`, update the handoff, and stop.
5. Run `review-code` in a fresh session.

## Ticket backend

`local` (see `.agentic/config.md`).

## Tickets

Each ticket is one vertical slice. Backend and frontend are separate tickets.

| ID | Title | Status | Blockers | Specs to read | Layer |
| --- | --- | --- | --- | --- | --- |
| T01 | Track addressed state for past findings (worker) | implemented 2026-12-25, awaiting review | — | spec/00-overview.md | backend |
| T02 | Show addressed state on findings and inbox (dashboard) | implemented 2026-12-25 (finding cards); inbox count still deferred | T01 | spec/00-overview.md | frontend |
| T03 | Learn per-repo preferences from feedback and addressed history (worker) | implemented 2026-12-25, awaiting review | T01 | spec/00-overview.md | backend |
| T04 | Learned memory view, edit, and delete (dashboard) | implemented 2026-12-25, awaiting review | T03 | spec/00-overview.md | frontend |
| T05 | Suggest rules from recurring human PR comments (worker) | todo | T03 | spec/00-overview.md | backend |
| T06 | Analytics aggregation API (worker) | todo | T01 | spec/00-overview.md | backend |
| T07 | Analytics dashboard view (dashboard) | todo | T06 | spec/00-overview.md | frontend |
| T08 | Comment triggers: a comment that mentions the configured bot (for example `@<bot>` `review`) starts a review (worker) | todo | — | spec/00-overview.md | backend |
| T09 | Auto-approve, off by default (worker) | blocked | T01, decision: auto-approve | spec/00-overview.md | backend |
| T10 | Fix All prompt API and CLI fix loop (worker) | todo | — | spec/00-overview.md | backend |
| T11 | Fix All button in the review summary (dashboard) | todo | T10 | spec/00-overview.md | frontend |
| T12 | MCP tools beyond the current two (worker) | todo | T01, T06 | spec/00-overview.md | backend |
| T13 | Claude Code and Codex plugin packaging | todo | T12 | spec/00-overview.md | packaging |
| T14 | Read-only Linear and Jira ticket context (worker) | blocked | decision: ticket credentials | spec/00-overview.md | backend |
| T15 | Notification sending: outbound webhook and Slack (worker) | blocked | decision: notification events | spec/00-overview.md | backend |
| T16 | Notification settings (dashboard) | todo | T15 | spec/00-overview.md | frontend |
| T17 | Repository-wide chat over the indexed repo (worker) | todo | — | spec/00-overview.md | backend |
| T18 | Repository-wide chat view (dashboard) | todo | T17 | spec/00-overview.md | frontend |
| T19 | Security review mode: dependency and pattern checks (worker) | todo | — | spec/00-overview.md | backend |
| T20 | Security findings in the dashboard (dashboard) | todo | T19 | spec/00-overview.md | frontend |
| T21 | Flow tests in an isolated sandbox (worker) | in progress: gate 120 files / 1,801 tests and UI 160/160 passed; cleanup races, production report sections, saved live progress and two actual historical recordings verified; wave 15 covers remaining editor/viewer/environment journeys; CLI, permissions and other matrix gaps remain | — | spec/00-overview.md; ../../spec/09-flowcheck.md | backend |
| T22 | Multi-line inline suggestions (worker) | todo | — | spec/00-overview.md | backend |
| T23 | Accounts with admin, member, and viewer roles (worker) | blocked | decision: roles | spec/00-overview.md | backend |
| T24 | User management and roles (dashboard) | todo | T23 | spec/00-overview.md | frontend |
| T25 | Data deletion and retention controls (worker) | implemented 2026-12-25, awaiting review | — | spec/00-overview.md | backend |

### T01 — Track addressed state for past findings (worker)

- Status: implemented 2026-12-25, awaiting review
- Blockers: none
- Specs to read: spec/00-overview.md; `src/worker/github.ts` (`previousDiscussion`); `src/worker/jobs.ts` (unresolved-thread reconciliation)
- Layer: backend
- Scope: for each finding the bot posted, record one of `open`, `addressed`, `dismissed`, `outdated`. A thread that is resolved, or whose flagged line changed in a later commit, becomes `addressed` or `outdated`. Store the state in worker SQLite and expose it through the existing review API.
- Acceptance criteria:
  - [x] Unit test: a resolved thread becomes `addressed`.
  - [x] Unit test: a thread whose anchored line changed becomes `outdated`, not `open`.
  - [x] Unresolved-thread list no longer includes `outdated` threads.
  - [x] Full unit suite passes with `npx vitest run --exclude '.claude/**'`.

### T02 — Show addressed state on findings and inbox (dashboard)

- Status: implemented 2026-12-25 for finding cards; the inbox count is still deferred
- Blockers: T01
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend. Use `.agentic/spec/06-ui-design.md` and the existing finding card styles.
- Acceptance criteria:
  - [x] Finding cards show open, addressed, dismissed, or outdated.
  - [x] Browser test covers each state. `dashboard-memory.browser.ts` renders all four chips and asserts the label and `data-state` of each; the case fails when the chip is removed.

### T03 — Learn per-repo preferences from feedback and addressed history (worker)

- Status: implemented 2026-12-25, awaiting review
- Blockers: T01
- Specs to read: spec/00-overview.md; `src/worker/store.ts` (`reviewFeedback`); `src/review/policy.ts`
- Layer: backend
- Scope: from reactions, replies, and addressed or dismissed history, derive preference statements per repo. Store each with its evidence count. Pass the top statements to the model with a fixed cap. Never store diffs or source.
- Acceptance criteria:
  - [x] Unit test: repeated dismissals of one comment type lower that type's priority in the prompt.
  - [x] Unit test: the prompt never exceeds the preference cap.

### T04 — Learned memory view, edit, and delete (dashboard)

- Status: implemented 2026-12-25, awaiting review
- Blockers: T03
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [x] The repo settings page lists learned preferences with evidence counts.
  - [x] A maintainer can edit or delete one, and the change takes effect on the next review.

### T05 — Suggest rules from recurring human PR comments (worker)

- Status: todo
- Blockers: T03
- Specs to read: spec/00-overview.md; `src/worker/github.ts` (`fetchRepository`)
- Layer: backend
- Scope: collect human review comments on merged PRs, group recurring patterns, and store them as candidate rules. Candidates are never applied without a maintainer accepting them.
- Acceptance criteria:
  - [ ] Unit test: a pattern repeated across three PRs becomes a candidate.
  - [ ] Unit test: a candidate is not used until accepted.

### T06 — Analytics aggregation API (worker)

- Status: todo
- Blockers: T01
- Specs to read: spec/00-overview.md; `src/worker/timings.ts`; `src/worker/main.ts` (`/api/stats`)
- Layer: backend
- Scope: per repo and per time window, return reviews per PR, findings by severity, addressed rate, and time to merge. Extend `/api/stats`.
- Acceptance criteria:
  - [ ] Unit test for each metric on a fixture set.
  - [ ] The API returns no diff or source text.

### T07 — Analytics dashboard view (dashboard)

- Status: todo
- Blockers: T06
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] A dashboard page shows the T06 metrics with a time-window selector.
  - [ ] Browser test covers the empty state and one populated state.

### T08 — Comment triggers: a comment that mentions the configured bot starts a review (worker)

- Status: todo. The Flowcheck half landed: `comment-command.ts` parses `<mention> flowcheck` against `GITHUB_BOT_LOGIN`, and `webhook.ts` starts one idempotent Flowcheck run. The `review` keyword parses but no review job is queued yet.
- Blockers: none
- Specs to read: spec/00-overview.md; `src/worker/webhook.ts`; `src/worker/github.ts` (`answerThread`)
- Layer: backend
- Scope: a comment that mentions the bot and says "review" queues a full review of that PR head. Only OWNER, MEMBER, and COLLABORATOR can trigger it. A draft PR is reviewed only when the comment asks for it.
- Acceptance criteria:
  - [ ] Unit test: a trusted user's comment queues a review.
  - [ ] Unit test: an outside user's comment is ignored.
  - [ ] Unit test: a draft is reviewed only when the comment asks.

### T09 — Auto-approve, off by default (worker)

- Status: blocked (decision: auto-approve)
- Blockers: T01, decision: auto-approve (see spec/00-overview.md)
- Specs to read: spec/00-overview.md; `src/worker/github.ts` (`upsertReviewCheck`)
- Layer: backend
- Acceptance criteria:
  - [ ] Off unless enabled per repo.
  - [ ] Never approves a change that touches auth, secrets, or CI configuration.
  - [ ] Unit test for each guard.

### T10 — Fix All prompt API and CLI fix loop (worker)

- Status: todo
- Blockers: none
- Specs to read: spec/00-overview.md; `src/dashboard/components/ReviewDetail.tsx` (`copyFixPrompt`)
- Layer: backend
- Scope: an endpoint that builds one prompt for all open findings on a review. A CLI command repeats review and fix until the score is 5 with no open findings, with a maximum of 5 iterations.
- Acceptance criteria:
  - [ ] Unit test: the prompt lists every open finding with its path and line.
  - [ ] Unit test: the loop stops at 5 iterations.

### T11 — Fix All button in the review summary (dashboard)

- Status: todo
- Blockers: T10
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] Button copies the T10 prompt.
  - [ ] Browser test covers the copy.

### T12 — MCP tools beyond the current two (worker)

- Status: todo
- Blockers: T01, T06
- Specs to read: spec/00-overview.md; `src/worker/mcp.ts`; `convex/mcp.ts`
- Layer: backend
- Scope: read-only tools for findings with addressed state, analytics, repo rules, and knowledge-base search. No write tools in this ticket.
- Acceptance criteria:
  - [ ] Each new tool has a unit test.
  - [ ] No tool returns diff or source text.

### T13 — Claude Code and Codex plugin packaging

- Status: todo
- Blockers: T12
- Specs to read: spec/00-overview.md
- Layer: packaging (no app logic)
- Acceptance criteria:
  - [ ] A plugin manifest bundles the MCP server and the review skill for both agents.

### T14 — Read-only Linear and Jira ticket context (worker)

- Status: blocked (decision: ticket credentials)
- Blockers: decision: ticket credentials (see spec/00-overview.md)
- Specs to read: spec/00-overview.md; `src/review/context.ts`
- Layer: backend
- Acceptance criteria:
  - [ ] Read-only: no write calls to Linear or Jira.
  - [ ] Linked ticket text is treated as untrusted input in the prompt.

### T15 — Notification sending: outbound webhook and Slack (worker)

- Status: blocked (decision: notification events)
- Blockers: decision: notification events (see spec/00-overview.md)
- Specs to read: spec/00-overview.md; `src/worker/jobs.ts`
- Layer: backend
- Acceptance criteria:
  - [ ] Payloads contain metadata only, no diff, source, or finding text.
  - [ ] Unit test for the Slack and generic payloads.

### T16 — Notification settings (dashboard)

- Status: todo
- Blockers: T15
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] A settings form lists events and destination, with a test-send button.

### T17 — Repository-wide chat over the indexed repo (worker)

- Status: todo
- Blockers: none
- Specs to read: spec/00-overview.md; `src/worker/chat.ts`; `src/review/context.ts`
- Layer: backend
- Scope: answer questions about the repo at a given head using the existing retriever, with no PR diff.
- Acceptance criteria:
  - [ ] Unit test: an answer cites retrieved paths.
  - [ ] Secret paths are never retrieved.

### T18 — Repository-wide chat view (dashboard)

- Status: todo
- Blockers: T17
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] Repo chat is reachable from the repo settings page.
  - [ ] Browser test covers one question and answer.

### T19 — Security review mode: dependency and pattern checks (worker)

- Status: todo
- Blockers: none
- Specs to read: spec/00-overview.md; `src/review/providers.ts`
- Layer: backend
- Scope: an opt-in security pass that runs dependency audit on changed manifests, checks a fixed list of risky patterns, and asks the model a security-only question. Findings are marked `security`.
- Acceptance criteria:
  - [ ] Unit test: a changed lockfile with a known-vulnerable package is flagged.
  - [ ] Unit test: the security pass is skipped unless enabled.

### T20 — Security findings in the dashboard (dashboard)

- Status: todo
- Blockers: T19
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] Security findings have a distinct badge and filter.
  - [ ] Browser test covers the filter.

### T21 — Flow tests in an isolated sandbox (worker)

- Status: in progress. Scripted flows use `.opengreptile/flows/`; saved and proposed journeys use built environment snapshots. Trusted base and diff base remain separate, the aggregate service owns the terminal row, and publication is serialized with per-run ownership and stable finding identity. Simulations never publish or change shared blocker health. The allowlist is enforced by an internal Docker network and dual-homed proxy, with actual allowed/blocked HTTP, CONNECT, Chromium and cleanup proof. The driver-v2 image and actual environment snapshot were built; old driver-v1 snapshots are rejected. The configured OpenCode / DeepSeek V4.1 Flash model passed a real recorded journey against the behavioral HEAD change; the separate scripted entrypoint also passed with its managed browser proxy. Retained viewer/gallery artifacts work on desktop and phone, including native byte-range seeking. CLI, live-progress, report sections, history and permission gaps remain; this is not full T21 or parity completion.
- Blockers: none
- Specs to read: spec/00-overview.md; ../../spec/09-flowcheck.md
- Layer: backend
- Acceptance criteria:
  - [x] On by default with no worker switch; each repository is set up and can be turned off in Settings, and nothing is set in `.env` (owner decision 2026-12-25, replacing "Off by default"). Evidence: `runner.test.ts` (no_config, dashboard-only setup, dashboard turns a repository off), `dashboard.browser.ts` ("Flowcheck is configured per repository and its sandbox is visible in environments").
  - [x] Runs only inside the sandbox, with no access to the worker's secrets or data directory (PR #26: `docker-args.test.ts`, `runner.test.ts` env-file and tailnet cases).
  - [x] Flows are generated from the pull request's changes and wait for approval before they run. Evidence: `plan.test.ts` (proposals from the diff and blast radius, invalid drafts dropped, slots capped), `orchestrate.test.ts` ("keeps proposed journeys behind the approval gate": the pass skips with `awaiting_approval` and stores one pending proposal), `store.test.ts` and `flowcheck-journey-routes.test.ts` (approve turns a proposal into a generated journey authored by the approver; dismiss is scoped to its repository).

### T22 — Multi-line inline suggestions (worker)

- Status: todo
- Blockers: none
- Specs to read: spec/00-overview.md; `src/review/summary.ts` (`suggestionMarkdown`); `src/worker/github.ts` (`admitsAnchor`)
- Layer: backend
- Acceptance criteria:
  - [ ] Unit test: a multi-line replacement on added lines is posted as a suggestion block.
  - [ ] A replacement that spans removed lines is not posted as a suggestion.

### T23 — Accounts with admin, member, and viewer roles (worker)

- Status: blocked (decision: roles)
- Blockers: decision: roles (see spec/00-overview.md)
- Specs to read: spec/00-overview.md; `src/worker/auth.ts`; `src/worker/account-store.ts`
- Layer: backend
- Acceptance criteria:
  - [ ] A viewer cannot change settings or trigger reviews.
  - [ ] Unit test per role.

### T24 — User management and roles (dashboard)

- Status: todo
- Blockers: T23
- Specs to read: spec/00-overview.md; `.agentic/spec/06-ui-design.md`
- Layer: frontend
- Acceptance criteria:
  - [ ] Admins can invite, change roles, and remove users.
  - [ ] Browser test covers role-limited views.

### T25 — Data deletion and retention controls (worker)

- Status: implemented 2026-12-25, awaiting review
- Blockers: none
- Specs to read: spec/00-overview.md; `src/worker/store.ts`; `src/worker/settings-store.ts`
- Layer: backend
- Scope: delete all data for one repo on request, and purge reviews older than a configured retention period. Also purge the Convex job metadata for that repo.
- Acceptance criteria:
  - [x] Unit test: deleting a repo removes its SQLite rows and its semantic index.
  - [x] Unit test: reviews older than the retention period are purged.

## Handoff

Wave 14 verified; wave 15 started (2026-12-26). Required gate: typecheck, lint, 120 files / 1,801 tests and build passed; the UI suite passed 160/160. Cleanup review findings failed before and passed after 64 runner/network tests and actual Docker cancellation/active-endpoint recovery proof. Production result sections and persisted live-progress behavior passed publication tests and actual Octokit HTTP composition against an owned loopback fixture, including no-report untested outcomes; no live GitHub writes. The same configured OpenCode / DeepSeek model ran the saved custom flow twice on the actual v2 snapshot, with 103.8-second and 6.84-second videos; the intermediate awaiting-approval skip is preserved. Both historical recordings played/sought at 1440/375, and Live progress Off saved/reloaded before exact settings restoration. Case-equivalent run/editor links failed before and passed after. A gate auth-test port collision was fixed with actual worker OS-assigned ports rather than retries, preserving the Origin boundary. Matrix: 917 rows, 827 todo / 46 pass / 44 excluded; Flowcheck 34 pass / 37 todo / 1 excluded. Wave 15 has three tests-first workers for editor CRUD, viewer interactions and environment setup. Parent owns all execution. GPT fallback remains session-only; product model unchanged. Protected approval/commit remain blocked; the goal is incomplete.

Last agent: memory pass (2026-12-25). Implemented T01, T03, T04 and T25 end to end, and the finding-state part of T02.

Date: 2026-12-25

What landed:
- `src/worker/github.ts` returns one `PriorFinding` per bot review thread: `resolved` from the thread, `lineChanged` from GitHub's own `line`/`originalLine` anchor, plus `severity` and `category` parsed by the one existing header parser.
- `src/worker/store.ts` gained `finding_states`, `preferences`, `review_times` and `worker_settings`, all additive. `saveReview` records a timestamp so retention can reach every stored review.
- `src/review/preferences.ts` derives per-repo statements from dismissed, addressed and downvoted findings, with evidence counts, a cap of 8 and key merging.
- `src/worker/jobs.ts` persists states before and after each review, injects one `Learnings from past reviews` entry into the prompt when statements exist, and purges reviews past the configured window without ever failing the job.
- `src/review/durable-retention.ts` takes the window as a parameter; `retentionDays('0')` means keep forever.
- The dashboard gained a `Review memory` panel (list, edit, delete, retention input, delete-repository-data with counts) and a finding-state chip on each finding card.
- New API: `GET/PATCH/DELETE /api/memory`, `DELETE /api/repo-data`, `GET/PATCH /api/retention`.

What remains:
- T02 is done for finding cards. Its one outstanding item is the inbox-level "N addressed" indicator, deferred because the inbox has no `/api/memory` fetch and adding one would cost a request on every inbox load.

Implementation checks after the review fixes: `npm run check`, `npm run lint` and `npm run build` pass; 1068 vitest tests pass; the memory browser suite passes 11/11. The three screenshot baselines (inbox 375, findings 1440, code 1440) fail with and without this change, so they are not caused by it.

Review status: reviewed by Greptile across three passes on PR #27 (0/5 → 5/5) and one on PR #29 (5/5). Nine code findings were fixed: sticky manual preferences with deletion tombstones, `pending:` rows replaced by their real discussion URL, the memory fetch gated on findings rather than unresolved threads, the keyword index and its WAL sidecars removed with repository data, the retention read honouring `REVIEW_RETENTION_DAYS`, non-ASCII preference keys editable, memory kept when the GitHub thread read fails, and a finding's state read from its own pull request's newest row. One claim was rejected with evidence: `npm run lint` exists on both sides of the merge.

### Earlier handoff

Last agent: planning session (2026-12-21). Wrote the spec, this ledger, and set Active phase to this folder. No ticket implemented yet.

Date: 2026-12-21

What landed: spec/00-overview.md, state.md for this phase.

What remains: all tickets. Start with the first `todo` ticket with no blockers (T08, T10, T17, T19, T22 are unblocked; T01, T03, T04 and T25 closed in the memory pass above). Confirm the five open decisions before starting any blocked ticket.

Implementation checks: none run.

Review status: none.

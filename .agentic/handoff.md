# Handoff: Greptile parity and Flowcheck (updated 2026-12-31)

Read this first, then `.agentic/spec/parity-matrix.md`. No agents or watchers are running.

## The three things the owner cares about, and where they stand

| Ask | State |
| --- | --- |
| Agents drive through **every screen of the owner's signed-in Greptile** in the Orca browser | **Done, read-only.** Captures are in `.data/greptile-screens/` (git-ignored) with comparisons in `analysis/`. The runtime-testing screens are plan-gated for the owner, so those come from public-docs research in `.data/flowcheck-research/`. |
| Flowcheck must look and work like Greptile's runtime testing | **Built** as the owner's pick, Option 2 "Mirror plus evidence". On-demand runs work in demo mode (simulated). **The real path has never run against real Docker, GitHub and the model** (see "Not proven"). |
| Continue the rest of parity | **Ongoing.** 433 of 818 in-scope rows pass, 385 are todo, 99 excluded (917 rows). |

## What is merged

- PR [#32](https://github.com/saadiqhorton/open-greptile/pull/32) merged as `c4a2f44` (tiers, Flowcheck pages and on-demand runs, 407 rows). CI needed the label `agent-approved-test-changes`, a fresh push after the label (the guard reads labels from the original `pull_request` event), and fixes for three CI-only differences: the driver test's recording probe, stale screenshot baselines, and a title on a wrap threshold.
- PR [#34](https://github.com/saadiqhorton/open-greptile/pull/34) merged as `b14d736` (26 more rows, 433 pass): API rate-limit headers, MCP analytics and report tools and client docs, CLI enum and width handling, Security Overview page and `GET /api/security`, time-zone analytics, trigger and chat-permission settings, rule evidence, learning tracking, file map and glossary. Greptile rated the final head 5/5 with every thread resolved.
- `main` is the integration branch. Nothing is deployed to the live instance from it (port 4311 was never touched).

## Decisions and behaviours to know

- **Security Overview** finds security findings by category OR by title wording (`isSecurityFinding` in `src/worker/analytics.ts`). Reviews only emit `logic`, `syntax` or `style`, so the category alone is never `security`. It is a heuristic and will miss and over-match some titles. The analytics `security` filter stays category-only because `analytics-rows.test.ts` (STAT-15) pins that. A model-side security tag would be the clean fix.
- **Chat permission** (`chatPermission`, UI-7): webhook intake now passes every association a repository can allow; the repository policy decides in `answerThread` before any model call or post. Default roles are unchanged (OWNER, MEMBER, COLLABORATOR). If the policy cannot be read, the default roles apply. The owner may want intake kept narrow.
- **Analytics time zones**: jobs, reviews, findings, merges and default ranges use the requested `timeZone`'s calendar day.
- **Backed out on purpose**: UI-27 (Space selects a row) broke "Load more works from the keyboard"; MCP-51 (full status filter) conflicts with a test that pins `PENDING` as rejected. Both stay todo.
- Label `agent-approved-test-changes`: the owner's "do it" applied it to #32, and later to #34. Ask before applying it to any new PR.

## Matrix

- **433 pass, 385 todo, 99 excluded.** Check: `node scripts/check-parity-matrix.mjs` (exits non-zero while rows are todo).
- Todo by group: DEPL 60, CLI 58, API 31, MCP 27, GIT 24, FLOW 19, PLUG 17, TICK 16, UI 14, CTX 13, CFG 11, OUT 10, LEARN 10, SEC 10, FIX 10, TRIG 8, RULE 8, APPR 8, ACC 8, KB 6, TIER 5, REPO 5, STAT 4, SET 3.
- Most need a hosted service (sign-in wizard, Jira/Linear, plugins, Kubernetes, cloud runs), a new product model, or an owner decision. Small gaps that look tractable: API-20/21/28/31/66/68/69/71/72 (each row's Observed text has the reason), CLI batch evaluation (CLI-6/7), TIER-11/12/16 CLI keys, UI-7 and RULE-18/22 dashboard controls, TRIG-25/31, CFG-8/10/11.

## Owner decisions still open

- Strictness 3: P0 only (CFG-4) or "no P2" (SET-1).
- Strictest folder config applies to the whole PR (CFG-5) versus per-directory precedence (CFG-28).
- `--base` default: CLI-51 (default branch) versus CLI-88 (exit 2).
- Dashboard approve, merge and update branch (UI-11, UI-21, UI-30).
- `org.review.*` key names (TIER-11/12/16, SET-2, OUT-36); Space selects or opens a row (UI-27); MCP-51 status values; STAT-18 (needs the PR open time as a new Convex job fact); rule status name IGNORED versus ARCHIVED.
- Whether "no teams" also excludes organisation rename, handle and delete (ACC-14 to ACC-19).
- DEPL-14/15 (ports), DEPL-29 (secret names), DEPL-32 (Docker/Compose minimums), DEPL-55/56/61/70 (`TIPS_ENABLED` is an `.env` flag, which the no-flags rule forbids), CLI-13/30 (env opt-outs), CLI-12, CLI-21, OUT-5, TIER-24, TRIG-15, REPO-2, FLOW-8 to 17 (an admin route for environments).
- Whether a model-side security tag should replace the Security Overview title heuristic.

## Not proven

- The real on-demand Flowcheck path (`#executeOnDemand`) is covered only with injected `runJourneys` and `resolveDefault`. Run it against real Docker, GitHub and the configured model before calling it proven.
- The rerun delayed-recheck timer (`RERUN_SETTLE_MS = 15_000`) end to end.
- Nothing that writes to GitHub has been tried against a real repository.
- The seven walkthrough videos in `.data/parity-progress/evidence/` predate the Flowcheck changes. Re-record with `node scripts/progress/record.mjs --root <built checkout> --out .data/parity-progress/evidence` from a `git archive` snapshot under `/tmp`.
- Live deploy of `main` has not been done (stop, checkout, `npm ci`, `npm run build`, Convex push if `convex/` changed, restart, rebuild the sandbox image).

## Flowcheck research (all under `.data/`, git-ignored, this machine only)

| File | Content |
| --- | --- |
| `.data/flowcheck-research/trex-screens.md` | Every documented screen (S1–S13) and flow (F1–F10), with URLs |
| `.data/flowcheck-research/trex-visuals.md`, `images/` | The two public product screenshots (PR tab) |
| `.data/flowcheck-research/gaps.md` | Gap per screen and flow |
| `.data/greptile-screens/` | The read-only walk of the owner's signed-in Greptile, with `analysis/` |

Built Flowcheck (owner picked Option 2): a tree rail (repository, folder, flow) with tabs Needs your attention / Previous runs / Environment / Settings; a flow opens with Runs / Instructions / Settings; the PR tab shows flows, steps and recording in three columns at 720 px or wider; on-demand runs through `POST /api/flowcheck/runs/on-demand` (refusals 409 `build_needed`, `no_flows`, `run_in_progress`), documented in `docs/flowcheck.md`.

Naming rule: UI and docs say only OpenGreptile and Flowcheck.

## Live progress board

- URL: http://127.0.0.1:4323/ . If it is down: `node scripts/progress/server.mjs --port 4323`.
- It reads `.data/parity-progress/runtime.json` and the parity matrix, and shows only what the orchestrator writes. Update it at every dispatch, result and blocker.
- Fields: `updatedAt` (ISO, required); `run {branch, orchestrator, workers, phase (≤80 chars), wave, maxWaves}`; `agents [{id, name, model, state, startedAt, finishedAt}]`; `checks [{id, label, state, detail, at}]`; `events [{at, type, message}]`; `blockers [{id, label, detail}]`.

## How to work here

- Orchestrate: the lead plans and verifies; Haiku agents build slices on disjoint files, told not to run tsc, lint, the browser suite, the gate, docker or git, and to stay under 100K context. Verify their output; it has been wrong before (an agent changed behaviour that a test pins, and one ran git despite the rule).
- **Parallel worktrees**: do NOT use the Agent tool's `isolation: "worktree"` (it cuts from old `main`). Create them by hand: `git worktree add -b parity/<g> ../og-wt/<g> <branch>`, symlink `node_modules`, use absolute paths in prompts. The pre-commit gate times out when several worktrees commit at once, so apply the patches into one integration worktree with `git apply --3way --index` and commit there.
- Verify in this order: `npm run check`, `npm run lint`, `npx vitest run --maxWorkers=4 --exclude '.claude/**'`, `bash tools/quality-gate/scripts/run-gate.sh`, `npm run test:browser`, `DASHBOARD_HOST_PORT=4319 npm run test:docker`. The gate and the browser suite both rebuild `dist/`, so never run them together, and the browser suite uses fixed port 4317.
- Commit with `ALLOW_PROTECTED_TEST_EDITS=1`. The pre-commit hook runs the gate; the pre-push hook runs the browser suite (~7 min) when `src/`, `index.html`, `vite.config.ts` or package files change. Never `--no-verify`. Run commits and pushes in the background.
- Merge only at Greptile 5/5 on the head, green CI and no open threads, and only on the owner's say-so. Never touch `tools/quality-gate/`, `.agent-gate`, `.agent-protect`, CI workflows or hook config.
- Tests pin behaviour: do not change behaviour an existing test pins; raise it as an owner decision instead.
- UI redesigns: show 2–3 options, let the owner pick, then compare the build with the pick.
- Never touch port 4311 or its process (the live instance).
- Demo-mode browser tests: other tests rerun and publish `demo-0`, so new read-only tests should use `demo-1`. A new dashboard page must be added to the URL list in `src/dashboard/location.ts`.

## Gotchas

- In CI the quality gate runs before `npx playwright install`, so browser-dependent unit tests must skip when recording cannot start. Text rendering differs between local and CI, so layout must not sit on a wrap threshold.
- Interrupted browser tests can leave `.data/browser-demo` configured; delete it and later runs work again.
- `review-local.test.ts` CLI-56 times out (5 s limit; 2 s normally) when two full test runs overlap, for example the Stop-hook gate while a commit gate is running.
- One Flowcheck environment browser test has timed out intermittently.
- Tests recreate `worker.sqlite*` in the repository root; delete them before committing (`rm -f worker.sqlite*`).
- `.data/worker.sqlite` holds fake `acme/app` publication rows from an earlier test run.

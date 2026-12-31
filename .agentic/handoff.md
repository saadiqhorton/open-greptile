# Handoff: Greptile parity and Flowcheck (stopped 2026-12-27 by the owner)

Read this first, then `.agentic/spec/parity-matrix.md`. No agents or watchers are running.

## The three things the owner cares about, and where they stand

| Ask | State |
| --- | --- |
| Agents drive through **every screen of the owner's signed-in Greptile** in the Orca browser. "Non negotiable." | **Not done.** No agent has seen it. The desktop app has not attached its browser to this host. |
| Flowcheck must look and work like Greptile's runtime testing (TREX), screens and flows | **Partly.** Researched from public material; three design options drawn, **no pick yet**; only the pull request tab rebuilt, unverified. |
| Continue the rest of parity | **Partly.** Small rows pushed; review tiers built but uncommitted and not fully verified. |

## Update 2026-12-27 (second session)

- **Committed and pushed** as 595bb87 on `feat/greptile-parity` (PR #32). The tree is clean. Full chain was green: `npm run check`, `npm run lint`, vitest (253 files, 2862 tests), quality gate, `npm run test:browser` (240), Docker smoke on port 4319.
- **Orca browser works.** Run `tab list --json` (not `--worktree all`) and use `snapshot`, `click`, `goto`, `full-screenshot`; `exec` is not forwarded. The read-only walk of every Greptile screen is done: captures are in `.data/greptile-screens/` (git-ignored) with Haiku comparisons in `analysis/`.
- **TREX is plan-gated for the owner.** Gated screens come from the public-docs research in `.data/flowcheck-research/`, not from the live walk.
- **Tiers:** TIER-8, 9, 10, 13, 14, 18 to 22 and 25 are now `pass`. A configured NONE can no longer be turned on by a rule, and `autoMaxTier` is refused unless `defaultTier` is AUTO. Still todo: TIER-1 to 7, 11, 12, 15, 16, 17, 23, 24 (CLI `org.review.*` keys wait on an owner decision on key names; TIER-17 needs "refuse when saved rules are dashboard-only").
- **Flowcheck design: the owner picked Option 2 (Mirror plus evidence) and it is built.** The Flowcheck page is a tree rail (repository, folder, flow) with tabs Needs your attention / Previous runs / Environment / Settings; flows have an optional `folder`; a flow opens with a breadcrumb and Runs / Instructions / Settings tabs. The PR tab shows flows, steps and recording as three columns when the container is 720px or wider (CSS container query; the accordion markup is unchanged). Settings has a section jump nav and a Flowcheck section (org defaults). The Environment tab has a "Set up with an agent" card when no environment exists.
- **On-demand runs (new, owner asked for it to be fully runnable).** `POST /api/flowcheck/runs/on-demand` `{ owner, repo, flowIds? }` runs saved flows on the default branch with no PR: `FlowcheckService.startOnDemandRun` saves a run row (number 0, trigger manual), `runJourneyPass` takes `selection: { journeyIds }` (skips the planner, proposals and line-locating), refusals are 409 `build_needed` / `no_flows` / `run_in_progress`. UI: "Run all flows", a Run button per folder and flow, "Run this flow", status line and chips, via `src/dashboard/useOnDemandRun.ts`. Demo mode runs a SIMULATED pass (no Docker, GitHub or model; every check passes). The real path (`#executeOnDemand`) is covered only with injected `runJourneys` and `resolveDefault`: it has NOT been run against real Docker, GitHub and the model. Do that before calling it proven. Docs: `docs/flowcheck.md` "Run flows without a pull request".
- **Needs the owner:** apply the CI label `agent-approved-test-changes` (this commit edits protected tests), pick the Flowcheck option, and rule on the open decisions below. Never merge before Greptile 5/5.
- Haiku analysts were wrong at least once (TIER map said API/MCP lacked `autoMaxTier` and `tierRules`). Verify before acting.

## Update 2026-12-28 (third session)

- **Review threads cleared.** Greptile rated 74c9acc 5/5 and left two P2 threads (rebases hiding unresolved findings, failed reruns ignoring settings). Fixed in 683c068: a finding amended into the reviewed commit is found by comparing the file blob at the reviewed `commit.sha` with the pull request head (`fileChangedSince`, `fileChangedBetween`), so a rebase is no longer read as a fix and the committer date is not used; a rerun that got no answer is read back 15 s later (`rerunNotApplied`, after the 10 s request timeout, off the request path) and the automatic trigger is restored only if the job's status and generation are unchanged. The 17 threads on 139a99b were fixed in de5cefc. Check the Greptile review of 683c068 and that no thread is open before anything else.
- **Parallel worktrees.** Nine Haiku agents each worked in their own git worktree cut from the branch tip (`git worktree add -b parity/<group> ../og-wt/<group> feat/greptile-parity`, `node_modules` symlinked, `node_modules` added to `.git/info/exclude`) and were merged back; matrix conflicts were resolved row by row. Do NOT use the Agent tool's `isolation: "worktree"` here: it cuts from `main`, which lacks the matrix and most of the code. Those worktrees and branches are removed.
- **Matrix: 407 pass, 411 todo, 99 excluded** (was 357 pass). Todo by group: CLI 61, DEPL 60, MCP 33, API 33, GIT 24, FLOW 19, PLUG 17, UI 16, TICK 16, SEC 15, CTX 13, TRIG 11, LEARN 11, CFG 11, OUT 10, FIX 10, RULE 9, APPR 8, ACC 8, KB 7, STAT 6, TIER 5, REPO 5, SET 3. The agents rewrote each left-over row's Observed text with the exact reason: most need a hosted service (sign-in wizard, Jira/Linear, plugins, Kubernetes/Terraform/cloud runs), a new product model (namespaces, teams, Security Overview, codebase graph) or an owner decision. Do not hunt those for quick wins.
- **Reverted on purpose:** an agent changed strictness 3 to keep P0 and P1 (SET-1). That is an open owner decision, so the code and tests were reverted and SET-1 stays todo.
- **New owner questions raised by the agents:** DEPL-14/15 (ports differ from the documented 3007/3000), DEPL-29 (secret names), DEPL-32 (Docker/Compose minimum versions), DEPL-56/61 (env name aliases), DEPL-70 (`TIPS_ENABLED` would be an `.env` feature flag), DEPL-55 (privileged worker vs the unprivileged design), CLI-13/30 (env-var opt-outs vs the no-env-flags rule), CLI-12 (publishing and Node floor), CLI-21, OUT-5 (`.open-greptile/` alias folder), TIER-24 (what "unavailable tier" means), TRIG-15 (leading `!` literal vs negation), REPO-2 (manual rerun on a disabled repository), FLOW-8 to 17 and CLI environment commands (a bearer-authenticated `/v1` route for environment admin, and its admin scope).
- **CI:** `verify` still fails only at the protected-path guard until the owner applies `agent-approved-test-changes`. Never apply it, never merge.

## Repository and PR state

- Branch `feat/greptile-parity`, PR [#32](https://github.com/saadiqhorton/open-greptile/pull/32), open, mergeable, **not merged**.
- Last pushed commit `ecd8612`. Gate and browser suite passed before that push; Docker smoke passes in CI.
- CI `verify` fails at the protected-path guard. The owner must apply the label `agent-approved-test-changes`. Later CI steps have never run on this PR.
- Greptile review of `ecd8612`: passes, 5/5, with five open P2 notes:
  1. A blank key skips the `login` prompt (new in `ecd8612`, not looked at).
  2. `settings` can show an unusable URL from the environment (new in `ecd8612`, not looked at).
  3. `--include` is refused with `--durable-preview` rather than supported.
  4. A fix made by amending a commit does not mark its finding addressed (kept on purpose: by date it looks like a rebase).
  5. A dashboard rerun that fails for a reason other than rejection can leave a queued automatic review ignoring settings.
- The PR description is stale: it says 343 of 871 rows. Refresh it at the next push.

## Uncommitted work (38 modified, 17 new files)

Checked at the stop:

| Check | Result |
| --- | --- |
| `npm run check` | **fails**, 1 error: `src/dashboard/flowcheck-viewer.browser.ts:238` `Cannot find name 'normal'` |
| `npm run lint` | pass |
| Unit tests | 2832 pass in 249 files |
| `review-tiers.browser.ts` | **2 of 2 fail** on the 30 s test timeout; cause not diagnosed (the settings page is very large) |
| Flowcheck viewer, panel, history browser tests | **not run** |
| Full browser suite, gate, Docker smoke | **not run** on this tree |

Do not commit until the typecheck error and browser tests are dealt with.

### 1. Review tiers (TIER rows)

- Plan: `.data/parity-plans/tiers.md`. Types: `src/review/tier-contract.ts`.
- Engine: `src/review/tiers.ts`, `tier-verify.ts`, `run-tier.ts` (shared by the PR worker, CLI and `POST /v1/code-reviews`), schema keys `effort`, `autoMaxTier`, `tierRules`.
- Worker: `@<bot> review this at <tier>`, tier stored per head (`review_tiers` table) and on the review.
- API, CLI: `--tier`, `tier` on review objects, `defaultTier` in `/v1/review-settings`.
- Dashboard: tier select, Auto cap, `TierRulesEditor.tsx`.
- **No TIER row is marked pass yet.** Many test titles carry row IDs that do not match the row's text (agents numbered them freely; `tiers.test.ts` and `tier-verify.test.ts` had IDs stripped). Re-map by reading each row before marking.
- Assumed, not confirmed by the owner: Auto picks Plus at 300 changed lines or 10 files and Apex at 1,000 or 30; Apex uses smaller batches and higher reasoning effort; a failed verification pass keeps all findings.
- `PLUS` and `APEX` are now accepted by the API (they were refused before). One existing test in `review-create.test.ts` was changed for that.
- The API returns `bad_request`, not `invalid_tier`, for an unknown tier.

### 2. Flowcheck pull request tab

- `FlowRunViewer.tsx` and `flow-run-viewer.css` rewritten: one accordion per flow, numbered steps and checks on the left, recording with a custom control bar on the right.
- Also changed: `FlowcheckPanel.tsx`, `ReviewDetail.tsx` (flow-count badge), and three browser test files (titles unchanged; the parity matrix cites them).
- **Nobody has looked at it rendered.** Not compared with the real screenshots, not checked at 390 px.
- Kept on purpose by the agent: the "Flows tested for this pull request" list across runs. Thumbs up/down from the real product are not built.

### 3. Other changes in the tree

- `.agentic/spec/parity-matrix.md`: 53 rows excluded on the owner's "no teams" decision. Review the list; organisation rows `ACC-14` to `ACC-20` and `ACC-29` were left as todo.
- `src/flowcheck/journeys/run.test.ts`: five tests for check outcomes and timestamps. The agent found the engine already records them. `FLOW-43` and `FLOW-46` are not marked.

## Matrix

- Working tree: 917 rows, **346 pass, 472 todo, 99 excluded**.
- At `ecd8612`: 346 pass, 525 todo, 46 excluded.
- Todo by group: CLI 68, DEPL 62, MCP 42, API 35, TIER 25, GIT 25, OUT 22, FLOW 19, SEC 17, PLUG 17, UI 16, TICK 16, CFG 13, CTX 13, TRIG 11, LEARN 11, RULE 10, FIX 10, APPR 8, ACC 8, KB 7, STAT 6, REPO 6, SET 5.
- Check: `node scripts/check-parity-matrix.mjs` (exits non-zero while rows are todo).

## Flowcheck versus the real product

All under `.data/` (git-ignored, on this machine only):

| File | Content |
| --- | --- |
| `.data/flowcheck-research/trex-screens.md` | Every documented screen (S1–S13) and flow (F1–F10), with URLs |
| `.data/flowcheck-research/trex-visuals.md`, `images/` | Only two real product screenshots exist publicly, both of the PR tab: `trex-docs-flow-evidence.png`, `-check.png` |
| `.data/flowcheck-research/ours.md`, `ours/` | Our screens before the changes |
| `.data/flowcheck-research/gaps.md` | Gap per screen and flow, with six implementation slices |
| `.data/flowcheck-research/options/` | Design options `a.html`, `b.html`, `c.html`; PNGs `a-s1.png` to `c-s4.png` |

Design options (the owner has **not picked**):

- **A**, closest to the real product: Flowcheck expands in the sidebar into Configuration, Environments (with a repository list and Add) and Flows; PR tab as stacked flow panels.
- **B**: today's single page with three tabs; inner screens and PR tab as in A.
- **C**: B with a three-column PR tab (our variation, not Greptile's).

The PR tab already built is the one shared by A and B.

Main gaps besides looks (from `gaps.md`, not independently verified): no environment list or Add entry, no "Set up with agent", blockers have no Resolve button, no disabled reason on simulation, no environment delete. Rows `FLOW-38`, `46`, `47`, `49`, `57`, `65` look implemented but are not marked pass; verify before marking.

Naming rule: UI and docs say only OpenGreptile and Flowcheck.

## Orca browser: the required screen walk

`orca tab list` fails with `desktop_browser_bridge_unavailable`; `orca host inventory` says the session is not connected to the desktop app. The host side cannot fix this: the desktop app has to attach its browser.

On the desktop:

1. This host's SSH settings: turn on "Allow this host to control Orca browser tabs in its workspaces".
2. Settings › Browser: "SSH workspaces" set to "SSH host", and this machine not under "Hosts browsing from this device instead".
3. Disconnect and reconnect this host.
4. If the toggle is missing, update the desktop Orca (this host runs 1.4.259).

The owner says step 1 "should already be" on, so try step 3 first. The owner's screenshot shows a Greptile tab open in Orca.

Then, from here:

```
orca tab list --worktree all --json        # find the Greptile tab's browserPageId
orca skills get orca-cli --reference references/browser.md
orca snapshot --page <id> --interactive
orca screenshot --page <id>
```

Rules for the walk:

- Read-only. Never click save, toggle, enable, delete, invite, run, rerun or billing controls.
- Do not capture API keys or other secrets. Screenshots go under `.data/greptile-screens/` and are never committed.
- Cover **every** area, not only runtime testing: reviews list and each PR tab, memory (rules, runtime-testing flows), analytics, repositories, every settings page, account menu.
- Then compare with `trex-screens.md` and the mockups, revise the options, and ask the owner to pick.

## Live progress board

- URL: http://127.0.0.1:4323/ — service `opengreptile-live-progress-v10`, started by the stopped session. If it is down: `node scripts/progress/server.mjs --port 4323`.
- It reads `.data/parity-progress/runtime.json` and the parity matrix. It has no access to agent state, so **it shows only what the orchestrator writes**. The owner twice found it stale: update it at every dispatch, result, and blocker.
- Fields: `updatedAt` (required, ISO); `run {branch, orchestrator, workers, phase (≤80 chars), wave, maxWaves (null now)}`; `agents [{id, name, model, state: running|completed|failed|blocked, startedAt, finishedAt}]`; `checks [{id, label, state: running|passed|failed|not_run, detail, at}]`; `events [{at, type, message}]`; `blockers [{id, label, detail}]`. Remove finished agents from the running state; only give times you observed.
- It currently says "Stopped by the owner".
- Changed this session: live activity is above the videos.
- The seven walkthrough videos in `.data/parity-progress/evidence/` predate the Flowcheck changes. Re-record with `node scripts/progress/record.mjs --root <built checkout> --out .data/parity-progress/evidence` from a `git archive` snapshot under `/tmp`.

## Other plans ready to use

- `.data/parity-plans/security-accounts.md`: security review slices (S3–S9, S12 are still relevant). The accounts and roles parts are dropped by "no teams", including S0 as written (it was built, then reverted).

## Owner decisions

Made this session: **no teams** (single operator); agents must walk the signed-in Greptile; Flowcheck must match the real product; continue the parity work past the earlier 40-wave cap.

Open:

- Design option A, B or C.
- Whether "no teams" also excludes organisation rename, handle and delete (`ACC-14` to `ACC-19`).
- Tier thresholds and comment permissions (above).
- Should the strictest folder config apply to the whole PR (`CFG-5`)? It conflicts with `CFG-28`.
- `--base` default (`CLI-51`) versus exit 2 without it (`CLI-88`).
- May the dashboard approve, merge and close PRs (`UI-11` and related)?
- Strictness 3 meaning (`CFG-4` vs `SET-1`), `org.review.*` key names, summary and `autoReview` defaults, posting the clean summary by default.

## How to work here

- Orchestrate: the lead plans and verifies; Haiku agents build slices with disjoint files. The model override (`cfg://task/agentModelOverrides`) lasts one session and must be set again. Workers must be told not to run tests, lint or git, and to stay under 100K context.
- Verify in this order: `npm run check`, `npm run lint`, `npx vitest run --maxWorkers=4 --exclude '.claude/**'` (~2 min), `bash tools/quality-gate/scripts/run-gate.sh` (~3 min), `npm run test:browser` (~5 min), `DASHBOARD_HOST_PORT=4319 npm run test:docker`.
- Commit with `ALLOW_PROTECTED_TEST_EDITS=1`. The pre-push hook runs the full browser suite; never `--no-verify`. Never merge, never apply the CI label, never touch `tools/quality-gate/`, `.agent-gate`, `.agent-protect`, CI or hook config.
- UI redesigns: show 2–3 options, let the owner pick, then compare the build with the pick.
- Never touch port 4311 or its process (the live instance).
- Run long checks in the background and keep the owner informed; a run of silent waiting was a complaint this session.

## Gotchas

- Interrupted browser tests can leave `.data/browser-demo` configured, and later runs then fail. Delete it (cleared at this stop).
- `review-local.test.ts` CLI-56 has timed out once under load (5 s limit; 2 s normally).
- One Flowcheck environment browser test has timed out intermittently.
- `.data/browser-demo.stale-2026-12-27` is old test data and can be deleted.
- `.data/worker.sqlite` holds fake `acme/app` publication rows from an earlier test run.
- Nothing that writes to GitHub has been tried against a real repository.

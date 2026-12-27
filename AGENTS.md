<!-- convex-ai-start -->

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read
`convex/_generated/ai/guidelines.md` first** for important guidelines on
how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running
`npx convex ai-files install`.

<!-- convex-ai-end -->

<!-- agentic-engineering:start -->
## Agentic engineering (adopted)

This block is maintained by the `adopt-project` skill. When refreshing it, replace only the text between the `agentic-engineering` markers, and never add a second copy.

### Existing guidance

- Convex rules are in the block above. Read `convex/_generated/ai/guidelines.md` before touching `convex/`. Project skills are in `.agents/skills/` and `.claude/skills/`.
- Specs: `.agentic/spec/`. They separate observed from intended and are not a greenfield brief.
- Ledger: `.agentic/state.md`. Read it first and honor **Done (existing)**, **Baseline review** and **Active phase**.
- Privacy rule: Convex holds job metadata only. Never send diffs, source, findings or embeddings to Convex.

### Observed conventions

- Stack:
  - Node ≥ 24 worker (TS via `--experimental-strip-types`)
  - Convex
  - React 19 + Vite 8 dashboard
  - TypeScript 7 strict
- Typecheck: `npm run check`
- Test: `npm test` (Vitest) and `npm run test:browser` (Playwright, demo mode)
- Lint: `npm run lint` (oxlint, React hooks dependency rule only). Format: none configured.
- Build: `npm run build`
- Run / dev:
  - `npm start` (worker)
  - `npm run demo:free`
  - `npm run dev:dashboard`
  - `npm run convex:dev`
- Package manager: npm
- Style: follow the existing code and docs in this repo.

### Ticket backend

- `local`. See `.agentic/config.md`.

### Workflow

Research, implement, test. Run `/implement` for the next unblocked ticket and `/review-code` after each ticket and for the baseline run. Do not start new tickets until the baseline review is recorded. Bugs found after shipping go through `/fix-issues` (`.agentic/phases/NN-short-name/`).
<!-- agentic-engineering:end -->

## Quality checks

Before finishing, run the command in `.agent-gate` with `bash tools/quality-gate/scripts/run-gate.sh`.

| check | exact command | passes now? | rule(s) of the 5 it breaks | fix |
|---|---|---|---|---|
| Worktree | `bash tools/quality-gate/scripts/check-worktree.sh` | yes | none | fails when this checkout has `core.bare=true` |
| Typecheck | `npm run check` | yes | none | — |
| Unit/integration | `npm test` | yes at the recorded baseline (497 tests) | none | — |
| Build | `npm run build` | yes | none | — |
| Browser E2E | `npm run test:browser` | 132/135 locally with `/usr/bin/chromium`; all functional tests pass | three screenshot baseline diffs: inbox at 375px, findings at 1440px, code at 1440px | review the actual UI changes before updating snapshots |
| Docker smoke | `DASHBOARD_HOST_PORT=4319 npm run test:docker` | yes | the default host port 4311 is occupied locally | use a free `DASHBOARD_HOST_PORT`; the smoke test cleans up its own containers, volumes and image |
| Lint | `npm run lint` | yes | none | Oxlint checks React hook dependencies and SQLite insert columns. |

Gate command: the first line of `.agent-gate` (`bash tools/quality-gate/project-gate.sh`).

Journeys approved by the user on 2026-12-20: (1) signed GitHub PR intake through review and publish (`src/worker/deployment.test.ts`, with GitHub publication mocked); (2) dashboard sign-in, inbox and review inspection (`src/dashboard/dashboard-login-review.browser.ts`); (3) publish and rerun from review detail (`src/dashboard/dashboard.browser.ts`).

Protected paths: unit/integration and browser tests, `.agent-gate`, `.agent-protect`, `tools/quality-gate/`, gate/package/CI configuration, Codex and Claude hook configuration, `CODEOWNERS`, and the Playwright config. The guard rejected a protected test path and allowed a source path. Protected changes need the `agent-approved-test-changes` label in CI. Branch protection is not configured on `main`, and the repository has only one collaborator, so code-owner review is not currently an enforceable check. Configure branch protection after adding another reviewer and resolving the three existing browser screenshot diffs.

Gate proof: the normal gate passed on the current working tree with 497 tests; a temporary TypeScript type error made it fail with TS2322 and a nonzero exit, and the probe was removed. The gate harness regression suite passed all 211 checks. The full browser run passed all functional checks; the three visual diffs are recorded above. The Docker smoke passed on port 4319 while leaving the existing service on port 4311 untouched.

## Working rules

Each rule comes from a pattern in past sessions on this repo.

| Rule | Enforcement |
|---|---|
| List the destination columns in SQLite inserts so writes tolerate extra columns in existing databases. | `sqlite/insert-columns` in `npm run lint`, backed by the existing legacy-schema store tests. |
| Run unit and integration tests with at most four workers and exclude generated Claude worktrees. | `vitest.config.ts` defines both defaults for `npm test`, which the local and CI gate run. |

- **UI redesigns.** Before building a redesign, show 2–3 options rendered with the tokens in `src/dashboard/styles.css` and let the user pick one. After building, capture it with `npm run shot -- <route>` and compare it with the pick before you say it's done.
- **Pushing.** The pre-push hook (`tools/quality-gate/scripts/adapters/pre-push`) runs the browser tests when a push changes `src/`, `index.html`, `vite.config.ts` or the package files. Fix a red run before pushing. Don't skip it with `--no-verify`.
- **Dispatching workers.** Stay in the turn until every worker you dispatched has reported back. Workers often skip checks, so run the gate yourself once their changes are in. End with what changed and what's left.
- **Scope.** Don't stop, kill or edit processes, services or files that belong to anything outside this repo. Don't add system services: the user turned a worker service down on 2026-12-22. When asked to explain something, explain it and change nothing.
- **Pull requests.** After each push to an open pull request, refresh its description with the `concise-pr-description` skill, with screenshots of any UI change.
- **Live instance.** The public dashboard is a Cloudflare tunnel to `127.0.0.1:4311`. The worker behind it is a plain `npm start` process, so it stops when the session that started it ends, and a checkout under `/tmp` is gone after a reboot. Run `npm run status` before guessing why the site returns 502 or a review is missing.
- **"Not a work tree".** Hooks run from linked worktrees used to set `core.bare=true` here, because tests' `git init` inherited the hook's `GIT_DIR`; the hooks now clear git's environment first. If git still says this checkout is not a work tree, run `git config core.bare false`. The gate fails until you do, and Claude sessions fix it on start and log it to `.git/core-bare-fixes.log`.

# 10 — Flowcheck journeys

Extends `09-flowcheck.md`. Shapes live in `src/flowcheck/types.ts`; this file records the decisions behind them. Rows: `FLOW-*` in `parity-matrix.md`.

## How a run works

1. **Decide.** Settings resolve from the organization default and the repository. The run rules, the event, and the author's own opt-out decide whether a run starts. A comment `@<bot> flowcheck` starts one even when the rules do not match, unless the author opted out.
2. **Plan.** The model scores custom journeys against the change, proposes new ones, or says there is nothing to test and why.
3. **Start.** The sandbox starts from the repository's built snapshot when one matches the saved settings.
4. **Use the app.** The model reads a page snapshot and picks one driver command at a time. It judges each check from what it saw.
5. **Report.** One pull request comment holds the scripted-flow table, Findings, linked Blockers, ordered What we tested outcomes, and Incomplete custom user flows with scoped Edit links. Only a passed or failed check counts as tested; a failed flow with unfinished checks is labeled Fail (testing incomplete). The comment retains retry counts/reasons and recording links, and a finding on a changed line also gets an inline comment. The check run carries the verdict, and a skipped run is neutral with its reason spelled out.

Both base revisions are explicit inputs, never one shared value. `baseSha` is the trusted current base-branch tip: the config file and trusted flows are read from it. `diffBaseSha` is the pull request's merge base: changed lines, blast radius and inline anchors may only diff from it, so a base branch that moved on cannot make untouched lines look changed. `jobs.ts` passes `snapshot.policyRef` and `snapshot.base` respectively, and a run refuses to guess either one.

One service owns the run row. A scripted pass runs with `persistRun: false` and the aggregate writes the terminal record once, after both passes; a pass that finishes first therefore cannot terminalize the shared row. The observer sees `running` first and one terminal state last.

## Decisions

- The model runs on the worker. The sandbox receives driver commands only, never a model key, GitHub token or worker setting.
- Page text, app output and repository text are untrusted input to the model.
- Journeys written in the dashboard are stored on the worker and are trusted. Journeys the model proposes wait for approval by default (ticket T21). The setting `generatedFlows: 'run'` runs them at once.
- Scripted flows in `.opengreptile/flows/*.json` keep working and follow `09-flowcheck.md`.
- The sandbox image tag carries the driver channel's protocol version, from `SANDBOX_IMAGE` in `src/flowcheck/sandbox/image.ts`, and the tag is now `open-greptile-flowcheck:driver-v2`; `:driver-v1` was the previously proven protocol and `:local` is older still. Presence of the tag is the readiness check, so an image built for an older channel never counts as ready for the current one: the worker builds the current tag instead of reusing, retagging or removing an older image, and `:local`/`:driver-v1` are left untouched. Bump the tag when the channel changes in a way an older sandbox cannot speak. The same Dockerfile builds both scripted and driver modes.
- The base sandbox artifact is part of the build identity. `EnvironmentStore` takes the base image name (`SANDBOX_IMAGE` by default, `FlowcheckService` passes its own `sandbox.name`) and includes it in `configHash`, so `simulationHash` and every build comparison inherit it. A saved snapshot image built from an older base is a self-contained artifact: it carries the old `driver.mjs` and no egress proxy module, so a new proxy sidecar alone cannot make it capable. When the tag changes, an unchanged configuration therefore has a different hash, `currentBuild` finds no match and the worker rebuilds; a matching hash still reuses its build. Old build rows stay readable and their images stay untouched — no per-request `docker inspect`, retagging, compatibility mounts or shims, and no record deletion or migration. A review-network or setup-instructions change still reuses the image, because neither is in `configHash`.
- **Egress enforcement is verified at the Docker network boundary.** `src/flowcheck/sandbox/network.ts` owns `startIsolatedEgress`, returning `{ networkName, egressUrl, close }`: a per-run internal Docker network, a hardened `docker/flowcheck/egress-proxy.mjs` sidecar, and idempotent cleanup. Build, scripted and driver containers join only that internal network; only the proxy also joins the external bridge. Allowlist execution fails closed without the managed lease. `docker/flowcheck/browser-proxy.mjs` explicitly configures Playwright, preserving direct loopback for the app. The real proof (`.data/parity-progress/evidence/egress-enforcement-after.json`, `egress-allowed-browser.png`) measured an open-mode direct marker, direct-IP `ENETUNREACH` with proxy variables unset in allowlist mode, unlisted HTTP and CONNECT 403, listed HTTP and CONNECT 200 with the owned marker, Chromium through the managed proxy, and removal of all probe-owned containers, networks and temporary directories. Meaningful lifecycle, policy, proxy and browser-proxy tests passed with the required union gate (118 files / 1,763 tests, typecheck, lint and build). FLOW-52 and FLOW-53 are restored to `pass`. History is preserved: `egress-container-before.json` proved the old ordinary-bridge/proxy-env-only bypass in both scripted and driver modes; `egress-boundary-before.json` was an earlier inconclusive timeout, not proof.
- The driver-v2 image was built through `SandboxImage.ensure`, and the versioned base-image tag invalidates old v1 snapshot hashes while retaining history (`snapshot-version-after.json`). The actual scheduler built snapshot `8c40fadc-e14b-48ca-b7b2-5d75f2d56e6a` in root `.data/parity-real-model-proof-v5`, proving offline dependency installation, HOME/writable-volume preservation, secret redaction/empty runtime values, network `none` and BASE `Not saved` behavior (`observed-snapshot-build-after.json`, `snapshot-build-manifest.json`). The configured OpenCode / DeepSeek V4.1 Flash composition then passed a real recorded HEAD journey with a grounded `Saved OpenGreptile` check and stored history (`real-model-flowcheck-after.json`). The actual scripted v2 browser also passed with a managed proxy (`scripted-browser-v2-after.json`). These are local fixtures, not live GitHub publication or full Flowcheck completion.
- Environment variables reach the setup script only. Secret values are never returned to a browser or written to a log.
- Convex still receives counts and status only.
- Evidence is deleted after 30 days.

- OpenGreptile is free and MIT-licensed with no product billing, subscriptions, credits, seats, or paid-feature gates. Flow/run/workload settings govern behavior and are not monetization. Hosting and upstream model providers may charge independently; third-party inference is not promised to be free.
- The simulation limit of 5 pull requests is a safety and validation limit, not a payment quota.
- A journey trigger is explicit: `pull_request` events go through the selected events and rules, `comment` skips both but still honours the author's opt-out, and `dashboard` and `simulation` start whatever the rules say. A simulation never writes the shared blocker history, never posts a comment, check or finding, and never states a pull-request verdict; its blockers live in its own report, so it cannot reopen a resolved blocker or mislabel the regular run in the panel.
- Environment variable values are one line: LF, CR and NUL are refused before anything is persisted or hashed, because the env file cannot represent them. A second build while one runs is refused with a typed `409 build_running`, not a bare 502. Every dashboard mutation sends a JSON object body; a body-less mutation is refused with 400 rather than inferred.
- Publication is one serialized chain per pull request per worker: the read-decide-write of the marker comment, the ownership line and the findings runs alone, so two runs cannot both open a comment or both post the same finding. Each publication also serializes its own progress and terminal states, so a progress update can never land after the result. This lock orders this worker's runs only; GitHub has no compare-and-swap here, so it does not make two workers atomic.
- The marker comment carries a hidden per-run ownership line. A run whose revision was replaced withdraws only its own comment and states no verdict, check or finding. A newer run owns the comment once it has written it, and an older run's late update is dropped.
- Finding identity is stable across runs: head, path, line, severity and title, not the generated journey id or the wording of the step. The same issue found again updates its one inline comment; a distinct issue keeps its own. A page walk that does not end within its page limit is reported as unknown, never as empty, because creating on that guess is the duplicate the lookup exists to prevent (10 pages of 100 for pull-request comments and review comments, 30 for changed files by the API fallback).
- Untrusted text is bounded and neutralised in the comment: control characters and newlines collapse to spaces, table cells cap at 200 characters, prose fields at 500, `@` gains a zero-width space so page text cannot mention an account, and Markdown punctuation is escaped. The whole body truncates at 60,000 characters on a line boundary without splitting a surrogate pair.
- `liveProgress` is resolved from persisted organization/repository settings when publication starts, defaulting to on for review and comment runs. Off suppresses running updates, not the terminal result. Progress carries transient done/total/current values; it is not a terminal database result, and duplicate or late progress cannot overwrite the verdict.
- Flow History uses the archived journey result and real run/artifact metadata. The newest recorded entry is selected without autoplay, and every retained entry can be selected to inspect its old steps and recording. Missing or expired recordings and request failures remain distinct; stale responses cannot replace a different run, flow, repository or tab.

## Not built yet

These are the honest gaps in the Flowcheck rows that are still `todo`, so a reader does not mistake the contract above for finished work:

- **CLI.** `npm run review` is the only CLI and it runs a local review. There is no `environment` command family (build --follow, env-var set, network-policy set, setup-instructions edit, setup-script edit, flowcheck-simulate run, show/log/blockers/invalidate/delete), no login, no update command, no `--json` outside review, and no VISUAL/EDITOR handling.
- **Scripted-flow links.** The scripted-flow table still lacks per-flow viewer links; journey rows have recording links.
- **Permissions.** One dashboard password signs every actor in as the same person: there is no viewer role, and any signed-in actor can create, edit or delete a flow, so the author/manage-settings rule is unenforced.
- **Auto-approve.** `autoApprove` is stored and shown but nothing reads it; no APPROVE review is posted after a passing run.
- **Simulation host check.** Simulation needs a matching build and keeps 5 per configuration, but no GitHub/GitLab host check exists and GitLab is unsupported.
- **Agent-assisted setup.** The guided setup already walks Setup script → Environment variables → Network and has a final Save & build action. Variables save individually; the final action saves the script and build network, then starts the build after save succeeds without awaiting build success. The missing agent-assisted behavior is the coding-agent choice and importing a repository-derived proposal.
- **Evidence access.** Artifacts stream to any signed-in dashboard session with no per-repository read check, and there is no public-link view.

## New modules

| Module | Responsibility |
| --- | --- |
| `run-settings.ts` | Validate and resolve `RunSettings`. |
| `run-decision.ts` | Decide whether a run starts, with a reason. |
| `network-policy.ts` | Validate a `NetworkPolicy` and turn it into sandbox arguments. |
| `sandbox/network.ts` | Own the per-run Docker egress lease: internal network, hardened proxy container, `egressUrl`, and idempotent cleanup. |
| `docker/flowcheck/egress-proxy.mjs` | Canonical allowlist proxy, run as its own container, enforcing HTTP/CONNECT, domain and wildcard behavior. |
| `docker/flowcheck/browser-proxy.mjs` | Apply the managed proxy explicitly to Playwright, retaining direct app loopback. |
| `environment/store.ts` | Environments, variables, builds and blockers in SQLite. |
| `environment/build.ts` | Run the setup script and save the snapshot image. |
| `journeys/store.ts` | Validate and store journeys. |
| `journeys/plan.ts` | Choose and propose journeys for a change. |
| `journeys/run.ts` | Carry out one journey through a `FlowDriver`. |
| `journeys/report.ts` | Findings, blockers and diff-line mapping. |
| `journeys/comment.ts` | The pull request comment. |
| `driver.ts` | Host side of the driver channel. |
| `retention.ts` | Delete evidence older than 30 days. |
| `docker/flowcheck/driver.mjs` | Sandbox side of the driver channel. |
| `src/worker/flowcheck-service.ts` | Compose execution, local stores, builds, atomic simulation reservations, event metadata, recovery and legacy-settings migration. |
| `src/worker/flowcheck-hook.ts` | Attach review/comment triggers to execution and serialize publication updates. |
| `src/worker/flowcheck-publish.ts` | GitHub marker comments, checks and changed-line findings. |

## Worker integration

The dashboard and review jobs share the worker-local Flowcheck service and SQLite stores. Pull-request event metadata stays local. A signed, trusted `issue_comment` command uses its GitHub comment ID as a durable idempotency key; the App must subscribe to that event. Preview reviews and simulations execute without GitHub publication.

Simulation reservations are atomic and count running attempts. The five-run validation limit follows the build configuration — which includes the base sandbox image — and setup instructions; changing instructions resets that validation identity without requiring another build, while a changed base image invalidates it along with the build it describes. Build-time variables do not become runtime environment variables.

The old dashboard repository overrides are migrated into the new settings/environment records without overwriting saved values, then removed. This is stored-data migration, not fallback support for old configuration filenames.


## HTTP contract

All routes sit behind the dashboard session and the origin check in `src/worker/main.ts`. A route module exports `create<Name>Routes(deps)` returning `(request: ApiRequest) => Promise<RouteResult | undefined>`; `undefined` means the path is not its own. `ApiRequest` is `{ method: string; path: string; query: Record<string, string>; body: unknown; actor: string }`, exported from `src/worker/flowcheck-settings-routes.ts`. `RouteResult` comes from `src/worker/flowcheck-routes.ts`. Errors are `{ error: code, field?: string, message?: string }` with 400, 404 or 409. Every change is recorded in the audit log.

`PUT /api/flowcheck/environment` accepts a 1 MiB JSON envelope so a 100,000-character script also works with multi-byte UTF-8. Other JSON endpoints keep the existing 128,000-byte bound.


| Route | Body or query | Reply |
| --- | --- | --- |
| `GET /api/flowcheck/settings` | `scope`: `*` or `owner/repo` | `{ overrides: RunSettingsOverrides, effective: RunSettings, inheritedRules: RunRule[] }` |
| `PUT /api/flowcheck/settings` | `{ scope, overrides }` | same as GET |
| `GET /api/flowcheck/author-preferences` | | `{ preferences: Array<{ login: string, value: 'off' }> }` |
| `PUT /api/flowcheck/author-preferences` | `{ login, value: 'default' or 'off' }` | same as GET |
| `GET /api/flowcheck/environment` | `owner`, `repo` | `EnvironmentView` |
| `PUT /api/flowcheck/environment` | `{ owner, repo, config: EnvironmentConfig }` | `EnvironmentView` |
| `DELETE /api/flowcheck/environment` | `owner`, `repo` | `{ ok: true }` |
| `PUT /api/flowcheck/environment/variable` | `{ owner, repo, name, value, secret }` | `EnvironmentView` |
| `DELETE /api/flowcheck/environment/variable` | `owner`, `repo`, `name` | `EnvironmentView` |
| `POST /api/flowcheck/environment/build` | `{ owner, repo }` | 202 `EnvironmentView`; 409 `build_running` |
| `POST /api/flowcheck/environment/blocker` | `{ owner, repo, id, status: 'resolved' or 'skipped' }` | `EnvironmentView` |
| `POST /api/flowcheck/environment/simulate` | `{ owner, repo, pullRequests: number[] }`, 1 to 5 | 202 `EnvironmentView`; 409 `build_needed` or `simulation_limit` |
| `GET /api/flowcheck/journeys` | `owner`, `repo` | `{ journeys: Journey[], proposals: JourneyProposal[] }` |
| `POST /api/flowcheck/journeys` | `{ owner, repo, draft: JourneyDraft }` | 201 `{ journey }` |
| `PUT /api/flowcheck/journeys/:id` | `{ draft }` | `{ journey }` |
| `DELETE /api/flowcheck/journeys/:id` | | `{ ok: true }` |
| `GET /api/flowcheck/journeys/:id/history` | | `{ runs: Array<{ runId, prNumber, finishedAt, result: JourneyResult }> }` |
| `POST /api/flowcheck/proposals/:id/approve` | | `{ journey }` |
| `POST /api/flowcheck/proposals/:id/dismiss` | | `{ ok: true }` |
| `GET /api/flowcheck/runs/:id` | run ID | stored run and available artifact metadata |
| `GET /api/flowcheck/runs/:id/artifacts/:name` | run/artifact path; optional single byte `Range` | streamed 200 or 206 with content length; 416 for an unsatisfiable range, 410 after evidence expiry, 404 when unavailable |


`EnvironmentView` is `{ config: EnvironmentConfig, configured: boolean, variables: EnvironmentVariable[], builds: EnvironmentBuild[], blockers: EnvironmentBlocker[], current: EnvironmentBuild | null, needsBuild: boolean, simulations: { used: number, limit: 5, runs: FlowcheckRun[] } }`, exported from `src/worker/flowcheck-environment-routes.ts`.

## Dashboard

A `Flowcheck` item in the sidebar opens a page with three tabs: Configuration, Environments, Flows. The review detail gets a `Flowcheck` tab with the flow list, and steps beside the recording. The URL keeps the open flow, step and check.

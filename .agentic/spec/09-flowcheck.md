# 09 — Flowcheck (runtime testing of pull requests)

Status: in progress on branch `feat/flowcheck`. Target: all sections below are built, tested, and documented.

The v2 egress correction has physical internal-network/proxy proof, and the required gate passed 119 files / 1,775 tests, typecheck, lint and build with clean LSP diagnostics. Separate proofs exercised an actual environment build, the configured OpenCode / DeepSeek V4.1 Flash journey and both browser launchers. These local fixtures do not certify live GitHub publication, Tailscale, desktop applications or every model.

## What Flowcheck does

For a pull request, Flowcheck:

1. **Traces changed lines to affected code.** It builds a code graph of the head commit (imports, calls, renders, routes), then walks reverse dependencies from the PR's changed lines to find affected files, routes and symbols.
2. **Selects what covers that code.** Scripted flows in `.opengreptile/flows/*.json` list the source `surfaces` they depend on, and those whose surfaces match the blast radius are selected. A model also proposes journeys for the change — plain-language steps against the running app — and picks the journeys to carry out. When there are more than `maxFlows`, a model ranks the scripted flows, with a deterministic fallback.
3. **Runs the flows.** Two passes share one run row, and they get their app differently. The **scripted pass** checks the PR's head commit out into a Docker container, runs the base config's `setup.install`, starts `setup.start`, waits for `setup.readyUrl`, runs `seed`, then runs `flows/*.json` steps in Playwright (browser mode) or Xvfb + xdotool (desktop mode). The **journey pass** runs in the repository's built environment snapshot and drives the app through `docker/flowcheck/driver.mjs`: a model follows the environment's setup instructions to start it, then carries out each dashboard-written journey. Each keeps screenshots, a video, and captions.
4. **Reports.** A PR comment with a marker (`<!-- open-greptile:flowcheck -->`) summarises the run. Evidence is kept on the worker disk and served to the dashboard. Only counts and status go to Convex.

## Trust and privacy rules (non-negotiable)

- For the scripted pass, `.opengreptile/flowcheck.json` and flows that exist on the **base** commit are the only config and flows that run unless a person approves a flow. A PR cannot change its own setup or limits. Journeys are the other trusted source: they are stored on the worker by a signed-in person, and a model-proposed one runs only when that setting allows it.
- Flows that exist only on the PR head are **drafts** until a person approves them (approval is keyed by `contentHash`).
- The sandbox gets no host environment. Only the base config's `env` (scripted pass) or the environment's variables (build) are passed, through an env file and never argv. Their lifetime is the run: a build's variables reach the setup script and are reset when the snapshot is committed, and a scripted run's env file belongs to that one container. Tailscale auth keys are named by the config and read from the worker's environment.
- Source, diffs, screenshots, videos, logs and findings never go to Convex. Convex gets counts and status only.
- Flowcheck is part of every review with no worker switch to turn on (owner decision, 2026-12-25). A repository or organization turns it off in **Configuration** (`enabled`, inherited from the **All repositories** scope); a scripted pass also honours `enabled: false` in its config file. Nothing about Flowcheck is set in `.env`.
- It is configured on the sidebar's **Flowcheck** page, in three tabs: **Configuration** (enable, when runs start, rules, events, author opt-outs), **Environments** (setup script, variables, build and review network policies, builds, blockers, simulations, sandbox image status) and **Flows** (dashboard journeys and proposals waiting for approval). **Settings → Repository settings** links there for the chosen repository rather than carrying its own Flowcheck fields.
- The sandbox image tag carries the driver protocol version (`SANDBOX_IMAGE` in `src/flowcheck/sandbox/image.ts`, currently `open-greptile-flowcheck:driver-v2`). Presence of the tag is the readiness check, so an image built for an older protocol never counts as ready and the worker builds the current tag instead of retagging or removing an older one.
- Two kinds of flow exist and they are configured in different places. **Scripted flows** in `.opengreptile/flows/*.json` run from the base commit's `.opengreptile/flowcheck.json` (install, start, readyUrl, seed, env, network, limits). **Journeys** written in the dashboard are stored on the worker and run against a built **environment**, which owns the setup script, the environment variables and its own build and review network policies. Dashboard environment fields do not replace scripted setup or limits; dashboard run settings separately decide whether the run starts.
- The old per-repository Flowcheck settings that lived inside the repository JSON (install, start, readyUrl, network, allowedDomains) are migrated once into a run setting and an environment when the worker starts, without overwriting values already saved. That is a stored-data migration, not a live fallback: no code reads those old fields afterwards, and there is no second configuration path to keep in sync. The worker evaluates run settings through `decideRun` before calling its scripted pass, and `FlowcheckService.#runScripted` supplies no `overrides`, including no `enabled` override. `runFlowcheck` still accepts optional overrides, and `applyFlowcheckOverrides` remains on the production config-parsing path, receiving `undefined` from the worker; the defined-override API is separately tested. Thus run settings gate whether the run starts, while scripted setup and limits come from the base config rather than dashboard environment fields.

## Module map (`src/flowcheck/` and `docker/flowcheck/`)

| Module | Responsibility | Status |
| --- | --- | --- |
| `types.ts` | Shared contracts. Read it before touching any Flowcheck module. | done |
| `graph/languages.ts` | WASM tree-sitter parser per extension (`parseSource`). | done |
| `graph/extract.ts` | One file to `FileGraph` (imports, exports, symbols, calls, renders, routes). | agent |
| `graph/build.ts` | Files to `RepoGraph`, with relative import resolution. | agent |
| `graph/blast.ts` | `RepoGraph` + changed lines to `BlastRadius`. | agent |
| `flows/schema.ts` | Validate flow JSON, canonical `flowHash`. | agent |
| `flows/match.ts` | Flows vs `BlastRadius` to ranked `FlowMatch[]`. | agent |
| `flows/draft.ts` | Routes found in code to `DraftFlow[]` (not run until approved). The journey planner proposes journeys instead, so nothing in production calls this module. | agent |
| `config.ts` | Validate `.opengreptile/flowcheck.json` into `FlowcheckConfig`. | agent |
| `network-policy.ts` | Validate a `NetworkPolicy` (internet on/off; all, trusted or custom domains) and map it to a sandbox mode plus allowed domains. | agent |
| `changes.ts` | Changed lines from a diff. | agent |
| `run-decision.ts` | Decides whether a run starts, with a reason. | agent |
| `run-settings.ts` | Run settings per organization or repository, with inheritance. | agent |
| `settings-store.ts` | SQLite: run settings per scope. | agent |
| `store.ts` | SQLite: runs, approvals, candidates. | agent |
| `driver.ts` | Worker side of the driver channel: builds the driver container's argv and speaks one command per line. | agent |
| `retention.ts` | Expires evidence older than 30 days and keeps the run record. | agent |
| `environment/store.ts` | SQLite: environments, variables, builds, blockers. | agent |
| `environment/build.ts` | Build the environment's snapshot image from its setup script, with its own egress lease. | agent |
| `environment/service.ts` | Queue builds, keep the newest snapshots, expose build state. | agent |
| `journeys/store.ts` | SQLite: journeys, proposals waiting for approval, per-journey history. | agent |
| `journeys/orchestrate.ts` | Plan journeys, take the egress lease, run them in the driver sandbox, record the report. | agent |
| `journeys/run.ts` | Carry one journey out through the driver channel. | agent |
| `journeys/plan.ts` | Choose and propose journeys for a change. | agent |
| `journeys/report.ts` | Findings, blockers and diff-line mapping. | agent |
| `journeys/comment.ts` | Renders a journey section for a comment. The publisher builds its own journey sections in `src/worker/flowcheck-publish.ts`, so this module has no production caller. | agent |
| `sandbox/docker-args.ts` | Hardened `docker run` argv builder; refuses `allowlist` without a managed `flowcheck-net-*` network and an `egressUrl`. | agent |
| `sandbox/network.ts` | Per-run egress lease: owned internal network, hardened proxy container, `egressUrl`, idempotent `close()`. | agent |
| `sandbox/image.ts` | The tagged sandbox image (`SANDBOX_IMAGE`), its Dockerfile build, and readiness state. | agent |
| `sandbox/checkout.ts` | Export a commit to a directory with `git archive`. | agent |
| `evidence.ts` | Artifact store with path-safe names and size caps. | agent |
| `concurrency.ts` | Ordered bounded map, timeout helper. | agent |
| `computer.ts` | Desktop step to `xdotool` argv (validated). The container's `steps-desktop.mjs` carries the same logic, so nothing in `src/` imports it. | agent |
| `agent.ts` | Flow ranking with a deterministic fallback (`selectFlows`), plus `explainFailure`, which nothing in production calls. | agent |
| `publish-summary.ts` | PR comment markdown. | agent |
| `docker/flowcheck/run-flow.mjs` | Container entry: setup, readiness, seed, runs flows, writes results. | agent |
| `docker/flowcheck/driver.mjs` | Long-lived driver the worker talks to over stdin/stdout for journey passes. | agent |
| `docker/flowcheck/egress-proxy.mjs` | Canonical allowlist HTTP/CONNECT proxy. Copied into the image at `/opt/flowcheck/egress-proxy.mjs` and started by the egress lease as its own container; keeps the `startEgressProxy` API and adds a CLI. | agent |
| `docker/flowcheck/browser-proxy.mjs` | Turns the container's proxy variables into a Playwright `proxy` option, because Chromium ignores them on its own. | agent |
| `docker/flowcheck/steps-browser.mjs` | Playwright step executor. | agent |
| `docker/flowcheck/steps-desktop.mjs` | xdotool step executor. | agent |
| `docker/flowcheck/Dockerfile`, `entrypoint.sh` | Sandbox image. | agent |
| `runner.ts` | Orchestrates one scripted Flowcheck run end to end. | done |
| worker wiring (`flowcheck-service.ts`, `flowcheck-hook.ts`, `flowcheck-publish.ts`, `flowcheck-routes.ts`, `jobs.ts`, `main.ts`) | Integration: run rows, decision, publication, routes, comment trigger. | done |
| Convex `finish` metadata | Counts and status only. | done |
| dashboard: `FlowcheckPage.tsx` and its tabs, `flowcheck-api.ts`, demo fixtures | UI. | done |
| docs, example config and flows | User docs (`docs/flowcheck.md`) and the runnable example under `examples/flowcheck/`. There is no Flowcheck smoke script; `scripts/docker-smoke.sh` covers the Compose paths only. | done |

The Status column records build progress in the Flowcheck work, not per-module verification: `done` marks a module covered by the earlier gate, `agent` a module written during that work. The current required union gate and physical egress proof are recorded below; see [docs/flowcheck.md](../../docs/flowcheck.md#what-is-verified-and-what-is-not) for their scope and remaining limits.

## Egress policy (network)

The three network modes are the only outbound policies, and each one is stated explicitly rather than inherited:

- `none` puts the container on `--network none`. It has no route anywhere.
- `open` puts it on the ordinary `bridge` network and states that there is no proxy.
- `allowlist` joins only an owned internal Docker network; a managed dual-homed proxy sidecar is its outbound path. Proxy variables configure clients, while the network boundary blocks direct outbound connections even when those variables are removed.

The default differs by source. A scripted config file that omits `network` gets `none`. A new environment starts with `DEFAULT_NETWORK_POLICY` — internet on, domains all, which maps to `open` — for both its build and review policy. Guided setup saves variables individually; **Save & build** saves the final script and build network policy, then queues an asynchronous build. **Review settings** holds the separate review policy. There is no implemented agent-choice or proposal-import step in this setup.

An `allowlist` run gets a lease from `src/flowcheck/sandbox/network.ts`. The lease validates the image name and the allowlist with the proxy's own `parseAllowedDomains` before it makes any Docker call, so an invalid policy stops the run instead of opening anything up. It then creates one internal network it owns (`flowcheck-net-<uuid>`, `docker network create --driver bridge --internal`) and starts one hardened proxy container it owns (`flowcheck-proxy-<uuid>`) from the sandbox image, running `node /opt/flowcheck/egress-proxy.mjs` with `FLOWCHECK_ALLOWED_DOMAINS` as a JSON array. The proxy container is nonroot (`1000:1000`), read-only, with every capability dropped, `no-new-privileges`, and no published ports, repository mounts, host environment or secrets. It joins the internal network first and the ordinary `bridge` second, so it is the only member of the internal network with a route out. `startIsolatedEgress` resolves only after the proxy prints its `flowcheck-egress-ready` line and the bridge attachment succeeds; the lease's `egressUrl` is `http://flowcheck-proxy-<uuid>:3128`. Failure, cancellation and `close()` all remove the proxy container and then its network, and `close()` is idempotent; the lease touches nothing it did not create.

The build container and the review sandbox join that internal network and nothing else. They still receive `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and their lowercase forms pointing at the in-network proxy, plus `NODE_USE_ENV_PROXY=1`, because an app that respects the standard variables must be able to reach the allowlist; tools differ on which case they read, so both carry the same decision. Those `--env` values beat the run's `--env-file`, so an environment variable with one of those names cannot point the sandbox at a different proxy. `none` and `open` set every one of those names to empty and `NODE_USE_ENV_PROXY=0`, so a blank value means "no proxy" rather than "whatever the worker had". `docker/flowcheck/browser-proxy.mjs` reads only those variables and hands them to Playwright as its `proxy` launch option, because Chromium ignores the container's proxy variables on its own; both browser paths (the driver and `run-flow.mjs`) go through it, and it throws on a malformed or credential-bearing proxy or a wildcard `NO_PROXY` instead of launching a browser with an unintended direct route.

Those variables are the lease's, not configuration the image keeps. An allowlist build commits its snapshot with every build variable and every proxy name reset (`--change ENV <name>=`), so a later review run derives its own proxy from its own lease and a stale address in the image can neither bypass nor break the policy; a `none` or `open` sandbox states those names explicitly instead of inheriting them. The network policy is owned by the environment record (`buildNetwork` and `reviewNetwork`), not by the build snapshot.

The earlier two-container probe recorded why this correction exists: the proxy answered `403` for a disallowed host while a direct Node fetch from the sandbox container reached an owned, disallowed container with exit 0 (`.data/parity-progress/evidence/egress-container-before.json`). The corrected topology passed the physical probe in `evidence/egress-enforcement-after.json`: open-mode direct access returned the owned marker; the allowlist sandbox was internal-only and its proxy dual-homed; with proxy variables unset, direct-IP access failed with `ENETUNREACH`; unlisted HTTP and CONNECT returned `403`; listed HTTP and CONNECT returned `200` with the marker. Chromium reached the allowed target through the managed proxy (`egress-allowed-browser.png`). All probe-owned containers, networks and temporary directories were removed.

The default `open-greptile-flowcheck:driver-v2` image was built through `SandboxImage.ensure`. Both `driver.mjs` and `run-flow.mjs` use the managed browser proxy helper; both launchers have actual browser proof (`real-model-flowcheck-after.json`, `scripted-browser-v2-after.json`). The versioned base-image tag participates in `configHash`, so an old v1 snapshot requires a new build without deleting its history (`snapshot-version-after.json`). The actual scheduler/snapshot proof (`observed-snapshot-build-after.json`, `snapshot-build-manifest.json`) used root `.data/parity-real-model-proof-v5`, build `8c40fadc-e14b-48ca-b7b2-5d75f2d56e6a`: offline dependency, HOME, writable volumes, redaction/empty runtime variables, network `none` and BASE `Not saved` behavior. The configured real model then passed the behavioral HEAD change with grounded `Saved OpenGreptile` evidence, stored history and a 103.8-second VP9 recording. No live GitHub publication occurred.

## Conventions for every module

- ESM, TypeScript, Node 24. Import local files with a `.ts` extension. Import built-ins with `node:`.
- Validation uses `zod` v4 (`import { z } from "zod"`).
- Tests use Vitest (`import { describe, expect, it } from "vitest"`), colocated as `<module>.test.ts`.
- No new dependencies. Ask the coordinator if one is needed.
- Throw typed errors with short messages. Never put source text, secrets or env values in error messages.
- Keep files small and single-purpose. No narrating comments.

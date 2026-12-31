# Flowcheck

Flowcheck runs a pull request's user journeys in a sandbox and reports what passed. It is part of every review by default — there is no separate service to switch on; a scope turns it off in the dashboard. Its settings are split between the dashboard and, optionally, files a repository commits.

For a pull request, Flowcheck:

1. Traces the changed lines through a code graph to the files and routes they affect.
2. Selects the scripted flows whose `surfaces` cover those files (a model ranks them only when there are more than `maxFlows`), and asks a model to plan journeys for the change — the dashboard journeys to run, plus new ones it proposes.
3. Runs two passes that share one result. The scripted pass checks the PR's head commit out into a Docker container, runs the base config's install, start, ready URL and seed, and runs each `.opengreptile/flows/*.json` flow with Playwright (browser flows) or Xvfb and xdotool (desktop flows). The journey pass uses the repository's built environment snapshot and a model that follows the environment's setup instructions, then carries out the dashboard journeys.
4. Posts one PR comment (marked `<!-- open-greptile:flowcheck -->`) with the result of each flow. Screenshots and videos stay on the worker and are shown in the dashboard. Convex gets counts and status only.

## Set it up in the dashboard

Open **Flowcheck** in the sidebar. It has three tabs, and they configure different things:

- **Configuration** decides *when* Flowcheck runs: on or off for the scope, always or only when a rule matches, which pull request events start a run, whether proposed journeys wait for approval, and who has turned Flowcheck off for their own pull requests. **Live progress** defaults to on for both review-triggered and comment-triggered runs; off publishes only the terminal result. A repository follows the **All repositories** scope field by field until you give a field its own value.
- **Environments** is where a repository gets an app to test. A repository without an environment gets a guided setup that walks the setup script, variables and network, and finishes with **Save & build**. Variables are saved individually; the final action saves the script and build network policy, then queues an asynchronous build. **Review settings** holds the separate review network policy. After setup the tab edits the same records (setup script, variables, **Build settings**, **Review settings**); no agent-choice or proposal-import step is implemented. The setup script runs when the environment builds, and variables reach that script only: the snapshot commits with those names reset, so a review run does not inherit them. Build history with logs, blockers, and up to five preview simulations live here too. The tab shows Docker and sandbox-image readiness; the worker builds the default `open-greptile-flowcheck:driver-v2` image from `docker/flowcheck` on demand through `SandboxImage.ensure`, or when you press **Build image now**. Its missing-to-ready transition was physically observed. The first build downloads the browser base image and takes a few minutes.
- **Flows** holds the journeys written in the dashboard, the journeys a model proposed and that are waiting for approval, and each flow's run history. **History** keeps the newest result and up to 50 earlier ones. Select a run to inspect its archived steps and recording, rather than today's edited instructions. The newest recorded entry is selected without autoplay; missing or expired recordings are identified explicitly.

**Settings → Repository settings** no longer holds Flowcheck fields; it links to this page for the chosen repository. Settings saved there by an older worker are migrated once at start-up into the new records, and nothing reads the old fields afterwards.

A run needs an app to start. The journey pass is skipped as `no_environment` when the repository has no environment or no successful build; the scripted pass is skipped as `no_config` when the base branch has no `.opengreptile/flowcheck.json`. A skipped run still appears in the review's Flowcheck tab with its reason. No PR comment is posted for a skipped run, unless an earlier run already left one, which is then updated so old results do not stand.

Flowcheck needs Docker on the worker's machine, and the GitHub App's bot login (saved on the Setup page) so it can find and update its own comment. The PR comment links to the review when the worker has a public address.

The PR result separates **Findings**, **Blockers**, **What we tested**, and **Incomplete custom user flows** when applicable. Only flows with a passed or failed check enter **What we tested**, ordered Pass, Fail, Incomplete; failed flows with unfinished checks say **Fail (testing incomplete)**. Untested flows are not presented as a pass. Blockers link to the repository's environment, incomplete custom flows link to their saved editor, and retries retain their attempt count and reason.

## Keep the setup in the repository (optional)

A repository can also commit its scripted setup, which is what the scripted pass runs. Flowcheck reads these files from the pull request's **base** branch, so a PR cannot change its own setup or limits:

- `.opengreptile/flowcheck.json`: the scripted config (see `examples/flowcheck/.opengreptile/flowcheck.json`).
- `.opengreptile/flows/<id>.json`: one file per flow (see `examples/flowcheck/.opengreptile/flows/`).

The config keys are `enabled` (default `true`), `setup` (`install`, `start`, `readyUrl`, `readyTimeoutSeconds`), `seed`, `env`, `network` (`none`, `allowlist`, `open`), `allowedDomains`, `timeoutSeconds`, `maxFlows`, `maxParallel`, `maxAttempts`, and an optional `tailnet`. Unknown keys are rejected.

This file configures the scripted pass only. Journeys belong to an environment, whose setup script, variables and network policies are separate worker records. Run settings decide whether a run starts before the worker calls the scripted runner; `FlowcheckService.#runScripted` passes no overrides, including no `enabled` override. The runner still calls `applyFlowcheckOverrides` on its production parsing path with `undefined`; its optional defined-override API remains tested. Dashboard environment fields therefore do not replace scripted setup or limits. A worker upgrading from an older version migrates its per-repository settings once into run settings and an environment without overwriting saved values; those legacy fields are not a live fallback.

A flow lists its `surfaces` (glob patterns of source files it depends on), its `mode` (`browser` or `desktop`), and its `steps`. Steps are `goto`, `click`, `fill`, `expect_text`, `expect_url`, `wait_ms`, `screenshot`, `caption`, and for desktop flows `desktop_click`, `desktop_type`, `desktop_key`.

## Approve new flows

Two kinds of proposal wait for a person, and they appear in different places. A scripted flow file added only on a PR's head is a candidate, listed under **Flows to approve** in the review's Flowcheck tab; a journey the model proposes appears on the **Flows** tab under **Waiting for approval**. Neither runs by itself. Approval is tied to a flow's content hash, so an edited flow needs a new approval. **Configuration → Flows Flowcheck proposes** can be set to **Run at once** instead of waiting.

## Run one by hand

The review's **Flowcheck** tab has a Flowcheck panel with a **Run Flowcheck** button. The worker resolves the base branch from the live pull request, so the browser only sends the repository, the PR number and the head commit.

## Run flows without a pull request

The **Flowcheck** page runs saved flows on the repository's default branch, with no pull request.

- **Run all flows** runs every saved flow in the chosen repository.
- **Run** beside a folder runs that folder's flows. **Run** beside a flow, or **Run this flow** in its detail, runs one.
- A status line shows progress, and each flow shows a **Running**, **Passed**, **Failed** or **Incomplete** chip until you press **Dismiss**.
- The run is listed under **Previous runs** as **Default branch** and in the flow's **Runs** tab.

It uses the repository's saved environment, so build the environment first; without a built environment the page says so and starts nothing. Only one such run goes at a time for a repository. Unlike a pull request run it does not ask the model to pick flows, does not propose new ones and does not post anything to GitHub. The API is `POST /api/flowcheck/runs/on-demand` with `{ owner, repo, flowIds? }`; it answers `202 { runId }`, or `409` with `build_needed`, `no_flows` or `run_in_progress`.

In demo mode (`npm run demo:free`) this run is **simulated**: it walks each flow's own steps and reports every check as passed, with no sandbox, GitHub or model, so the page can be tried end to end. It proves nothing about your app.

## Security notes

- The sandbox runs as uid 1000 with a read-only root filesystem, all capabilities dropped, `no-new-privileges`, and CPU, memory and process limits.
- The sandbox gets only the base config's `env` (scripted pass) or the environment's variables (build), passed through a file and never on the command line. Config cannot set names that start with `FLOWCHECK_`. An allowlist build commits its snapshot with every build variable and every proxy name reset, so a later review run cannot pick up an address that no longer exists.
- Dashboard settings are saved on the worker, behind the dashboard sign-in, and never sent to Convex.
- `network: none` puts the container on `--network none`; `open` joins the ordinary bridge with no proxy. `allowlist` joins only an owned internal Docker network (`flowcheck-net-*`); its hardened managed proxy sidecar (`flowcheck-proxy-*`) also joins the ordinary bridge and is the only member with an outbound route. Standard uppercase/lowercase proxy variables configure clients but are not the isolation boundary: direct-IP access with them unset failed with `ENETUNREACH` in the recorded probe. `docker/flowcheck/browser-proxy.mjs` explicitly supplies Playwright's proxy in both `driver.mjs` and `run-flow.mjs`, because Chromium does not read those variables itself. `none` and `open` explicitly clear proxy variables and disable `NODE_USE_ENV_PROXY`; a later review derives its own network policy rather than inheriting a build's proxy.
- Defaults differ by source, so check them. A scripted `.opengreptile/flowcheck.json` that leaves out `network` gets `none`. A new environment starts with internet access **on** and allowed domains **All** for both its build policy and its review policy; the guided setup asks for the build policy before **Save & build**, and **Environments → Review settings** holds the review policy. Narrow either one if the app does not need the open network.
- A `tailnet` key is read from a worker environment variable that the config names. Use a single-use, ephemeral key.

## What is verified and what is not

The required gate passed **120 files / 1,801 tests**, plus typecheck, lint and build. The UI suite passed **160/160**, including history, stale-response and case-equivalent repository regressions, and the 12 editor, viewer and environment journeys added afterwards passed on their own. An auth-test port allocation collision was eliminated with actual worker OS-assigned ports, not retries or weaker assertions (`ephemeral-port-worker-after.json`). Gate/build and browser startup must not rebuild the same `dist/` concurrently.

The earlier two-container probe showed the defect: the proxy returned `403` for a disallowed host while a direct Node fetch from the sandbox reached an owned, disallowed container with exit 0 (`.data/parity-progress/evidence/egress-container-before.json`). The corrected physical probe passed (`evidence/egress-enforcement-after.json`): open-mode direct access returned the owned marker; allowlist sandbox inspection showed internal-only membership and a dual-homed proxy; proxy-unset direct-IP access failed with `ENETUNREACH`; unlisted HTTP and CONNECT returned `403`; listed HTTP and CONNECT returned `200` with the marker. Chromium reached the allowed target through the managed proxy (`egress-allowed-browser.png`). All probe-owned containers, networks and temporary directories were removed.

Cleanup lifecycle regressions were reproduced and corrected: removal is reconciled after the attached Docker CLI exits, failed lease cleanup can be retried after the app releases its endpoint, and a scripted cancellation confirms workload removal before releasing its lease. All 64 runner/network tests passed, along with actual daemon recovery and cancellation probes (`cleanup-daemon-after.json`, `scripted-cancellation-daemon-after.json`). Unconfirmed workload termination keeps the lease instead of claiming cleanup succeeded.

The default driver-v2 image went from missing to ready through `SandboxImage.ensure`. Its versioned tag participates in `configHash`, so old v1 snapshots require a new build while retaining their history (`snapshot-version-after.json`). The actual environment scheduler/snapshot proof passed (`observed-snapshot-build-after.json`, `snapshot-build-manifest.json`): root `.data/parity-real-model-proof-v5`, build `8c40fadc-e14b-48ca-b7b2-5d75f2d56e6a`. It verified offline dependencies, HOME, writable volumes, build-log redaction, empty runtime variable values, network `none` and BASE `Not saved` behavior.

The configured OpenCode / DeepSeek V4.1 Flash model then passed a real journey against the behavioral HEAD change: it clicked Save, grounded the check in the visible `Saved OpenGreptile` result, stored history and recorded 103.8 seconds of VP9 video (`real-model-flowcheck-after.json`). The actual scripted browser launcher also passed with its managed proxy (`scripted-browser-v2-after.json`). The retained viewer and gallery were exercised on desktop and 375px phone layouts; their native recording seek/play controls work. Still unproven: live GitHub PR publication, Tailscale without a tailnet, and desktop flows against a real GUI application. These local fixtures do not certify those paths or every model.

# Flowcheck

Flowcheck runs a pull request's user journeys in a sandbox and reports what passed. It is part of every review: there is no switch to turn on, and everything about it is set and shown in the dashboard.

For a pull request, Flowcheck:

1. Traces the changed lines through a code graph to the files and routes they affect.
2. Selects the flows whose `surfaces` cover those files. A model ranks them only when there are more than `maxFlows`.
3. Checks the PR's head commit out into a Docker container, runs the repo's setup, waits for the app, and runs each flow with Playwright (browser flows) or Xvfb and xdotool (desktop flows).
4. Posts one PR comment (marked `<!-- open-greptile:flowcheck -->`) with the result of each flow. Screenshots and videos stay on the worker and are shown in the dashboard. Convex gets counts and status only.

## Set it up in the dashboard

Open **Settings**.

- **Flowcheck sandbox** shows whether Docker answers on the worker and whether the sandbox image is ready. The worker builds the image from `docker/flowcheck` the first time flows run; **Build image now** does it ahead of time. The first build downloads the browser base image and takes a few minutes.
- Each repository under **Repository settings** has a **Flowcheck** section: on or off (on by default), the **start command**, the **ready URL** the worker waits for, an optional **install command**, and the **network** (none, only allowed domains, or open). Save it with **Save settings**.

Until a repository has a start command and a ready URL, Flowcheck has no app to start: the run is recorded as skipped and the review's Flowcheck panel says what is missing. No PR comment is posted for a skipped run, unless an earlier run already left one, which is then updated so old results do not stand.

Flowcheck needs Docker on the worker's machine, and the GitHub App's bot login (saved on the Setup page) so it can find and update its own comment. The PR comment links to the review when the worker has a public address.

## Keep the setup in the repository (optional)

A repository can also commit its setup, which is useful for options the dashboard does not show. Flowcheck reads these files from the pull request's **base** branch, so a PR cannot change its own setup or limits:

- `.greptile/flowcheck.json`: the sandbox config (see `examples/flowcheck/.greptile/flowcheck.json`).
- `.greptile/flows/<id>.json`: one file per flow (see `examples/flowcheck/.greptile/flows/`).

The config keys are `enabled` (default `true`), `setup` (`install`, `start`, `readyUrl`, `readyTimeoutSeconds`), `seed`, `env`, `network` (`none`, `allowlist`, `open`), `allowedDomains`, `timeoutSeconds`, `maxFlows`, `maxParallel`, `maxAttempts`, and an optional `tailnet`. Unknown keys are rejected. Each field set in the dashboard wins over the same field in this file; the rest come from the file.

A flow lists its `surfaces` (glob patterns of source files it depends on) and its `steps`. Steps are `goto`, `click`, `fill`, `expect_text`, `expect_url`, `wait_ms`, `screenshot`, `caption`, and for desktop flows `desktop_click`, `desktop_type`, `desktop_key`.

## Approve new flows

A flow added on a PR's head is a candidate. It does not run until someone approves it in the dashboard, under "Flows to approve". Approval is tied to the flow's content hash, so an edited flow needs a new approval.

## Run one by hand

The review's Findings tab has a Flowcheck panel with a "Run Flowcheck" button. The worker resolves the base branch from the live pull request, so the browser only sends the repository, the PR number and the head commit.

## Security notes

- The sandbox runs as uid 1000 with a read-only root filesystem, all capabilities dropped, `no-new-privileges`, and CPU, memory and process limits.
- The sandbox gets only the `env` values from the base config, passed through a file and never on the command line. Config cannot set names that start with `FLOWCHECK_`.
- Dashboard settings are saved on the worker, behind the dashboard sign-in, and never sent to Convex.
- `network: none` (the default) gives no network. `allowlist` routes traffic through the worker's proxy, which only tunnels to the listed hostnames. It is best effort: it depends on the sandbox honouring the proxy variables.
- A `tailnet` key is read from a worker environment variable that the config names. Use a single-use, ephemeral key.

## What is verified and what is not

Verified in this repository: the config, flow and approval rules; the sandbox argument builder; the egress proxy; the runner against a real git repository with a fake Docker; the worker routes; the dashboard panel in a browser at 1280 and 390 px wide, with real run data; and a real end-to-end run in the sandbox against the example app, where both flows passed and produced screenshots and videos.

Not verified: a live GitHub pull request posting its comment; the allowlist network mode in a container; the Tailscale path (no tailnet was available); and desktop flows against a real GUI application (the desktop check ran on an empty virtual display).

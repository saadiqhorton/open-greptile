# Flowcheck example

A tiny app with two flows, used to test Flowcheck end to end. The app uses only
`node:http`, so it needs no install step.

## Run it locally

From the repository root:

```sh
node examples/flowcheck/app/server.mjs
```

The server listens on `PORT` (default 3000). Check it with:

```sh
curl -i http://localhost:3000/healthz
```

Pages:

| Path | Content |
| --- | --- |
| `/` | Dashboard, with a link to billing |
| `/settings/billing` | Billing page: "Current plan: Free" and an "Upgrade to Pro" button |
| `/healthz` | `ok` (used as the Flowcheck readiness URL) |

Any other path returns 404.

## How the flows map to the app

| Flow | File | Surface | Steps |
| --- | --- | --- | --- |
| Home page loads | `.opengreptile/flows/home-loads.json` | `examples/flowcheck/app/server.mjs` | Open `/`, expect "Dashboard", screenshot `home` |
| Upgrade the free plan to Pro | `.opengreptile/flows/billing-upgrade.json` | `examples/flowcheck/app/server.mjs` | Open `/settings/billing`, click "Upgrade to Pro", expect "Pro plan is active", screenshot `billing-after-upgrade` |

Both flows list `examples/flowcheck/app/server.mjs` as their surface, so a PR that
changes the server selects both flows.

## Point the worker at it

Flowcheck reads its config and flows from the **base** branch, so they must be on
the branch the PR targets:

1. Commit the `examples/flowcheck/.opengreptile/` folder to the base branch (for example `main`).
2. Open a pull request that changes `examples/flowcheck/app/server.mjs`.
3. The worker runs `setup.install` (`true`), then starts the app with
   `node examples/flowcheck/app/server.mjs` from the workspace root, where the repo is
   checked out, waits for `http://localhost:3000/healthz`, and runs the flows in
   Playwright.

Config in `.opengreptile/flowcheck.json`:

- `enabled: true` (the default; `false` turns Flowcheck off for the repository).
- `network: none`, so the sandbox has no outbound network.
- `maxFlows` 5, `maxParallel` 2, `maxAttempts` 2, `timeoutSeconds` 600.
- `env.PORT` is `3000`, which the app reads.

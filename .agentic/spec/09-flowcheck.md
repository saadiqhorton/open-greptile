# 09 — Flowcheck (runtime testing of pull requests)

Status: in progress on branch `feat/flowcheck`. Target: all sections below are built, tested, and documented.

## What Flowcheck does

For a pull request, Flowcheck:

1. **Traces changed lines to affected code.** It builds a code graph of the head commit (imports, calls, renders, routes), then walks reverse dependencies from the PR's changed lines to find affected files, routes and symbols.
2. **Selects flows that cover that code.** Flows are user journeys stored in the repo under `.greptile/flows/*.json`. Each flow lists the source `surfaces` it depends on. Flows whose surfaces match the blast radius are selected. When there are more than `maxFlows`, a model ranks them, with a deterministic fallback.
3. **Runs the flows** in a Docker sandbox built from the PR's head commit. The sandbox runs the repo's `setup.install`, starts `setup.start`, waits for `setup.readyUrl`, runs `seed`, then runs flows in Playwright (browser mode) or Xvfb + xdotool (desktop mode). Each flow keeps screenshots, a video, and captions.
4. **Reports.** A PR comment with a marker (`<!-- open-greptile:flowcheck -->`) summarises the run. Evidence is kept on the worker disk and served to the dashboard. Only counts and status go to Convex.

## Trust and privacy rules (non-negotiable)

- `.greptile/flowcheck.json` and flows that exist on the **base** commit are the only config and flows that run unless a person approves a flow. A PR cannot change its own setup script or limits.
- Flows that exist only on the PR head are **drafts** until a person approves them (approval is keyed by `contentHash`).
- The sandbox gets no host environment. Only the `env` values from config are passed, through an env file (never argv). Tailscale auth keys are named by the config and read from the worker's environment.
- Source, diffs, screenshots, videos, logs and findings never go to Convex. Convex gets counts and status only.
- Flowcheck is part of every review, with no worker switch (owner decision, 2026-12-25). A repository turns it off with `enabled: false`, in the dashboard or in its config file. Its setup is made in the dashboard (Settings → Repository settings → Flowcheck) and saved on the worker; those fields win over `.greptile/flowcheck.json`. The sandbox image is built by the worker when missing, and its status is shown in Settings. Nothing about Flowcheck is set in `.env`.

## Module map (`src/flowcheck/`)

| Module | Responsibility | Status |
| --- | --- | --- |
| `types.ts` | Shared contracts. Read it before touching any Flowcheck module. | done |
| `graph/languages.ts` | WASM tree-sitter parser per extension (`parseSource`). | done |
| `graph/extract.ts` | One file to `FileGraph` (imports, exports, symbols, calls, renders, routes). | agent |
| `graph/build.ts` | Files to `RepoGraph`, with relative import resolution. | agent |
| `graph/blast.ts` | `RepoGraph` + changed lines to `BlastRadius`. | agent |
| `flows/schema.ts` | Validate flow JSON, canonical `flowHash`. | agent |
| `flows/match.ts` | Flows vs `BlastRadius` to ranked `FlowMatch[]`. | agent |
| `flows/draft.ts` | Routes found in code to `DraftFlow[]` (not run until approved). | agent |
| `config.ts` | Validate `.greptile/flowcheck.json` into `FlowcheckConfig`. | agent |
| `store.ts` | SQLite: runs, approvals. | agent |
| `sandbox/docker-args.ts` | Hardened `docker run` argv builder. | agent |
| `sandbox/egress.ts` | Allowlist HTTP/CONNECT proxy for `network: allowlist`. | agent |
| `sandbox/checkout.ts` | Export a commit to a directory with `git archive`. | agent |
| `evidence.ts` | Artifact store with path-safe names and size caps. | agent |
| `concurrency.ts` | Ordered bounded map, timeout helper. | agent |
| `computer.ts` | Desktop step to `xdotool` argv (validated). | agent |
| `agent.ts` | Flow selection (model or fallback) and failure explanation. | agent |
| `publish-summary.ts` | PR comment markdown. | agent |
| `docker/flowcheck/run-flow.mjs` | Container entry: setup, readiness, seed, runs flows, writes results. | agent |
| `docker/flowcheck/steps-browser.mjs` | Playwright step executor. | agent |
| `docker/flowcheck/steps-desktop.mjs` | xdotool step executor. | agent |
| `docker/flowcheck/Dockerfile`, `entrypoint.sh` | Sandbox image. | agent |
| `runner.ts` | Orchestrates one Flowcheck run end to end. | later |
| worker wiring (`jobs.ts`, `main.ts`, routes, comment trigger) | Integration. | later |
| Convex `finish` metadata | Counts only. | later |
| dashboard panel, API client, demo fixtures | UI. | later |
| docs, example config and flows, smoke script | Docs and checks. | later |

## Conventions for every module

- ESM, TypeScript, Node 24. Import local files with a `.ts` extension. Import built-ins with `node:`.
- Validation uses `zod` v4 (`import { z } from "zod"`).
- Tests use Vitest (`import { describe, expect, it } from "vitest"`), colocated as `<module>.test.ts`.
- No new dependencies. Ask the coordinator if one is needed.
- Throw typed errors with short messages. Never put source text, secrets or env values in error messages.
- Keep files small and single-purpose. No narrating comments.

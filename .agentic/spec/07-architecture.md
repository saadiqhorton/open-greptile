# 07 — Architecture

## Observed

### Stack

- Node ≥ 24. The worker runs TypeScript directly with `--experimental-strip-types`, with no build step.
- TypeScript 7, strict.
- npm (`package-lock.json`).
- Convex 1.51 with the `@convex-dev/mcp` component.
- React 19 and Vite 8 for the dashboard.
- Octokit (rest + auth-app), zod 4, jose.
- `node:sqlite` for worker-local storage and the FTS5 index.
- Vitest 5 + convex-test, and Playwright.

### Modules

| Area | Path | Role |
| --- | --- | --- |
| Worker | `src/worker/` | `main.ts` (HTTP server, `/api/*` for the dashboard, serves `dist/`), `webhook.ts` (HMAC, event filtering, enqueue), `jobs.ts` (claim/renew/finish loop), `github.ts`, `remote.ts` (Convex `/worker/*` client), `store.ts` (SQLite: reviews, settings, knowledge), `config.ts`, `cli.ts`, `mcp.ts` (worker-side MCP), `demo.ts` (fixtures) |
| Review engine | `src/review/` | `git.ts` (snapshots), `context.ts` (FTS5 `source_chunks`, `searchTerms`), `providers.ts` (Ollama/OpenAI/Anthropic), `subscription-agents.ts` (Codex/Claude CLIs), `policy.ts` (validating findings) |
| Dashboard | `src/dashboard/` | `main.tsx` (mount only), `App.tsx` (shell, no router), `components/` (one file per component, since T06), `format.ts`, `api.ts`, `styles.css`; Playwright spec `dashboard.browser.ts` |
| Convex | `convex/` | `schema.ts` (`pullRequests`, `reviewJobs`), `jobs.ts` (enqueue/claim/renew/finish/history/rerun/published, all internal), `http.ts` (bearer `WORKER_TOKEN` routes, 4 KB body cap), `httpSecurity.ts`, `mcp.ts`, `mcpConsent.ts`, `reviewStatus.ts` |

### Boundaries

- Dashboard → worker `/api/*` → Convex HTTP `/worker/<route>` → internal functions. The UI never calls Convex directly, and there is no Convex React client.
- Convex stores metadata only, and errors are a fixed list of 13 codes. Do not add source, diff or finding text to Convex.
- Leases last 90 s; retries back off exponentially; a job fails after 5 attempts. There are no crons: expired leases are reclaimed inside `claim`.

### Commands

| Purpose | Command |
| --- | --- |
| Typecheck | `npm run check` (`tsc --noEmit`) |
| Unit tests | `npm test` (`vitest run`, default config) |
| Build dashboard | `npm run build` |
| Browser tests | `npm run test:browser` (Playwright; starts `demo:free` on 4317) |
| Demo | `npm run demo:free` |
| Worker | `npm start` |
| Dashboard dev | `npm run dev:dashboard` (4310, proxies `/api` to 4311) |
| Convex dev | `npm run convex:dev` |
| Lint / format | none configured |

Deploy uses Docker: the two-stage `Dockerfile` plus `compose.yaml`, which binds `127.0.0.1:4311` and mounts the GitHub App key as a secret. CI (`.github/workflows/ci.yml`, added in T01) runs check, test, build and test:browser on push and PR.

### Worker indexes (T09)

- One index file per repository for keywords (`DATA_DIR/index/<owner>.<repo>.sqlite`, FTS5) and one for vectors (`<owner>.<repo>.semantic.sqlite`), and every row belongs to a snapshot. A snapshot key is the resolved head commit (`snapshotKey(head)` in `src/review/context.ts`), so two heads of one repository never share rows; the review policy only filters which files of that commit are indexed. Eight snapshots are retained per file, pruned by a monotone use counter; an evicted snapshot is re-synced by its next request.
- Review rebuilds a snapshot with the three-minute embedding budget (`jobs.ts`), and PR chat and the code tour rebuild theirs with a 20-second budget before answering (`CHAT_INDEX_BUDGET_MS` in `chat.ts`), so a question keeps semantic context after an eviction instead of silently falling back to keyword search.
- Both schemas are versioned by inspection: an index file written before T09 (tables without a `snapshot`/`oid` column) is dropped and rebuilt, because an index is a cache.
- Semantic vectors are content-addressed by `(path, blob oid)` and shared by every retained snapshot, so a new head of a pull request embeds only what it changed. `snapshot_files` records which files belong to which snapshot and is what a search joins through.
- Both files run in WAL journal mode with `busy_timeout = 5000`, because review, chat and tour read them at the same time.
- `SemanticIndex.update` treats `budgetMs` as a hard deadline: it cancels the embedding requests in flight (one request may otherwise take two minutes) and returns `incomplete` with the groups already committed. A snapshot is registered in `snapshot_meta` before any progress is written, so a build that fails half way is still evictable and cannot grow the file without limit.
- Interfaces that changed in T09: `new SourceIndex(path, snapshot)`, `new SemanticIndex(path, embedder, snapshot)`, `indexSnapshot({ ..., snapshot })`, `searchSemantic(indexPath, embedder, query, k, { snapshot, ... })`, and on the worker `semanticRetriever(owner, repo, snapshot)`, `updateSemanticIndex(owner, repo, snapshot, { signal, embedder, budgetMs })` plus the `snapshotKey` re-export. `retrieveContext`, `RetrievalRequest` and `SemanticSearch` are unchanged.

## Intended (approved 2026-11-29)

- CI runs `check`, `test`, `build` and `test:browser` on every push and PR.
- Semantic retrieval lives in `src/review/` next to `context.ts` and keeps its data in the worker's data dir. It uses the configured local or remote embedding provider and falls back to FTS5 when none is configured.
- Index rows are scoped to a snapshot (T09), so concurrent heads of one repository cannot serve each other's snippets. Retention is bounded per index file.

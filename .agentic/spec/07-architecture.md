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
| Worker | `src/worker/` | `main.ts` (HTTP server, `/api/*` for the dashboard, `/badge/*`, serves `dist/`), `webhook.ts` (HMAC, event filtering, enqueue, PR facts), `jobs.ts` (claim/renew/finish loop, preflight), `github.ts` (publish, review check run), `badge.ts` (SVG and cache), `timings.ts` (stage timings and percentiles), `remote.ts` (Convex `/worker/*` client), `store.ts` (SQLite: reviews, settings, knowledge, timings, PR facts), `config.ts`, `cli.ts`, `mcp.ts` (worker-side MCP), `demo.ts` (fixtures) |
| Review engine | `src/review/` | `git.ts` (snapshots), `context.ts` (FTS5 `source_chunks`, `searchTerms`), `providers.ts` (Ollama/OpenAI/Anthropic), `subscription-agents.ts` (Codex/Claude CLIs), `policy.ts` (config, filters, finding validation), `filters.ts` (per-PR skip rules), `severity.ts` (P0/P1/P2 and migration), `summary.ts` (GitHub body, suggestions, description block, diagram safety), `preview.ts` (rule tester) |
| Dashboard | `src/dashboard/` | `main.tsx` (mount only), `App.tsx` (shell, no router), `components/` (one file per component, since T06), `format.ts`, `api.ts`, `styles.css`; Playwright spec `dashboard.browser.ts` |
| Convex | `convex/` | `schema.ts` (`pullRequests`, `reviewJobs`), `jobs.ts` (enqueue/claim/renew/finish/history/rerun/published, all internal), `http.ts` (bearer `WORKER_TOKEN` routes, 4 KB body cap), `httpSecurity.ts`, `mcp.ts`, `mcpConsent.ts`, `reviewStatus.ts` |

### Boundaries

- Dashboard → worker `/api/*` → Convex HTTP `/worker/<route>` → internal functions. The UI never calls Convex directly, and there is no Convex React client.
- Convex stores metadata only, and errors are a fixed list of 13 codes. Do not add source, diff or finding text to Convex.
- The reviewed diff is worker data (P1-01). `runReview` keeps the patches it already read as a capped `ReviewDiff` (60 files / 400 KB, secret paths filtered) on `ReviewResult.diff`, which `jobs.ts` stores in the worker's `reviews` row; `GET /api/reviews/:id/files` serves it and `GET /api/reviews/:id` omits it. Convex never sees a hunk: `finish` still carries counts and severity counts only.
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
- Both schemas are versioned by inspection: an index file written before T09 (tables without a `snapshot`/`oid` column) or before T11 (a vector cache keyed with `path`) is dropped and rebuilt, because an index is a cache. A change to chunking is a `CHUNKER_VERSION` bump instead, which clears the stored vectors.
- Semantic vectors are content-addressed by blob oid and shared by every path and every retained snapshot, so a new head of a pull request embeds only what it changed, two files with the same content share one vector set, and a pure rename moves the membership row without calling the provider (T11). `snapshot_files` records which files belong to which snapshot, is what a search joins through, and supplies the path a hit is reported under. `semantic_chunks` is keyed by `(oid, piece)`; `piece` is the chunk's ordinal in the blob, because several pieces of one minified line start on the same line number.
- The embedded text is the chunk content alone, without the path, so a vector stays valid when the file moves. `CHUNKER_VERSION` in `semantic.ts` is part of the index identity: bumping it re-embeds everything.
- A line window over the 3,000-character chunk cap is split by `splitChunkText` instead of truncated. A piece ends on a line break that keeps at least half the budget, a longer single line is cut at the cap, and a hard cut never separates a surrogate pair. Each piece keeps the line number it starts on (T11).
- Secret-looking paths are filtered by `sourceAllowed` in `context.ts`, before either index selects a file: `.env*`, `secrets*`, `credentials*`, `service-account*.json`, `id_rsa`/`id_ed25519`, `.npmrc`, `.pypirc`, `.netrc`, and `*.pem`/`*.key`/`*.p12`/`*.pfx`/`*.keystore`. The same filter guards retrieved snippets and finding paths.
- `cleartextEmbeddingHost` in `semantic.ts` reports a key that would be sent over cleartext `http://` to a host other than loopback. `configuredEmbedder` warns once per host, and `main.ts` reads the embedding settings at startup so the warning appears before the first review.
- Both files run in WAL journal mode with `busy_timeout = 5000`, because review, chat and tour read them at the same time.
- `SemanticIndex.update` treats `budgetMs` as a hard deadline: it cancels the embedding requests in flight (one request may otherwise take two minutes) and returns `incomplete` with the groups already committed. A snapshot is registered in `snapshot_meta` before any progress is written, so a build that fails half way is still evictable and cannot grow the file without limit.
- Interfaces that changed in T09: `new SourceIndex(path, snapshot)`, `new SemanticIndex(path, embedder, snapshot)`, `indexSnapshot({ ..., snapshot })`, `searchSemantic(indexPath, embedder, query, k, { snapshot, ... })`, and on the worker `semanticRetriever(owner, repo, snapshot)`, `updateSemanticIndex(owner, repo, snapshot, { signal, embedder, budgetMs })` plus the `snapshotKey` re-export. `retrieveContext`, `RetrievalRequest` and `SemanticSearch` are unchanged. T11 exported `splitChunkText(text, limit)` and `cleartextEmbeddingHost(provider)` from `src/review/semantic.ts` and left the rest of the surface alone.

### GitHub review output (P1-05 to P1-10)

- Severity is `P0`/`P1`/`P2` in the model schema, stored reviews, dashboard badges, inline comments and the badge. `normalizeSeverity` and `migrateReviewSeverities` in `src/review/severity.ts` map the pre-change `critical`/`high`/`medium`/`low` labels on read (`store.loadReview` calls the migration). Convex `severityCounts` accepts both shapes and normalizes to `p0`/`p1`/`p2` on read and write.
- `src/review/summary.ts` renders the published body. The text, findings table, confidence and diagram sections can each be disabled or collapsed from `summary.<section>` in `.opengreptile/config.json`; `summary.target` is `review`, `description` or `both`; `summary.badge` embeds the badge. `ReviewPolicy.summary(paths)` cascades from the repository root to the nearest config that applies to a changed file. The effective settings are stored on the review, so publishing and rerunning use the policy revision the review read.
- An inline suggestion becomes a GitHub ```suggestion block only for a single-line suggestion on an added RIGHT line that is in the patch. A multi-line suggestion, a deletion or an outside-diff finding keeps plain text.
- The PR description block is wrapped in `<!-- open-greptile:summary:start/end -->`. `mergeDescription` replaces the block and keeps every human line outside it, so a repeated review updates in place.
- Diagram source is accepted as `sequenceDiagram`, `flowchart` or `graph`. `diagramBlock` refuses a directive (`%%{`), a click handler, HTML or a fence break, and renders a source over 4,000 characters as text. The dashboard keeps its own 4,000-character cap and Mermaid fallback.
- `GET /badge/<owner>/<repo>/<pr>.svg` is public and unauthenticated. It returns a shields-style SVG built only from the verdict, the finding count and the highest P-level, with a 60-second cache and an ETag. `PUBLIC_URL` supplies the origin used in embeds and the host allowed through the dashboard host check. There is no source, path or title in the badge.

### Review automation (P2-01 to P2-06)

- **Stage timings (P2-01).** Every completed review records fetch, index, model and publish milliseconds in the worker's `timings` table (`src/worker/timings.ts`). The engine reports index and model through a callback, so the worker resets the stage boundary before publication and stores a wall-clock total; the stages never overlap and the total is not a double-counted sum. `GET /api/stats` reports nearest-rank p50 and p95 per stage plus the total over the newest 200 reviews, and a review over `slowReviewMs` (180 s) logs one warning naming the pull request and its stages. Timings never reach Convex, and a row carries no path, diff or finding. `stageTimer(now)` accepts a clock so the boundary reset is a deterministic test.

The GitHub App needs Checks read/write to publish the review check run; the README says so, and a permission error is logged without failing the review.
- **Review check run (P2-02).** Publishing creates or updates one check run named `OpenGreptile` for the head commit, and a clean automatic review gets one too. The conclusion follows the verdict: `success` for clean, `failure` for findings, `neutral` for an incomplete review. A rerun updates the run it already has (the newest id for that name and head), and when a stale job finds a newer head it closes the older head's run as neutral and superseded. The output carries the finding count and the highest P-level only, never a path or source line. A checks-API failure is logged and never fails a publication that already succeeded.
- **Per-PR filters (P2-03).** `.opengreptile/config.json` accepts `filters.{labels,authors,baseBranches,title,description}`. Patterns are gitignore-style (`*`, `?`, a leading `!` re-includes, the last matching pattern in a field decides) and a match means "do not review". Filters are pull-request level, so only the repository-root config decides them. The decision is made in `reviewPreflight` from the base-commit policy and the pull-request facts `fetchRepository` reads from the live pull (labels, author, base branch, title, description, draft), before any index or model work, so a removed label or an edited title applies to the next review or rerun without waiting for a new webhook. The job finishes with the `filtered` status, the matched rule is stored on the worker, and `GET /api/history` merges it in so the inbox row says `reason: label: wip`. Convex learns only the outcome.
- **Draft opt-in (P2-04).** A draft pull request is enqueued with the `draft` flag instead of being dropped at intake (Convex keeps the flag as metadata; the review itself reads the live pull). The preflight treats a pull request as a draft when the live pull says so, and when the live pull does not report the field it falls back to the flag the intake recorded, so a draft is never reviewed without the opt-in by accident; a promotion to ready is therefore reviewed without it. `reviewDrafts: true` in the root config reviews it; otherwise the preflight finishes it as `filtered` with the reason `draft`, without a model call, a check run or a comment. `ready_for_review` re-queues the same row (generation + 1) instead of creating a second job, and a promotion that lands while the draft preflight runs leaves the job queued. A published draft review is always a `COMMENT` review: the publisher never approves or requests changes.
- **Comment types and nitpicks (P2-05).** `commentTypes` (a subset of `logic`, `syntax`, `style`) and `nitpickLevel` (`off`, `low`, `high`; 0, 1 or unlimited nitpicks) cascade from the root to the nearest config. They are applied in `verifyResult` **after** the source-line and severity checks, so a disabled type never reaches the stored review, the dashboard or the published body, and a citation that fails validation is still reported as unverified rather than hidden by a comment setting. The model schema gained `category` and `nitpick`.
- **Rule tester before the first review.** `POST /api/policy/preview` reads the policy from the head of the newest reviewed job, and when the repository has never been reviewed it fetches the default branch head into the worker's bare clone and reads the config there (`src/worker/policy-source.ts`). A failure answers `409 preview_unavailable` with a worker-side `reason`, so the dashboard can say why instead of asking the user to review a pull request first.
- **Rule severity (P2-06).** A structured rule's `low`/`medium`/`high` now filters findings: `ReviewPolicy.minimumSeverity(path)` takes the strictest of the strictness setting and every rule whose scope covers the path, mapping the rule label through `severity.ts` (`high` → P1, `medium`/`low` → P2). The label is still prefixed into the prompt. `POST /api/policy/preview` runs `src/review/preview.ts` over a sample diff and returns the changed files, the rules in force, the minimum severity per file, the comment settings, and one verdict per severity × type sample plus the rendered GitHub comment that would be posted. The dashboard's Settings page exposes it as the rule tester.

### First run (doctor and diagnostics)

- **`npm run doctor` (preflight).** `src/worker/doctor.ts` runs `src/worker/doctor-checks.ts` against the real environment after `.env` is filled: the configuration (including `ANTHROPIC_MODEL`, which the worker requires even though the README calls it optional), the private key (exists, is a PEM RSA key, and this uid can read it — the Docker `node` uid trap), the App end to end (sign a JWT, exchange it for an installation token, read the installation account, then use the token), `GITHUB_BOT_LOGIN` against the App slug, the webhook secret, the Convex deployment on `/worker/history` and the shared `WORKER_TOKEN`, a real model call over a tiny fixture diff, `DATA_DIR`, the dashboard port and `dist/`. Each line says pass or fail and the exact fix, nothing printed is a secret, and the exit code is non-zero when any check fails. The checks take injectable dependencies, so each one is tested against a fake.
- **Failures name themselves.** `WorkerError` and `ReviewEngineError` carry an optional `detail` (the provider's or API's own message, the field that failed validation) that is never a credential: everything logged or stored goes through `redact` (`src/worker/redact.ts`). `processJob` tracks the review stage and logs one line per failed attempt: the stage, the code, the detail and whether the coordinator will retry. A rejected installation, an unreadable key and a schema-invalid model response are not retried; a 5xx or a network error is. The specific reason is stored on the worker and merged into `GET /api/history` as `failureReason`, so the dashboard shows it next to the fixed code. A model response that fails validation is re-asked once with the validation errors and the failing field before it becomes `provider_invalid_response`. `MODEL_PROVIDER` with an unknown value is a plain configuration error naming the valid values (`parseProviderName` in `src/worker/config-schema.ts`), not a raw ZodError at import.

## Intended (approved 2026-11-29)

- CI runs `check`, `test`, `build` and `test:browser` on every push and PR.
- Semantic retrieval lives in `src/review/` next to `context.ts` and keeps its data in the worker's data dir. It uses the configured local or remote embedding provider and falls back to FTS5 when none is configured.
- Index rows are scoped to a snapshot (T09), so concurrent heads of one repository cannot serve each other's snippets. Retention is bounded per index file.
- Embedding work follows content, not paths: a pure rename reuses the vectors it already has, and no chunk of a file is dropped for being long (T11).

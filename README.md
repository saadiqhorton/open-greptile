# Open Greptile

Open-source GitHub pull request review for an individual or a team. An always-on worker reads the diff and related files, checks model findings against real source lines, and publishes actionable findings to GitHub. The project is licensed under MIT.

Convex coordinates jobs and keeps operational metadata. The worker owns Git snapshots, its SQLite search index, prompts, full findings, model credentials, and maintainer notes. Cloud inference, when enabled for a repository, sends review context directly from the worker to the chosen provider.

The GitHub webhook is received and verified by the worker. It sends Convex only validated job metadata, never the raw delivery, diff hunks, source, or comment text.

## Try the dashboard

Install Node.js 24+, Git, and dependencies. The demo uses fixture reviews and local state. It needs no credentials, Convex deployment, or model.

```sh
npm ci
npm run demo:free
```

Open `http://127.0.0.1:4311` to browse findings, copy editor prompts, change repo settings, and try preview publishing.

## Connect GitHub and Convex

1. Create and deploy your own Convex project with `npx convex dev` for development or `npx convex deploy` for an always-on cloud deployment. Use its HTTP actions URL, which ends in `.convex.site`, as the worker's `CONVEX_SITE_URL`.
2. Create a GitHub App in your account or organization. Grant Contents read and Pull requests read/write. Checks read enables CI evidence, and Checks read/write lets the worker publish the review status check (P2-02): without it the check is skipped with a warning and the review still posts. An existing installation has to accept the new permission after you save it. Subscribe to Pull request and Pull request review comment events. Install the app only on the repositories you want reviewed and download its private key.
3. Set the App webhook URL to `https://YOUR_WORKER_HOST/github/webhook`. Configure the same `GITHUB_WEBHOOK_SECRET` in the GitHub App and worker environment. Set `GITHUB_INSTALLATION_ID` and `WORKER_TOKEN` on Convex and the same worker token on the worker. Generate the webhook secret and worker token independently using `openssl rand -hex 32`.
4. Copy `.env.example` to `.env`. Set the Convex URL, GitHub App ID, installation ID, private key path, and exact app bot login (such as `my-reviewer[bot]`). The bot login lets the worker identify its own earlier reviews and reconcile an uncertain publication. Choose a model provider.
5. Start the worker with `npm run build && npm start`, or the Docker Compose instructions below. Open a ready-for-review PR in an installed repository. Inspect it in the dashboard and publish a preview review, or enable automatic publishing after the first review checks out.

For a headless host, use an SSH tunnel for the private dashboard.

```sh
ssh -L 4311:127.0.0.1:4311 your-worker-host
```

## Run continuously

Run `docker compose up -d --build` on your always-on host. The Compose image includes the Codex and Claude Code CLIs. Sign in once from an interactive terminal with `docker compose exec -it worker codex login --device-auth` or `docker compose exec -it worker claude auth login`. Compose keeps each CLI home in a private Docker volume across restarts. The deployment binds the dashboard to the host loopback interface and persists worker data in a Docker volume. Keep the private key readable by the container's `node` user. When using Ollama outside the container, configure `OLLAMA_URL` to a private endpoint reachable from the worker. An API provider works on a machine without a GPU.

Use the local dashboard through an SSH tunnel or place it behind your own authenticated reverse proxy. For proxy hosting, preserve the public Host header, set `DASHBOARD_ALLOWED_HOSTS` to that host, and enable `DASHBOARD_HTTPS_PROXY=true` when the proxy serves HTTPS.

Expose `/github/webhook` through a tunnel or reverse proxy so GitHub can reach the worker. That route validates GitHub's HMAC signature before processing the event. Keep the dashboard itself private.

## Inference and integrations

- **Ollama** is the default. Run `ollama pull qwen2.5-coder:7b` or set `OLLAMA_MODEL` to a model available on the worker.
- **OpenAI API** uses `OPENAI_API_KEY` and an optional `OPENAI_MODEL`.
- **Anthropic API** uses `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL`.
- **Codex CLI** runs the actual Codex review agent. Sign into Codex on the always-on host with `codex login`. It supports the ChatGPT subscription session already configured for the CLI or your API key. The worker launches an ephemeral, read-only Codex session with structured output. Set `CODEX_REVIEW_MODEL` to override its model.
- **Claude Code** runs the native CLI review agent with your existing Anthropic sign-in. Sign in on the always-on host with `claude auth login`. The worker uses print mode with tools disabled and validates its structured output. Set `CLAUDE_REVIEW_MODEL` to override the model. Anthropic says end users may run the unmodified Claude Code binary with their own subscription, and forbids third-party SDKs from collecting or routing subscription credentials.
- **Local CLI** reviews committed branch changes using the same engine. Run `npm run review -- --base main`. Add `--json` for structured output or `--agent` for an editor handoff.

The worker reads trusted rules from the base revision. Place project instructions in `AGENTS.md` or `.greptile/rules.md`. See the dashboard for locally editable maintainer notes. Set `REVIEW_EXTRAS=true` to request diagrams and draft tests. Use `REVIEW_RELATED_REPOS_JSON` to map a GitHub repository to explicitly selected local related checkouts on the worker machine. The example env file shows the expected format.

### Review output on GitHub

Findings use `P0`, `P1` and `P2` everywhere: the model schema, stored reviews, the dashboard, inline comments and the badge. `P0` is a critical regression, `P1` is a likely user-visible regression and `P2` is a smaller but real defect. Reviews stored before the change (`critical`/`high`/`medium`/`low`) are mapped on read: `critical` → `P0`, `high` → `P1`, and both `medium` and `low` → `P2`.

A suggestion is posted as a one-click GitHub suggestion block only when the model marks it as a literal replacement (`suggestionIsReplacement`), it is a single line, the finding anchors to an added line on the right side of the diff, and that line is in the patch. A plain-text remediation, a multi-line suggestion, a deletion, an outside-diff finding, or a review stored before this flag existed keeps a plain **Suggested fix** paragraph. The replacement's leading indentation is preserved, because GitHub applies it as source.

The review body is configurable from the base revision's `.greptile/config.json`. Every section takes a boolean (`true`/`false`) or an object with `enabled` and `collapsed`:

```json
{
  "summary": {
    "text": { "enabled": true, "collapsed": false },
    "findings": { "enabled": true, "collapsed": true },
    "confidence": true,
    "diagram": { "enabled": true, "collapsed": true },
    "badge": false,
    "target": "review"
  }
}
```

- `text` is the model's summary, `findings` is the findings table, `confidence` is the score out of five, and `diagram` is the Mermaid sequence diagram (a flowchart is also accepted). The diagram section is collapsed by default; the others are open.
- A `collapsed` section still renders, inside a GitHub `<details>` block.
- `target` is `review` (default), `description` or `both`. A top-level `summaryTarget` is accepted too, matching the roadmap's name, and `summary.target` wins when both are present. `description` writes the summary into the PR description, between `<!-- open-greptile:summary:start -->` and `<!-- open-greptile:summary:end -->` markers. Human-written text outside the markers is preserved, and a later review replaces the block instead of appending another one. Inline finding comments are always posted as a review.
- `badge: true` embeds the badge image when `PUBLIC_URL` is set to the worker's public origin, for example `https://reviews.example.com`. Set `DASHBOARD_ALLOWED_HOSTS` to that host as well, so the badge request passes the host check. `GET /badge/<owner>/<repo>/<pr>.svg` returns a shields-style SVG with the verdict, the finding count and the highest P-level. It is cached for a minute and contains no path, title or source text, so it is safe to serve unauthenticated.
- Settings cascade from the repository root to the nearest `.greptile/config.json` that applies to a changed file, like ignore patterns and rules. Changes take effect on the next review.

In automatic mode, a repository collaborator can reply to a bot-authored inline comment and mention the bot to ask a follow-up. The worker uses the question, existing finding, and nearby diff context. GitHub reactions on previous findings inform subsequent review prompts for that repository.

### Semantic index (optional)

Set `EMBEDDING_PROVIDER` to build a semantic index of each reviewed repository on the worker. Leave it unset (or set it to `none`) to keep keyword search (SQLite FTS5) as the only retrieval; nothing else changes.

- `EMBEDDING_PROVIDER=ollama` calls `<base URL>/api/embed`. The model defaults to `nomic-embed-text` (run `ollama pull nomic-embed-text`). The base URL is `EMBEDDING_BASE_URL`, else `OLLAMA_URL`, else `http://127.0.0.1:11434`. If `EMBEDDING_API_KEY` is set it is sent as `Authorization: Bearer`, which is what Ollama Cloud (`EMBEDDING_BASE_URL=https://ollama.com`) expects. Embeddings through Ollama Cloud are untested: check that your account serves the embedding model you choose. With a key set, the base URL must be https or loopback: a cleartext `http://` URL on any other host prints a warning at startup, because the key is readable on the network path.
- `EMBEDDING_PROVIDER=openai` calls `<base URL>/embeddings`. The model defaults to `text-embedding-3-small`. The key is `EMBEDDING_API_KEY`, else `OPENAI_API_KEY`; the base URL is `EMBEDDING_BASE_URL`, else `OPENAI_BASE_URL`, else the OpenAI API.
- `EMBEDDING_MODEL` overrides the model. Changing the provider or model re-embeds the repository on the next review.

The index lives in `DATA_DIR/index/<owner>.<repo>.semantic.sqlite`: source chunks and Float32 vectors, cached by each file's Git blob oid rather than by its path, so later reviews embed only new or changed content, a renamed file reuses its vectors, and deleted files drop out. A window of source over the 3,000-character chunk cap, including a single minified line, is split into several chunks instead of being truncated, and every chunk keeps the line number it starts on. Each review spends at most three minutes embedding and continues on the next one. Source chunks go only to the embedding endpoint you configure; nothing from the index is sent to Convex. If the provider fails, the worker logs a warning and the review continues with keyword search.

Secret-looking paths are never indexed or retrieved, by either index: `.env*`, `secrets*`, `credentials*`, `service-account*.json` (a Google Cloud service account key), `id_rsa`/`id_ed25519`, `.npmrc`, `.pypirc`, `.netrc`, and `*.pem`, `*.key`, `*.p12`, `*.pfx` and `*.keystore`.

Both indexes (the semantic one and the keyword FTS5 file next to it, `<owner>.<repo>.sqlite`) keep one row set per snapshot, keyed by the head commit. Review, PR chat and the code tour each sync and read their own snapshot, so two pull requests of one repository never see each other's source. Eight snapshots are kept per repository. Vectors are cached per file content, so a new head embeds only what it changed and a pure rename costs no embedding call. A snapshot that falls out of the window is rebuilt on its next request; a review rebuilds it with the three-minute budget, while a chat question or a tour rebuilds it with a 20-second budget and continues on the next request if that is not enough. The files use SQLite's WAL journal mode, because chat and the tour read them while a review writes.

Review context, dashboard PR chat and the code tour share one retriever. It always runs keyword search; with a provider configured it also runs a semantic search (built from the diff and changed symbols for reviews and the tour, from the question for chat) and merges the two lists with reciprocal rank fusion. A semantic hit that overlaps a keyword hit in the same file counts once, and files already in the diff are skipped. The merged list stays within the same snippet and character budget as keyword search alone, and without a provider the review context is exactly the keyword result. PR chat and the tour also get repository source from this retriever, read from the worker-local indexes.

## Connect an editor with MCP

An optional MCP interface is separate from review inference. It gives connected coding agents read access to review status and GitHub links.

## Verify

```sh
npm run check
npm test
npm run build
npm run test:browser
```

The browser suite uses Chromium. Install it with `npx playwright install chromium`.

CI (`.github/workflows/ci.yml`) runs the same four commands on Node 24 for every push and pull request. It needs no secrets: the browser tests run against demo mode.

To smoke-test the Docker deployment, run `npm run test:docker` (needs Docker with Compose 2.24 or newer). It builds the image from `compose.yaml`, starts the worker in demo mode with a throwaway dummy key at the `/run/secrets/github_app_key` secret path, and confirms that the dashboard answers on `127.0.0.1:4311`, that the container runs as `node`, and that the worker config reads the key from the secret path. It uses its own compose project and volumes and removes them on exit, so stop any worker already bound to port 4311 first. A separate `docker-smoke` CI job runs the same script.

### Deployment checks

`npm test` runs the four deployment checks in `src/worker/deployment.test.ts`. Each check sends a signed webhook through the real worker intake, the Convex HTTP routes and job queue (in-process via `convex-test`), the worker job loop and the review engine. The repository is a local git fixture and the model is a fake Ollama server, so only GitHub is stubbed.

- **Contract change with an unchanged caller.** The unchanged caller is retrieved into the model context, its finding is published once, and Convex stores only counts.
- **Clean PR.** The job completes with zero findings and nothing is published.
- **Duplicate webhook delivery.** Delivering the same event twice, and again after the review finishes, gives one job, one review run and one publication.
- **Lease recovery after a restart.** The job is reclaimed after its 90 s lease expires. A late run under the old lease can't publish or finish the job, and the job completes once.

These checks can't cover the real GitHub App, the network path from the webhook to the worker, or a real model. After you deploy, run them by hand once:

1. Open a ready-for-review PR that changes a function's return type while a caller in an unchanged file still uses the old type. The review should flag the change inline on the changed line.
2. Open a PR that only adds a comment. The job should complete in the dashboard with 0 findings, and no review should be posted (in automatic mode).
3. In the GitHub App's **Advanced** settings, redeliver the `pull_request` event for the first PR. The dashboard should still show one job for that head, and the PR should have only one Open Greptile review.
4. Push a new commit, stop the worker (`docker compose stop worker` or Ctrl-C) once the dashboard shows the job as running, wait at least 90 seconds, then start it again. The job should complete with 2 attempts and one published review.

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
2. Create a GitHub App in your account or organization. Grant Contents read and Pull requests read/write. Checks read enables CI evidence. Subscribe to Pull request and Pull request review comment events. Install the app only on the repositories you want reviewed and download its private key.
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

In automatic mode, a repository collaborator can reply to a bot-authored inline comment and mention the bot to ask a follow-up. The worker uses the question, existing finding, and nearby diff context. GitHub reactions on previous findings inform subsequent review prompts for that repository.

### Semantic index (optional)

Set `EMBEDDING_PROVIDER` to build a semantic index of each reviewed repository on the worker. Leave it unset (or set it to `none`) to keep keyword search (SQLite FTS5) as the only retrieval; nothing else changes.

- `EMBEDDING_PROVIDER=ollama` calls `<base URL>/api/embed`. The model defaults to `nomic-embed-text` (run `ollama pull nomic-embed-text`). The base URL is `EMBEDDING_BASE_URL`, else `OLLAMA_URL`, else `http://127.0.0.1:11434`. If `EMBEDDING_API_KEY` is set it is sent as `Authorization: Bearer`, which is what Ollama Cloud (`EMBEDDING_BASE_URL=https://ollama.com`) expects. Embeddings through Ollama Cloud are untested: check that your account serves the embedding model you choose.
- `EMBEDDING_PROVIDER=openai` calls `<base URL>/embeddings`. The model defaults to `text-embedding-3-small`. The key is `EMBEDDING_API_KEY`, else `OPENAI_API_KEY`; the base URL is `EMBEDDING_BASE_URL`, else `OPENAI_BASE_URL`, else the OpenAI API.
- `EMBEDDING_MODEL` overrides the model. Changing the provider or model re-embeds the repository on the next review.

The index lives in `DATA_DIR/index/<owner>.<repo>.semantic.sqlite`: source chunks, Float32 vectors and each file's Git blob hash, so later reviews embed only new or changed files and drop deleted ones. Each review spends at most three minutes embedding and continues on the next one. Source chunks go only to the embedding endpoint you configure; nothing from the index is sent to Convex. If the provider fails, the worker logs a warning and the review continues with keyword search. The index is built today but not yet used in review context or PR chat.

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

For deployment verification, open a PR that changes a contract consumed by an unchanged caller, then open a clean PR. Confirm that only actionable findings appear inline, a duplicate event does not publish twice, and a worker restart can recover an expired job lease.

# OpenGreptile

OpenGreptile is free and open source under the MIT license. It has no product billing: no subscriptions, credits, seats, invoices, checkout, or paid-feature gates. Review depth, workload, concurrency, and flow settings control what the software does; they are not monetization tiers. Self-hosting is free of OpenGreptile charges, but hosting and upstream model providers may charge independently. Do not assume third-party inference is free.

An always-on worker reads the diff and related files, checks model findings against real source lines, and publishes actionable findings to GitHub.

Convex coordinates jobs and keeps operational metadata. The worker owns Git snapshots, its SQLite search index, prompts, full findings, model credentials, and maintainer notes. Cloud inference, when enabled for a repository, sends review context directly from the worker to the chosen provider.

The GitHub webhook is received and verified by the worker. It sends Convex only validated job metadata, never the raw delivery, diff hunks, source, or comment text.

## Try the dashboard

Both ways of seeing the dashboard need no credentials, no Convex deployment, and no model.

### On your machine

Install Node.js 22 or newer (CI and the Docker image use 24), Git, and dependencies. The demo uses fixture reviews and local state.

```sh
npm ci
npm run demo:free
```

Open `http://127.0.0.1:4311` to browse findings, copy editor prompts, change repo settings, and try preview publishing. The dashboard says **Demo mode** and writes `.data/demo` in the checkout.

Node 22 works. `npm ci` on it prints an `EBADENGINE` warning because `engines` asks for 24, and nothing fails. `npm run demo:free` builds `dist` first; `npm start` does not (see [First-run traps](#first-run-traps)).

`DASHBOARD_PORT` moves the dashboard port (default `4311`, so `DASHBOARD_PORT=4312 npm start` runs a second worker) and `DASHBOARD_HOST` the bind address (default `127.0.0.1`). For an isolated local run, `DASHBOARD_PORT=0` asks the OS to allocate an available port; the startup message reports the actual port and the loopback host checks use it. This avoids reserving and releasing a port before a child worker binds it.

### In Docker

`docker compose up -d --build` needs no `.env`, no GitHub App key, and no Convex deployment: it starts the same demo worker and serves the same fixtures on `127.0.0.1:4311`. The image build dominates (several minutes cold, because it installs the Codex and Claude Code CLIs); the dashboard answers a second or two after it finishes.

```sh
docker compose up -d --build
docker compose down
```

`compose.yaml` *is* that demo run: its command is fixed to `--demo`, so it stays demo even if a `.env` is present. The live worker is the override in [Run continuously](#run-continuously).

### Watch autonomous development progress

```sh
node scripts/progress/server.mjs --port 4323
```

Open `http://127.0.0.1:4323/`. This read-only local artifact shows the orchestrator's reported agents, checks, blockers and events from `.data/parity-progress/runtime.json`, alongside the actual rows in `.agentic/spec/parity-matrix.md`. File changes stream to the page without a reload. It does not launch workers, inspect their credentials, or control the review service. Missing, stale or invalid progress data is shown explicitly; a finished worker is not a claim that its changes passed verification.

**Visual proofs** sit near the top of the same page. Eight fixed artifacts include the configuration, environments and flows tabs at 375 px or 1440 px, settings at 1440 px, the run viewer, a short deterministic-fixture recording, an actual configured-model recording, and the isolated-egress browser screenshot. The manifest at `GET /api/proofs` lists them; each entry names an id served by `GET /evidence/<id>`, so an image opens full-size when clicked and recordings play with the browser's own controls.

The set is a hand-curated allowlist, not a scan: those eight ids are the only names either route answers, so a path such as `/evidence/../runtime.json`, a directory listing, or any other repository file is a `404`. The server refuses a symlink, a non-regular file, or a file over 8 MiB and reports it in the manifest as unavailable instead of serving it. The manifest carries the type, size, capture time and a plain-language status per entry; it never contains a filesystem path. When a capture is missing, that tile says so plainly, and the rest of the page keeps working — the gallery is fetched independently of the progress snapshot and stream.
Recordings support bounded single-byte ranges (`206`, or `416` when unsatisfiable), so native seeking works; `HEAD` returns metadata without reading a body. The gallery and worker use the same pure range parser, and streaming releases the opened descriptor on completion or client abort.

These are observed local fixtures, not mockups or production certification. The short recording uses a deterministic model protocol fixture; the longer recording used the configured OpenCode / DeepSeek V4.1 Flash model with an actual built snapshot, behavioral Git change, grounded check and stored history. Seek near 1:42 in that recording for the Saved OpenGreptile confirmation. The egress screenshot accompanies an actual allowed-and-blocked Docker probe. Neither run published to GitHub, and none of these captures certifies a review or merge.


## Set up from the dashboard

The quickest path needs no `.env` edits and no Convex CLI. Start the worker (`npm run build && npm start`, or the Compose live run), create the dashboard account with the setup code from its log, and open **Setup** in the sidebar. Each step has a status, a test, and errors that say what to fix:

1. **Model provider.** Ollama (address and model), OpenAI or Anthropic (API key and model), or any **OpenAI-compatible server** such as LM Studio, llama.cpp or vLLM (base URL ending in `/v1`, an optional key, and a model). That last one reviews through `POST /chat/completions` with a JSON-schema `response_format`. It keeps its own settings, so it does not overwrite the OpenAI or Ollama ones. Plain http is allowed for LAN servers, and the page warns that a key then travels unencrypted. **OpenCode** works the same way with a fixed address. Its Zen and Go endpoints have independent provider terms and costs; see [OpenCode inference documentation](https://opencode.ai/inference/). OpenGreptile does not provide or bill for these services. Choose the endpoint, then paste the corresponding key from the OpenCode Console and pick a model. Each endpoint keeps its own key and model. Free models only work inside the OpenCode app. Requests carry the `x-opencode-session` header that OpenCode Go asks clients for, one per worker process so Go can route and cache them together. Review calls to OpenCode think at low effort (`REVIEW_REASONING_EFFORT`, default `low`). `REVIEW_MAX_OUTPUT_TOKENS` caps a call's output (default 24,000 for OpenCode). A call that reaches it is resent without thinking, so one long-thinking call cannot hold a review for minutes. Left at its default, DeepSeek on Go thinks at high effort: one measured review call spent 11,445 of its 11,640 output tokens thinking and took 65 s, against 17 s at low. A streamed call to a hosted provider (OpenCode, OpenAI, Anthropic) that sends nothing for 90 s is abandoned and sent once more, instead of holding the review for the whole 8-minute budget. If a gateway rejects JSON-schema output, the worker asks once more in JSON mode with the schema in the instructions. A call whose model thinks until the token limit is sent once more with reasoning effort `none`, so one long-thinking batch does not fail the review. The model field is a searchable list. The worker asks the provider for it (Ollama `GET /api/tags`, OpenAI and Anthropic `GET /v1/models` with the saved key, an OpenAI-compatible server `GET <base URL>/models`, OpenCode `GET https://opencode.ai/inference/v1/models` or `…/inference/go/v1/models`), so a LAN Ollama works even when the browser cannot reach it. **Refresh** fetches it again. A name that is not listed can still be typed in. **Test** sends the model a tiny review.
2. **GitHub App.** **Set up GitHub** sends GitHub an App manifest: a private App with Contents read, Pull requests read/write, Checks read/write, the `pull_request`, `pull_request_review_comment` and `issue_comment` events, and this worker's webhook URL. You click **Create** on GitHub, and the worker stores the App ID, private key (`DATA_DIR/github-app.pem`, mode 0600) and webhook secret, and sets the bot login. Then **Install on GitHub**: after you click **Install**, GitHub sends you back and the worker saves the installation ID. **Detect installation** finds it again. Once installed, **Repositories** lists what the App can reach: the count, All or Only selected, and each repository, fetched by the worker with a fresh installation token that never reaches the browser. **Manage on GitHub** opens the installation's page on GitHub, the one place to add or remove repositories. Then press **Refresh**. Reviews pick up new access immediately, because each review gets a new installation token. The dashboard's cached repository list is dropped on Refresh and on GitHub's `installation_repositories` webhook.
3. **Worker token.** Generated for you. It is shown once, only if you generate it by hand.
4. **Convex.** Paste one Convex **team access token** (Convex dashboard → Team settings → Access tokens). The worker finds or creates an `open-greptile` project with a production deployment, mints a deploy key that can deploy and write environment variables, deploys `convex/` with the bundled Convex CLI (`CONVEX_PUSH=off` skips this), sets `WORKER_TOKEN` and `GITHUB_INSTALLATION_ID` there, and checks that Convex accepts the token. The token is used once and not stored. A production deploy key with the environment-variable permission works instead; the worker keeps it (mode 0600) to resend the values later.
5. **Ready check.** The same checks as `npm run doctor`, each failure linked to its step.

Settings live in `DATA_DIR/worker-settings.json` (mode 0600). Secrets are write-only: the page says a secret is saved but never sends it back. Anything set in `.env` or the process environment overrides the page: that field shows "Set in .env" and is locked, and the step says which variables are overridden. To manage one on the page instead, remove it from `.env` and restart the worker. `npm run doctor` reads the same file, so it and the page agree. The worker picks up changes without a restart and starts its review loop as soon as Convex and the App are configured.

The page needs a signed-in session. GitHub's two redirects back (`/setup/github/created`, `/setup/github/installed`) arrive without the session cookie, so they are authorised differently: the first needs the single-use, one-hour state the page issued, and the second is verified with the App's own JWT, which only sees this App's installations.

## Connect GitHub and Convex by hand

The Setup page does all of this for you. These are the manual steps, for `.env`-based setups.

Live mode is a first-time deployer's hour: Convex 5–10 minutes, the GitHub App 10–15, `.env` 2–5, the model 5–20. Do these in order; every step ends with how you know it worked.

`npm run doctor` is the preflight for the worker side: it reads the same environment the worker reads and prints what is missing or unreadable. Run it after steps 5, 6 and 7, and again after any deploy.

### 1. Convex

Convex coordinates jobs and holds metadata only. Pick one deployment:

- **Local, for development.** `npx convex dev` creates an anonymous local deployment (`CONVEX_DEPLOYMENT=anonymous:…`) and keeps the backend running until you stop it. Its client is `http://127.0.0.1:3210`; the HTTP actions endpoint the worker needs is **`http://127.0.0.1:3211`**. It does not end in `.convex.site`.
- **Cloud, for an always-on host.** `npx convex login`, then `npx convex deploy`. The HTTP actions endpoint is `https://<deployment>.convex.site`, printed on deploy and on the deployment's own page.

Either way the site URL also lands in `.env.local` as `VITE_CONVEX_SITE_URL`, which is the *browser* client's name for it. The worker reads `CONVEX_SITE_URL`, so copy the value into `.env` in step 5 under that name.

A local deployment exists only while `npx convex dev` is running. An always-on worker needs the cloud deployment.

**How do I know it worked:** the terminal prints `Convex functions ready` with the site URL, and `npx convex env list` answers against that deployment instead of asking you to log in.

### 2. A public HTTPS endpoint, before the GitHub App

GitHub validates the webhook URL when you save the App, so create the endpoint first: a tunnel on a laptop, a reverse proxy on a host.

```sh
cloudflared tunnel --url http://localhost:4311     # or: ngrok http 4311
```

GitHub must reach `/github/webhook` on that host. Keep the dashboard on loopback or behind your own authentication; only the webhook has to be public.

### 3. GitHub App

Create a GitHub App in your account or organization (Settings → Developer settings → GitHub Apps → New). Set:

- **Webhook URL** `https://YOUR_PUBLIC_HOST/github/webhook`, with a **webhook secret** you generate in step 4.
- **Repository permissions:** Contents read, Pull requests read/write, Checks read/write. Checks *read* lets the worker quote CI evidence; Checks *read/write* lets it publish the review status check, and without write the check is skipped with a warning while the review still posts. An installation that already exists has to accept the new permission after you save.
- **Subscribe to events:** Pull request, Pull request review comment, Issue comment. Existing Apps need the Issue comment subscription added for `@<bot> flowcheck` commands.
- Install the App only on the repositories you want reviewed, then **download the private key**.

The worker supports **one installation**. `GITHUB_INSTALLATION_ID` is a single number and webhooks from any other installation are dropped without a log line, so installing the App on a second org silently does nothing.

**How do I know it worked:** the App page shows the webhook URL, the install URL ends in `/installations/<number>` (that number is `GITHUB_INSTALLATION_ID`), and the private key `.pem` is downloaded. *Recent Deliveries* stays empty until step 7.

### 4. Two secrets, set on both sides

The webhook secret stays in the GitHub App and the worker. The worker token lives in Convex and the worker. Generate each one independently:

```sh
openssl rand -hex 32      # GITHUB_WEBHOOK_SECRET: GitHub App -> Webhook secret, and .env
openssl rand -hex 32      # WORKER_TOKEN: Convex and .env
npx convex env set WORKER_TOKEN '<the worker token>'
npx convex env set GITHUB_INSTALLATION_ID <the installation number>
```

Those two Convex variables are what the worker authenticates and filters with. Putting them in `.env` does not set them on Convex, and the dashboard shows the worker as active either way: with the Convex side missing, every worker request answers 401 and no job ever reaches the queue.

**How do I know it worked:** `npx convex env list` prints both names.

### 5. `.env` on the worker

```sh
cp .env.example .env
```

Fill in these:

| Variable | Value |
| --- | --- |
| `CONVEX_SITE_URL` | site URL from step 1: `http://127.0.0.1:3211` locally, `https://<deployment>.convex.site` in the cloud |
| `WORKER_TOKEN` | token from step 4, the same value set on Convex |
| `GITHUB_APP_ID` | App ID from the App's settings page |
| `GITHUB_INSTALLATION_ID` | installation number from step 3, also set on Convex |
| `GITHUB_PRIVATE_KEY_FILE` | path to the downloaded `.pem`. With Compose this is the path on the **host** that Compose mounts as a secret; the container reads `/run/secrets/github_app_key` |
| `GITHUB_WEBHOOK_SECRET` | secret from step 4 |
| `GITHUB_BOT_LOGIN` | the App's exact bot login, e.g. `my-reviewer[bot]` |
| `MODEL_PROVIDER` and model | step 6 |
| `REVIEW_MODE` | `preview` (default) or `automatic` |

`.env` is read by `npm start`, `npm run review`, `npm run mcp:worker`, and by `docker compose` through `compose.live.yaml`. The key must be readable by the user that runs the worker; inside the container that is the `node` user, uid 1000, so `chmod 0644` the key or `chown 1000` it (see [First-run traps](#first-run-traps)).

The live Compose run is the only Compose path that reads `.env`; without it the worker starts paused instead of the project failing, and the demo in `compose.yaml` never reads it.

**How do I know it worked:** `npm run doctor` reports every value present and the key readable. Without it, `npm start` prints `Review dashboard listening on http://127.0.0.1:4311` and **no** `Worker is paused until Convex and GitHub App settings are configured.` line.

### 6. Model provider

- **Ollama** is the default. Run `ollama pull qwen2.5-coder:7b` (about 4.7 GB) or set `OLLAMA_MODEL` to a model you already have; nothing pulls it for you. In Docker, set `OLLAMA_URL=http://host.docker.internal:11434` to reach an Ollama on the host, because the default `http://127.0.0.1:11434` is the container itself.
- **OpenAI API** uses `OPENAI_API_KEY` and an optional `OPENAI_MODEL`.
- **Anthropic API** uses `ANTHROPIC_API_KEY` **and** `ANTHROPIC_MODEL`. The model is required: with only the key the provider shows as unavailable and the settings update is rejected.
- **Codex CLI** and **Claude Code** sign in once on their host: `docker compose exec -it worker codex login --device-auth`, or `claude auth login`. Their homes live in Docker volumes.

**How do I know it worked:** the repository settings in the dashboard list the provider as available. A `provider_unavailable` error on a review means it is not.

### 7. Start the worker and check the wiring

```sh
npm run build && npm start                                        # local
docker compose -f compose.yaml -f compose.live.yaml up -d --build  # Docker, with .env from step 5
```

**How do I know it worked:** three checks, in order.

```sh
npm run doctor                                                     # preflight
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4311/    # 200
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:4311/github/webhook   # 401
```

The last one matters most: `401` (`invalid_webhook`, an unsigned request rejected) means the webhook route is live and the secret is set. `404` (`route_not_found`) means `GITHUB_WEBHOOK_SECRET` or the GitHub App configuration is missing, and GitHub would deliver into a dead route.

### 8. The first pull request

Open a ready-for-review PR in an installed repository. The job appears in the dashboard within seconds of the delivery. Inspect the review and publish a preview review; when it checks out, switch that repository to automatic publishing in the dashboard, or set `REVIEW_MODE=automatic`. Deliveries are visible in the App's *Advanced → Recent Deliveries*: a red one there with a green worker is almost always the webhook secret or the installation id.

## Run continuously

`compose.yaml` is the demo; `compose.live.yaml` is the always-on worker. Layer them on a host that has `.env` and the private key:

```sh
export GITHUB_PRIVATE_KEY_FILE=/etc/open-greptile/github-app.pem
docker compose -f compose.yaml -f compose.live.yaml up -d --build
```

`compose.live.yaml` adds the `.env` file, the GitHub App key as a Compose secret at `/run/secrets/github_app_key`, the `host.docker.internal` host alias and the Codex and Claude CLI volumes, and drops the demo flag. The image includes the Codex and Claude Code CLIs, which is why it is 2.6 GB; sign in once with `docker compose exec -it worker codex login --device-auth` or `claude auth login`, and the volumes keep the session across restarts. The deployment publishes the dashboard on the host's loopback interface only and keeps worker data in a Docker volume.

`docker compose down -v` removes containers and volumes but **not** the image. Use `docker compose down -v --rmi local` to reclaim the 2.6 GB as well.

Use the local dashboard through an SSH tunnel, or turn on the built-in [dashboard sign-in](#dashboard-sign-in) before you put it behind a reverse proxy.

```sh
ssh -L 4311:127.0.0.1:4311 your-worker-host
```

For proxy hosting, preserve the public Host header, set `DASHBOARD_ALLOWED_HOSTS` to that host, and enable `DASHBOARD_HTTPS_PROXY=true` when the proxy serves HTTPS. `/github/webhook` validates GitHub's HMAC signature before processing the event and needs no sign-in.

### Dashboard sign-in

The worker has its own sign-in: one account, a password stored only as an scrypt hash, and an HttpOnly, `SameSite=Strict` session cookie signed with HMAC-SHA256 (`Secure` and `__Host-` prefixed when `DASHBOARD_HTTPS_PROXY=true`). It needs no extra service and no database.

**First visit.** A worker with no account prints a one-time setup code in its log when it starts:

```text
Dashboard setup code: ABCD-EFGH-JKMN
```

Every dashboard visit goes to **Create your account**. Enter that code, a username and a password (at least 8 characters, twice), and the worker signs you in. The code is never shown in the page or sent over the network, so whoever reaches the public hostname first cannot claim the dashboard without access to the worker's log. It works once and expires one hour after the start; restart the worker for a new one. Once an account exists, setup is refused.

The account is stored in `DATA_DIR/dashboard-account.json` (`.data/` locally, the worker volume in Docker), mode `0600`: the username, the scrypt hash and a generated session secret. Nothing is written to `.env`. **Change password** in the sidebar asks for the current password and the new one twice; it generates a new session secret, so every other session is signed out. To start over, stop the worker, delete the file and start it again. API keys are separate: they stay valid after a password change or a new account, so revoke them in **Settings → API keys** when recovering from a compromise.

With an account, every dashboard page and `/api/` route requires sign-in, on loopback too: pages redirect to `/login`, API calls answer `401 unauthenticated`. `/github/webhook` and the `/badge/` images stay public. Ten failed attempts (sign-in, setup code or current password) within 15 minutes pause them for the rest of that window, worker-wide. `DASHBOARD_SESSION_HOURS` sets the session length (default 12).

**Environment override.** `DASHBOARD_USERNAME`, `DASHBOARD_PASSWORD_HASH` (from `npm run dashboard:password`) and `DASHBOARD_SESSION_SECRET` (`openssl rand -hex 32`) still work and take precedence over the file; that account's password is changed in `.env`, not in the browser.

**Fails closed.** A damaged account file, or a sign-in variable that is set but invalid, closes every dashboard route with `503 dashboard_auth_not_configured`, and the startup log names the problem. The demo (`--demo`) stays credential-free on loopback; exposed through `DASHBOARD_ALLOWED_HOSTS`, `DASHBOARD_HTTPS_PROXY=true` or `PUBLIC_URL`, or with `DASHBOARD_AUTH=password`, it asks for an account like a live worker. If an authenticating proxy already guards the dashboard, `DASHBOARD_AUTH=external` turns the built-in sign-in off.

## First-run traps

Each of these costs time because it does not fail loudly.

- **Port 4311 is fixed and shared.** A Compose worker or a demo still running on 4311 makes the next `npm start` die with a raw `EADDRINUSE` stack. Stop the other one, or run the local worker on `DASHBOARD_PORT=4312`. The Docker publish is `127.0.0.1:4311:4311`, so a container and a local worker cannot both have it.
- **`npm start` without `npm run build`** answers `503 dashboard_build_missing` and logs nothing else, because the worker serves `dist/` and never builds it. `npm run demo:free` and the image both build first.
- **The private key must be readable by uid 1000 inside the container.** Compose file secrets keep host permissions, and a `0600` key owned by another uid starts fine: the failure only appears on the first GitHub call, as `review_failed` after the retries, with no worker log line. `chmod 0644` the key or `chown 1000` it; `npm run doctor` checks the read.
- **`.env not found. Continuing without it.` in container logs is harmless.** It is Node's `--env-file-if-exists` notice from `npm start`: the worker looks for `/app/.env`, which the image does not contain because the Compose run passes the variables as environment. `docker compose exec worker printenv CONVEX_SITE_URL` is the real check.
- **`.data` and `.data/demo` appear in the checkout.** That is worker state (SQLite indexes, git snapshots, review text), gitignored, with the demo in its own `.data/demo`; `DATA_DIR` moves it. Nothing is committed and nothing leaves the machine.
- **The Docker default is demo on purpose.** `docker compose up -d --build` runs `--demo` even with a `.env` present. A dashboard that says "Demo mode" is the default file, not a broken `.env`; live mode is the `-f compose.yaml -f compose.live.yaml` pair.
- **`GITHUB_BOT_LOGIN` is not validated at startup.** A typo (wrong case, missing `[bot]`) does not fail: the worker stops recognising its own earlier reviews, so reconciliation, the duplicate-review guard and thread replies quietly stop working.
- **A missing `GITHUB_WEBHOOK_SECRET` answers `404 route_not_found`** on `/github/webhook` while the dashboard still shows the worker as active, because "active" covers only the Convex and GitHub App settings. The step 7 curl, or a red delivery in the App log, is the only evidence.
- **Node 22 prints `EBADENGINE` on every install.** `engines` asks for `>=24`; 22 works but CI does not test it. Install 24 (`mise use -g node@24`, `nvm install 24`) to remove the noise.
- **`npm audit` reports 2 high-severity advisories** in `ws` 8.0.0–8.22.2, reached only through `convex`'s WebSocket client (GHSA-37g9-w4hg-h9qr, an unbounded-pong memory-exhaustion DoS). No first-party code imports `ws`, and the socket only talks to your own Convex deployment, so the exposure is a malicious or compromised backend. `npm audit fix` resolves it by moving `convex` to 1.51.2, which pins the fixed `ws`; that is a lockfile change needing its own test pass, not part of a documentation change.
- **The local Convex deployment dies with `npx convex dev`.** Nothing answers on `127.0.0.1:3211` once that terminal stops, and the worker only reports failed jobs.
- **One installation only**, and `ANTHROPIC_MODEL` is required with `ANTHROPIC_API_KEY`; both are described in the steps above.

## Inference and integrations

Provider selection and its variables are [step 6](#6-model-provider) above. What each one runs:
- **Codex CLI** runs the actual Codex review agent. Sign into Codex on the always-on host with `codex login`. It supports the ChatGPT subscription session already configured for the CLI or your API key. The worker launches an ephemeral, read-only Codex session with structured output. Set `CODEX_REVIEW_MODEL` to override its model.
- **Claude Code** runs the native CLI review agent with your existing Anthropic sign-in. Sign in on the always-on host with `claude auth login`. The worker uses print mode with tools disabled and validates its structured output. Set `CLAUDE_REVIEW_MODEL` to override the model. Anthropic says end users may run the unmodified Claude Code binary with their own subscription, and forbids third-party SDKs from collecting or routing subscription credentials.
- **Local CLI** reviews committed branch changes using the same engine. Run `npm run review -- --base main`. Add `--json` for the whole result as one JSON object, `--text` for plain text, or `--agent` for an editor handoff: agent output is plain text that starts with `[agent-driven] OpenGreptile review, plain text`, is never coloured and never prompts. `--color`/`--no-color`, `--context 0-60`, `--layout comments|diff` and `--width 40-240` shape the text. `npm run review -- settings set <key> <value>` saves defaults (`review.output`, `review.context`, `review.layout`, `review.width`, `color`, `apiBaseUrl`, `webBaseUrl`, `telemetry`) in `~/.config/opengreptile/`; a flag beats a saved value. `npm run review -- login --api-key <key>`, `whoami` and `logout` use a dashboard API key; `OPENGREPTILE_API_KEY` overrides the stored one. Custom rules are managed over `/v1/custom-rules` and apply to the files their scopes match.
  `npm link` in this checkout puts an `opengreptile` command on your `PATH`, so `opengreptile review --base main` and `opengreptile whoami` work from any repository. Provider variables then come from your shell, not from this checkout's `.env`.

The worker reads trusted rules from the base revision. Place project instructions in `AGENTS.md` or `.opengreptile/rules.md`. See the dashboard for locally editable maintainer notes. Set `REVIEW_EXTRAS=true` to request diagrams and draft tests. `REVIEW_BATCH_WORKERS` controls concurrent bounded model batches (1–8, default 6), and `REVIEW_BATCH_CHARS` sets how many changed-line characters go in each one (default 8,000). Keep batches small: a reasoning model thinks disproportionately longer on larger ones, and parallel calls are what shorten a large review. The batch variables decide how the default engine splits a review; the durable preview below runs one investigator over the whole change instead. Reviews skip lockfiles, snapshots (`*.snap`, `__snapshots__/`), minified bundles, source maps, `dist/`, `vendor/`, `node_modules/`, paths marked `linguist-generated` in `.gitattributes`, and the agent skill packs that the base revision's `skills-lock.json` lists under `.agents/skills/` and `.claude/skills/`. Re-include one with `!pattern` in `ignorePatterns`, or set `"defaultIgnores": false` in `.opengreptile.json` to review everything. Use `REVIEW_RELATED_REPOS_JSON` to map a GitHub repository to explicitly selected local related checkouts on the worker machine. The example env file shows the expected format.

**Which pull requests are reviewed.** Set these lists in `.opengreptile.json`, a `.opengreptile/config.json` at the repository root, or **Settings** in the dashboard: `disabledLabels`, `labels`, `excludeAuthors`, `includeAuthors`, `excludeBranches`, `includeBranches`, `ignoreKeywords`, `includeKeywords`. Label, author and branch entries are case-insensitive globs; keywords match the title or description. **Pull requests from `dependabot[bot]` and `renovate[bot]` are skipped by default.** Setting `excludeAuthors` replaces that list, so repeat any bot you still want skipped, or set it to `[]` to review them. The older `filters.*` keys keep working.

**What the reviewer learns.** A thumbs-down on a comment stops that pattern being raised again, and for comment types other than nitpicks such as `style` it silences the whole type; three ignored comments of one type do the same. P0 and logic findings are never suppressed. Signals older than 21 days stop counting.

**Auto-approve** is off by default. With `"autoApprove": { "enabled": true }` in the base branch's `.opengreptile.json` or `.opengreptile/config.json`, the worker approves a pull request only when the review is clean and scores 5/5, the head has not moved, and the pull request is open, not a draft, and carries no `do-not-merge` or `manual-review` label. It needs `GITHUB_BOT_LOGIN`, and dismisses its own earlier approval when new commits are reviewed.

### Pi Durable review preview

An opt-in preview runs one durable investigator instead of the batch reviewers. Enable it only with `REVIEW_ENGINE=pi-durable-preview`, `MODEL_PROVIDER=opencode` and `OPENCODE_PLAN=go`. Pull request comment jobs stay on the existing engine, and so does a repository whose effective provider (its settings override, else `MODEL_PROVIDER`) is not `opencode`.

The investigator works over read-only snapshot tools: `list_changes`, `read_diff`, `read_source` and `search_source`. A file counts as reviewed only when the served `read_diff` offsets cover every changed line. A file with coverage gaps stays unresolved.

Tool results and progress are committed under `DATA_DIR/durable-reviews/<run-key>/`. The key hashes the scope (repository and job, or the CLI checkout), the generation, base and head, policy ref, model endpoint and headers, limits, instructions and prompt. When the coordinator's retry claims the same job and generation, the run resumes from that state; a new generation, head or prompt starts a fresh session. One session holds an exclusive SQLite lock, so two attempts never share it.

The preview cannot publish. Publication mode is forced to `preview`, `POST /api/publish` answers `409 preview_not_publishable` for a stored preview review, and the dashboard hides the publish action.

Default limits: 40 model calls, 180 seconds elapsed, 160,000 tokens, and 180,000 bytes of tool output. Session state is swept 30 days after its last write.

The local CLI takes the same path, and only under the same provider and plan; with any other provider or plan the flag is ignored and the default engine runs:

```sh
npm run review -- --base main --durable-preview
npm run review -- --base main --durable-preview --durable-generation 2
```

A new generation starts a fresh session. A known limitation: a large diff whose served `read_diff` output would exceed the tool-output budget ends `incomplete` instead of returning a clean review.

### Review output on GitHub

Findings use `P0`, `P1` and `P2` everywhere: the model schema, stored reviews, the dashboard, inline comments and the badge. `P0` is a critical regression, `P1` is a likely user-visible regression and `P2` is a smaller but real defect. Reviews stored before the change (`critical`/`high`/`medium`/`low`) are mapped on read: `critical` → `P0`, `high` → `P1`, and both `medium` and `low` → `P2`.

A suggestion is posted as a one-click GitHub suggestion block only when the model marks it as a literal replacement (`suggestionIsReplacement`), it is a single line, the finding anchors to an added line on the right side of the diff, and that line is in the patch. A plain-text remediation, a multi-line suggestion, a deletion, an outside-diff finding, or a review stored before this flag existed keeps a plain **Suggested fix** paragraph. The replacement's leading indentation is preserved, because GitHub applies it as source.

The review body is configurable from the base revision's `.opengreptile/config.json`. Every section takes a boolean (`true`/`false`) or an object with `enabled` and `collapsed`:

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
- Settings cascade from the repository root to the nearest `.opengreptile/config.json` that applies to a changed file, like ignore patterns and rules. Changes take effect on the next review.

In automatic mode, a repository collaborator can reply to a bot-authored inline comment and mention the bot to ask a follow-up. The worker uses the question, existing finding, and nearby diff context. GitHub reactions on previous findings inform subsequent review prompts for that repository.

### Review settings

Set review options in the dashboard under **Settings → Organization defaults**, which every repository inherits, or per repository. The dashboard rejects an invalid value on save. Settings apply in this order, lowest to highest precedence:

1. Dashboard organization defaults.
2. Dashboard repository settings.
3. The root `.opengreptile.json`.
4. `.opengreptile/` folder configs, where the nearest one wins.

The CLI (`npm run review -- --base <ref> --head <branch>`) requires `--head` to be a local branch: SHAs, remote refs and a detached HEAD are rejected with exit 2. It exits 1 when coverage is incomplete, meaning some changed files were not fully reviewed.

### Semantic index (optional)

Set `EMBEDDING_PROVIDER` to build a semantic index of each reviewed repository on the worker. Leave it unset (or set it to `none`) to keep keyword search (SQLite FTS5) as the only retrieval; nothing else changes.

- `EMBEDDING_PROVIDER=ollama` calls `<base URL>/api/embed`. The model defaults to `nomic-embed-text` (run `ollama pull nomic-embed-text`). The base URL is `EMBEDDING_BASE_URL`, else `OLLAMA_URL`, else `http://127.0.0.1:11434`. If `EMBEDDING_API_KEY` is set it is sent as `Authorization: Bearer`, which is what Ollama Cloud (`EMBEDDING_BASE_URL=https://ollama.com`) expects. Embeddings through Ollama Cloud are untested: check that your account serves the embedding model you choose. With a key set, the base URL must be https or loopback: a cleartext `http://` URL on any other host prints a warning at startup, because the key is readable on the network path.
- `EMBEDDING_PROVIDER=openai` calls `<base URL>/embeddings`. The model defaults to `text-embedding-3-small`. The key is `EMBEDDING_API_KEY`, else `OPENAI_API_KEY`; the base URL is `EMBEDDING_BASE_URL`, else `OPENAI_BASE_URL`, else the OpenAI API.
- `EMBEDDING_MODEL` overrides the model. Changing the provider or model re-embeds the repository on the next review.

The index lives in `DATA_DIR/index/<owner>.<repo>.semantic.sqlite`: source chunks and Float32 vectors, cached by each file's Git blob oid rather than by its path, so later reviews embed only new or changed content, a renamed file reuses its vectors, and deleted files drop out. A window of source over the 3,000-character chunk cap, including a single minified line, is split into several chunks instead of being truncated, and every chunk keeps the line number it starts on. Each review spends at most three minutes embedding and continues on the next one. Source chunks go only to the embedding endpoint you configure; nothing from the index is sent to Convex. If the provider fails, the worker logs a warning and the review continues with keyword search.

Secret-looking paths are never indexed or retrieved, by either index: `.env*`, `secrets*`, `credentials*`, `service-account*.json` (a Google Cloud service account key), `id_rsa`/`id_ed25519`, `.npmrc`, `.pypirc`, `.netrc`, and `*.pem`, `*.key`, `*.p12`, `*.pfx` and `*.keystore`.

Both indexes (the semantic one and the keyword FTS5 file next to it, `<owner>.<repo>.sqlite`) keep one row set per snapshot, keyed by the head commit. Review, PR chat and the code tour each sync and read their own snapshot, so two pull requests of one repository never see each other's source. Eight snapshots are kept per repository. Vectors are cached per file content, so a new head embeds only what it changed and a pure rename costs no embedding call. A snapshot that falls out of the window is rebuilt on its next request; a review rebuilds it with the three-minute budget, while a chat question or a tour rebuilds it with a 20-second budget and continues on the next request if that is not enough. The files use SQLite's WAL journal mode, because chat and the tour read them while a review writes.

Review context, dashboard PR chat and the code tour share one retriever. It always runs keyword search; with a provider configured it also runs a semantic search (built from the diff and changed symbols for reviews and the tour, from the question for chat) and merges the two lists with reciprocal rank fusion. A semantic hit that overlaps a keyword hit in the same file counts once, and files already in the diff are skipped. The merged list stays within the same snippet and character budget as keyword search alone, and without a provider the review context is exactly the keyword result. PR chat and the tour also get repository source from this retriever, read from the worker-local indexes.

### Review memory and retention

The worker remembers what a repository's maintainers did with earlier findings. Reactions, replies, resolved threads and lines that changed after a comment become `open`, `addressed`, `dismissed` or `outdated` rows in worker SQLite, and the same evidence becomes per-repository preference statements. When any exist, one `Learnings from past reviews` entry joins the prompt, capped at the 8 strongest; repeated dismissals of one finding type lower that type's priority. Only the statements and the evidence counts are stored, never diffs or source, and an edited statement keeps the count it was derived from. A finding posted before GitHub hands back its discussion URL is recorded under a `pending:` placeholder, and the next review swaps that placeholder for the real URL rather than keeping both, so each finding shows once.

Dashboard **Review memory**, on each repository's card, lists those preferences with their evidence counts and the recent finding states. A maintainer can edit or delete one and the next review uses the change: an edited statement is marked manual and a later review derives its own statements around it instead of rewording it, and a manual statement the maintainer deletes stays gone even when the evidence for its key returns. The same panel sets the retention window for stored reviews: a positive number of days, or `0` to keep history forever, defaulting to 30 and applied on every review. **Delete repository data** removes the repository's reviews, finding states, preferences, feedback, knowledge and overviews, and deletes its semantic and keyword index files, so nothing of that repository survives on the worker. `REVIEW_RETENTION_DAYS` is only the fallback when the panel has set no value.

`GET /api/memory?owner=&repo=` returns the preferences and up to 200 finding states, `PATCH`/`DELETE /api/memory` edit or remove one preference by key, `GET`/`PATCH /api/retention` read and set the window, and `DELETE /api/repo-data` deletes one repository's rows.

## Connect an editor with MCP

An optional MCP interface is separate from review inference. The Convex endpoint gives connected coding agents read access to review status and GitHub links.

The worker also serves MCP itself at `POST /mcp`, authenticated with a dashboard API key (**Settings → API keys**) as `Authorization: Bearer <key>`. It exposes stored reviews, repositories, repository knowledge and custom rules, including creating, updating and deleting rules, so give the key only to agents you would let do that. For example: `claude mcp add --transport http opengreptile http://127.0.0.1:4311/mcp --header "Authorization: Bearer <key>"`. `npm run mcp:worker` serves the same tools over stdio.

## Verify

```sh
npm run check
npm test
npm run build
npm run test:browser
```

The browser suite uses the project-pinned Playwright Chromium. Install it with `npx playwright install chromium`. Visual baselines are reviewed with that bundled runtime; `DASHBOARD_CHROMIUM_PATH` can select another executable for diagnosis, but different browser versions can change text wrapping, so do not regenerate canonical baselines using that override.

`npm ci` on Node 22 warns (`EBADENGINE`, because `engines` asks for `>=24`) and works; the suite and the tests pass on Node 22. The two `npm audit` advisories described in [First-run traps](#first-run-traps) do not affect these commands.

CI (`.github/workflows/ci.yml`) runs the same four commands on Node 24 for every push and pull request. It needs no secrets: the browser tests run against demo mode.

`npm run test:docker` (needs Docker with Compose 2.24 or newer) exercises both Compose paths the way a newcomer meets them. First it runs `compose.yaml` alone, with no `.env` and no credentials, and confirms that the dashboard answers on `127.0.0.1:4311` in demo mode, that no key is mounted, and that the container and the worker run as `node`. Then it layers `compose.live.yaml` on top with a throwaway dummy key and confirms that the worker leaves demo mode, that the key is mounted at `/run/secrets/github_app_key`, and that the worker's own config reads it as `node`. It uses its own compose project and volumes, ignores any `.env` in the checkout, and on exit removes its containers, its volumes and the image it built, printing the image size it reclaimed, so a run never leaves a 2.6 GB build behind. Stop anything already bound to port 4311 first: the script checks and says so. A separate `docker-smoke` CI job runs the same script.

### Deployment checks

`npm test` runs the four deployment checks in `src/worker/deployment.test.ts`. Each check sends a signed webhook through the real worker intake, the Convex HTTP routes and job queue (in-process via `convex-test`), the worker job loop and the review engine. The repository is a local git fixture and the model is a fake Ollama server, so only GitHub is stubbed.

- **Contract change with an unchanged caller.** The unchanged caller is retrieved into the model context, its finding is published once, and Convex stores only counts.
- **Clean PR.** The job completes with zero findings and nothing is published.
- **Duplicate webhook delivery.** Delivering the same event twice, and again after the review finishes, gives one job, one review run and one publication.
- **Lease recovery after a restart.** The job is reclaimed after its 90 s lease expires. A late run under the old lease can't publish or finish the job, and the job completes once.

These checks can't cover the real GitHub App, the network path from the webhook to the worker, or a real model. After you deploy, run them by hand once:

1. Open a ready-for-review PR that changes a function's return type while a caller in an unchanged file still uses the old type. The review should flag the change inline on the changed line.
2. Open a PR that only adds a comment. The job should complete in the dashboard with 0 findings, and no review should be posted (in automatic mode).
3. In the GitHub App's **Advanced** settings, redeliver the `pull_request` event for the first PR. The dashboard should still show one job for that head, and the PR should have only one OpenGreptile review.
4. Push a new commit, stop the worker (`docker compose stop worker` or Ctrl-C) once the dashboard shows the job as running, wait at least 90 seconds, then start it again. The job should complete with 2 attempts and one published review.

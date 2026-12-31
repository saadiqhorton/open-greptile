# 00 — Overview

Brownfield adoption on 2026-11-29. The full product description is in [README.md](../../README.md); this file only frames it for the agentic workflow.

## Observed

- **What it is:** OpenGreptile is free, self-hosted, MIT-licensed software for reviewing GitHub pull requests. OpenGreptile has no product billing, subscriptions, credits, seats, invoices, checkout, or paid-feature gates. Review-depth, workload, concurrency, and flow settings control behavior, not monetization. Hosting and upstream model providers can charge independently; third-party inference is not promised to be free.
- **Review flow:**
  1. A GitHub App webhook reaches an always-on Node worker, which checks its HMAC signature.
  2. The worker reads the diff plus related files (found with a SQLite FTS5 keyword index) and asks a model for findings.
  3. It checks each finding against real source lines.
  4. It previews findings in a private dashboard, or publishes them as PR review comments (`REVIEW_MODE=preview|automatic`).
- **Privacy boundary:** Convex only coordinates jobs and holds metadata (job state, counts, error codes). Diffs, source, prompts, findings, credentials and maintainer notes stay on the worker. This is a core design rule.
- **Model providers:** Ollama (default `qwen2.5-coder:7b`), the OpenAI API, the Anthropic API, Codex CLI and Claude Code CLI. CLI sign-ins use credentials already configured on the host; upstream providers may charge independently.
- **Other features:**
  - local CLI review (`npm run review`)
  - follow-up questions by replying to the bot's inline comments
  - reactions on findings feed into later prompts
  - project rules read from `AGENTS.md` or `.opengreptile/rules.md`
  - `REVIEW_EXTRAS` (diagrams and draft tests)
  - related repos
  - a read-only MCP server on Convex at `/mcp` (OAuth consent or scoped bearer keys; see [convex/MCP.md](../../convex/MCP.md))
- **Dashboard:** inbox, review detail, publish and rerun, merge status, code tour, PR chat, per-repo settings and knowledge editing. There is also a free demo mode with fixture data (`npm run demo:free`).
- **Limits (by design today):**
  - one GitHub App installation (`GITHUB_INSTALLATION_ID`)
  - a single "instance-admin" principal
  - no semantic or embedding search; retrieval is keyword FTS5 only

## Intended (approved 2026-11-29)

Next work, in priority order:

1. **Ship-ready hardening.** Add CI. Turn the README's manual deployment checks into automated or scripted checks. Confirm the Docker/compose deploy works.
2. **Codebase search / RAG.** Add semantic retrieval on the worker, so review context and PR chat can draw on the whole repo and not just keyword hits. Indexes and embeddings must stay on the worker, never in Convex.
3. **Dashboard polish.** Render Markdown and diagrams, add deep links and routing, add pagination, and split up `main.tsx`.

Not in scope unless asked again: multiple GitHub installations or multi-tenant support.

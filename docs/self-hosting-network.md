# Outbound network requirements

A self-hosted worker needs outbound HTTPS to the destinations below. Nothing else
leaves the host on its own: the dashboard, the webhook receiver and the review
store all run inside the worker container.

| Destination | Default URL | Used for | Setting to change it |
| --- | --- | --- | --- |
| GitHub REST API (SCM) | `https://api.github.com` | Reading pull requests, posting reviews, the App installation token | `GITHUB_API_URL` |
| GitHub web (SCM) | `https://github.com` | App manifest form and App installation | `GITHUB_URL` |
| Convex management API | `https://api.convex.dev/v1` | "Set up Convex" on the Setup page | `CONVEX_MANAGEMENT_API_URL` |
| Convex deployment | `CONVEX_SITE_URL` (you set it) | Worker history and job sync | `CONVEX_SITE_URL` |
| OpenAI (LLM) | `https://api.openai.com/v1` | Reviews and model listing when `MODEL_PROVIDER=openai` | `OPENAI_BASE_URL` |
| Anthropic (LLM) | `https://api.anthropic.com/v1` | Reviews and model listing when `MODEL_PROVIDER=anthropic` | `ANTHROPIC_BASE_URL` |
| OpenCode Zen or Go (LLM) | `https://opencode.ai/inference` | Reviews and model listing when `MODEL_PROVIDER=opencode` | `OPENCODE_BASE_URL` |
| Codex subscription (LLM) | `https://chatgpt.com` and `https://auth.openai.com` | Reviews when `MODEL_PROVIDER=codex-agent` | Set by the Codex CLI |
| Claude Code (LLM) | `https://api.anthropic.com` | Reviews when `MODEL_PROVIDER=claude-code` | Set by the Claude Code CLI |
| Microsoft container registry | `mcr.microsoft.com` | Building the Flowcheck browser image | Your mirror, through Docker's registry settings |
| Ollama (LLM) | `http://127.0.0.1:11434` | Reviews when `MODEL_PROVIDER=ollama` (local by default) | `OLLAMA_URL` |
| OpenAI-compatible server (LLM) | `OPENAI_COMPATIBLE_BASE_URL` (you set it) | Reviews when `MODEL_PROVIDER=openai-compatible` | `OPENAI_COMPATIBLE_BASE_URL` |
| Container registry | Docker Hub (`node:24-bookworm-slim`) and npm | `docker compose build` pulls the base image and installs packages | Your mirror, through Docker's registry settings |

Only the providers you configure are contacted. A worker running with
`MODEL_PROVIDER=ollama` and no GitHub App does not reach OpenAI or Anthropic.

Egress is not enforced by the worker. Restrict it at the host or network level
(firewall or proxy) to the rows above that apply to your setup.

Air-gapped operation is not supported: GitHub and the Convex deployment are
required by the live worker.

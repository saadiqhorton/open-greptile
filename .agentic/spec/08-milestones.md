# 08 — Milestones

All three were approved by the user on 2026-11-29. Tickets are in [`.agentic/state.md`](../state.md).

## M1 — Ship-ready hardening (first)

Done when:

- CI is green on `check`, `test`, `build` and `test:browser`.
- The README's four deployment checks are covered by tests or a documented script:
  - a contract change with an unchanged caller
  - a clean PR
  - duplicate event idempotency
  - lease recovery after a worker restart
- `docker compose up` gives a healthy worker.

## M2 — Codebase search / RAG

Done when:

- The worker builds a semantic index of each repo snapshot.
- Review context and PR chat use hybrid retrieval: semantic results plus FTS5.
- Nothing from the index reaches Convex.
- The worker falls back cleanly when no embedding provider is configured.

Open questions to confirm when the ticket starts:

- Embedding provider. Recommended default: Ollama `nomic-embed-text`, plus OpenAI as an option.
- Vector storage. Recommended: `sqlite-vec`, or brute-force cosine over a BLOB column. Either keeps things in `node:sqlite` with no new service.

## M3 — Dashboard polish

Done when:

- The tour and chat render as Markdown, and diagrams render.
- Each review has a deep-link URL.
- The inbox paginates past 20 jobs.
- `main.tsx` is split into component files.

Run `/design-principles` first to write `.agentic/spec/06-ui-design.md` from the current UI.

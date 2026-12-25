<!-- convex-ai-start -->

This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read
`convex/_generated/ai/guidelines.md` first** for important guidelines on
how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running
`npx convex ai-files install`.

<!-- convex-ai-end -->

<!-- agentic-engineering:start -->
## Agentic engineering (adopted)

This block is maintained by the `adopt-project` skill. When refreshing it, replace only the text between the `agentic-engineering` markers, and never add a second copy.

### Existing guidance

- Convex rules are in the block above. Read `convex/_generated/ai/guidelines.md` before touching `convex/`. Project skills are in `.agents/skills/` and `.claude/skills/`.
- Specs: `.agentic/spec/`. They separate observed from intended and are not a greenfield brief.
- Ledger: `.agentic/state.md`. Read it first and honor **Done (existing)**, **Baseline review** and **Active phase**.
- Privacy rule: Convex holds job metadata only. Never send diffs, source, findings or embeddings to Convex.

### Observed conventions

- Stack:
  - Node ≥ 24 worker (TS via `--experimental-strip-types`)
  - Convex
  - React 19 + Vite 8 dashboard
  - TypeScript 7 strict
- Typecheck: `npm run check`
- Test: `npm test` (Vitest) and `npm run test:browser` (Playwright, demo mode)
- Lint: `npm run lint` (oxlint, React hooks dependency rule only). Format: none configured.
- Build: `npm run build`
- Run / dev:
  - `npm start` (worker)
  - `npm run demo:free`
  - `npm run dev:dashboard`
  - `npm run convex:dev`
- Package manager: npm
- Style: follow the existing code and docs in this repo.

### Ticket backend

- `local`. See `.agentic/config.md`.

### Workflow

Research, implement, test. Run `/implement` for the next unblocked ticket and `/review-code` after each ticket and for the baseline run. Do not start new tickets until the baseline review is recorded. Bugs found after shipping go through `/fix-issues` (`.agentic/phases/NN-short-name/`).
<!-- agentic-engineering:end -->

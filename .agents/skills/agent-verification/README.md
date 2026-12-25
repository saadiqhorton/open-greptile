# agent-verification

An [Agent Skills](https://agentskills.io/specification) skill that gives a coding agent automated checks it can run itself, so it catches its own mistakes and retries before you get involved.

Without a check an agent stops as soon as the code looks right. With one it reads the failure and fixes it.

The skill covers what a check must be (one step, clear pass/fail, useful failure message, deterministic, fast), then walks through:

- **Auditing the checks a repo already has** and making one command run everything the agent must pass
- **End-to-end tests as a contract the agent cannot rewrite** — pick the critical user journeys, build the hardest one first with Playwright, seeded data, label-based selectors and no sleeps
- **Unit and integration tests that don't just agree with the agent's assumptions** — exact inputs and outputs, test first and watch it fail, a reproduction test before every fix, real services over mocks
- **Property-based tests** — round trip, boundaries, idempotence, consistency
- **Formal specs (TLA+ with the TLC model checker)** — only where timing matters, like payments, queues, and retries
- **Protecting the tests from the agent** — hooks, CI, and reviewing test changes for removed or weakened assertions

It keeps the human calls in plain sight: a passing suite says the flows work, not that the feature is worth building, looks right, or is safe.

## Install

```bash
# Project-local (default) → ./<agent>/skills/
npx skills add saadiqhorton/skills@agent-verification

# Global → ~/<agent>/skills/
npx skills add saadiqhorton/skills@agent-verification -g
```

## Use

Invoke it when you're setting up a repo for agent work, or when an agent keeps stopping at "looks correct":

```
/agent-verification
/agent-verification audit my test suite against your five rules
/agent-verification add Playwright tests for the critical journeys
/agent-verification stop the agent from editing tests
```

## Contents

- `SKILL.md` — the five properties of a check that agents can trust and the eight-step workflow
- `references/hooks.md` — per-harness wiring (Claude Code, Codex, Cursor, Gemini CLI, OpenCode V1 and V2, Pi, GitHub Copilot) and the git pre-commit, CI, and review fallback
- `scripts/` — harness-neutral `protect-tests.sh` and `run-gate.sh`, plus `adapters/` for each harness, a `pre-commit` hook, and `tests/run.sh` regression tests
- `references/examples.md` — a one-command gate script, a Playwright test skeleton with a seeded fixture, and a paired fast-check property
- `LICENSE` — MIT
- `README.md` — this file

## License

MIT. Use freely.

---
name: agent-verification
description: Set up automated checks a coding agent can run itself, so it catches and fixes its own mistakes before asking for review — typecheck, lint, build, unit, integration, end-to-end, property-based tests, and TLA+ specs for concurrency. Use when setting up a repo for agent-driven work, when an agent stops as soon as code "looks correct", when you cannot review every diff, when the agent wrote both the code and its tests, when tests pass but the bug still ships, when adding end-to-end or Playwright tests, when tests are flaky, when you want to stop the agent editing tests, or when setting up test-protection hooks. Not for writing a single unit test for one change — use a TDD skill.
license: MIT
compatibility: Any coding agent (Claude Code, Codex, Cursor, OpenCode V1 and V2, Pi, Gemini CLI, GitHub Copilot), with a git/CI fallback for any other agent. Node.js for the fast-check and Playwright examples. Per-harness hook wiring and a git/CI fallback in references/hooks.md.
metadata:
  author: Saadiq Horton
  version: "1.1.0"
  tags: "testing, verification, agents, tdd, e2e, property-based-testing, tla-plus"
---

# Agent verification

Give the agent checks it can run on its own, so it sees a failure and retries before you get involved.

## Scope

- **Default run:** steps 1–3 and 8.
- **Steps 5–6:** only when asked, or when the code touches pricing, permissions, parsing, dates, or shared state.
- **Steps 4 and 7:** whenever the agent writes tests, and once a suite exists.
- **Not sure where to start?** Pick one critical user journey, get it passing, and make one command run it.

## What a check must be

1. **One step** — no manual login, no starting a service by hand.
2. **Clear pass or fail** — the agent should not have to interpret the output.
3. **Useful failure** — says what was expected and what happened ("expected 3 rows after import, found 2"), not just "test failed".
4. **Deterministic** — a re-run does not turn red into green.
5. **Fast enough to run often** — a one-hour suite will only run once at the end.

Start with type checkers, linters, and builds: they already meet all five. They catch small mistakes, not whether the app works.

## Workflow

### 1. Audit the checks the repo already has

Read `AGENTS.md` / `CLAUDE.md`, manifests (`package.json`, `pyproject.toml`, `Makefile`, ...), CI config, and test folders. For each check (typecheck, lint, format, build, unit, integration, e2e), record the exact command, whether it passes now, and which of the five rules it breaks. Note what is missing: no type check, no test script, flaky tests, tests skipped in CI. Write it as the table in step 8.

Then make **one** gate command run everything an agent must pass (`npm test`, `make check`, `./scripts/check.sh`; sample in [references/examples.md](references/examples.md)). If none exists, add one. Write that command as the first line of `.agent-gate` in the repo root; that file is the single source of the gate command for the hooks, the pre-commit hook, and CI. Skip blank lines and `#` comments; a blank or comment-only `.agent-gate` counts as no gate. In `AGENTS.md`, point to it: "Before you finish, run the command in `.agent-gate`".

Small diffs: until the critical paths have tests you trust, keep each change small and review the diff, or ask the agent to write the tests before the code.

### 2. Fix the cheapest checks first

Enable typecheck, lint, and build in the gate command. Do not ask the agent to "make the tests pass" while these are noisy: fix the noisy ones; if one must be turned off, record why. Record what is still missing.

### 3. End-to-end tests: the contract an agent cannot rewrite

An end-to-end test drives the app the way a user does (sign up → create a project → invite a teammate). Hand the agent this contract: **do not change the test; make it pass.** The agent can restructure the whole implementation and still has to satisfy the test.

1. **STOP.** List the critical user journeys and have the user approve the list before any test is written. Ask which flows would lose users or data if they broke; those make the list. A cosmetic setting usually does not. Add the ways each journey fails (expired session, upload too large). The code shows what the app can do, not what matters most.
2. Confirm the expected behaviour for each journey is right, not a bug.
3. Set up Playwright (or the repo's existing e2e tool). Write the **most complex journey first**, so login, seeded data, and third-party services are solved once; it becomes the pattern for the rest. Read that first test carefully. Skeleton: [references/examples.md](references/examples.md).
4. Every test gets its own user and seeded data, starts from a known state, finds controls by their visible label (not CSS classes), waits for things to appear (never a fixed sleep), and runs against a local app, database, and fakes. Run e2e in parallel only once each test has its own seeded data.
5. Add the remaining journeys one at a time, one test per run. When a new test fails, work out whether the fault is in the test or in the app, and change nothing until that is clear.
6. After a test passes, break the feature on purpose and confirm the test fails. A test that has never failed proves nothing.
7. Check more than one outcome (the confirmation screen **and** the saved record) so hardcoding one screen does not pass.
8. Treat flaky tests as bugs: fix the cause or delete the test. Agents cannot tell a flake from a real bug.

### 4. Unit and integration tests: stop the agent agreeing with itself

An agent that writes both the implementation and its test can misread the requirement once and repeat that misreading in both. Asked for "free shipping on orders above $75", it may code `total >= 75` and test that exactly $75 ships free. The test passes and proves only what the agent assumed.

- **Give exact inputs and outputs**: "a $75.00 order pays $4.99 shipping; a $75.01 order ships free".
- **Test first, watch it fail.** If a new test never failed, it is not checking anything.
- **Reproduction test before a fix, and watch it fail first.**
- **Integration tests use real services** where possible — a real database in a container catches bad queries and missing constraints that a mock hides. Mock only what you cannot control (a payment provider), and prefer its test mode.
- **Never weaken a test to make it pass**; ask the user first.

### 5. Property-based tests: rules that must always hold

Instead of listing cases, write the rule and let the tool generate cases (fast-check for JS/TS, Hypothesis for Python). The agent cannot fit code to inputs it never sees, and a failure shrinks to the smallest example ("empty cart, free-shipping code"). Example: [references/examples.md](references/examples.md).

- **Round trip** — saving then loading returns the same thing.
- **Boundary** — a balance never drops below zero.
- **Idempotence** — doing it twice equals doing it once.
- **Consistency** — the fast implementation matches a simple, known-correct one.

One property is easy to satisfy by accident: a shipping fee that always returns 0 is never negative. Pair it with another property, such as: with no free-shipping code, the fee equals the flat rate. The agent suggests properties; the user confirms which ones are true.

### 6. Formal specs: only where timing matters

If several things touch the same state and getting it wrong is expensive — payments, locking, retries, queues, device sync — write the design as a TLA+ spec and check it with the TLC model checker before building. TLC tries every order of events; for example, a job whose claim expires while the first worker is still running, so the customer is billed twice. Regular tests rarely hit that. When TLC finds a failure, it returns the sequence of events that breaks the design.

- Translate the spec's rules back into property tests or assertions for the real code; the checker checks the design, not the implementation.
- The user reads the rules (usually a few lines). Have the agent explain the spec in plain language, then introduce a deliberate flaw into the design and check that TLC reports it.

Skip it when one process owns the state.

### 7. Protect the checks from the agent

Instructions in `AGENTS.md` can be skipped; enforce the protections mechanically. Per-harness wiring, doc links, and scripts: [references/hooks.md](references/hooks.md).

- Turn on test protection only after the suite exists; before that it interrupts every new test.
- Where the harness can run a hook before a file edit, block or flag edits to the test and e2e paths. A hook sees only that harness's editing tools, and a shell command can still change a file.
- Protect the gate itself, not only the tests. By default the guard also covers `.agent-gate`, the copied `agent-verification/scripts/` folder, every harness hook config (`.claude/settings*.json`, `.codex/hooks.json`, `.codex/config.toml`, `.gemini/settings.json`, `.github/hooks/`, `.cursor/hooks.json`, `.opencode/plugins/`, `.pi/extensions/`, `.pi/settings.json`), and `CODEOWNERS`. If `.agent-gate` names a script in the repo, that script is protected too. The guard also protects the file that defines the gate command: `package.json` when `.agent-gate` runs `npm`, `pnpm`, `yarn`, or `bun`; `Makefile` when it runs `make`; and the equivalent for `just`, `task`, `cargo`, and similar. Add test runner configs (`playwright.config.ts`, `vitest.config.ts`, ...) and any other gate script to `.agent-protect`, one regex per line.
- Always add the harness-neutral fallback: a git pre-commit hook that rejects unapproved changes to protected paths and runs the gate, the gate command as a required CI check, and required review (CODEOWNERS) on pull requests that touch protected paths.
- The pre-commit hook only slows the agent down: the agent can set `ALLOW_PROTECTED_TEST_EDITS=1` or commit with `--no-verify`. The real enforcement is the required CI check plus `CODEOWNERS`.
- Run the fast checks at the end of every turn where the harness supports it, and the full e2e suite in CI.
- When reviewing test changes, check whether any assertion was removed, weakened, or skipped.

### 8. Record and report

Write the report to an `## Agent verification` section in `AGENTS.md`, or to `docs/agent-verification.md` if there is no `AGENTS.md`:

```markdown
## Agent verification

| check | exact command | passes now? | rule(s) of the 5 it breaks | fix |
|---|---|---|---|---|
| typecheck | `...` | yes / no | none | ... |

Gate command: the first line of `.agent-gate`
Journeys covered: <list, approved by the user on YYYY-MM-DD>
Protected paths: <test/e2e paths the agent must not edit>
```

Break the gate on purpose too: introduce a known failure and confirm the command goes red. Convert every "I tested this by hand" into a test case, once.

**Done when:** the gate command is recorded and passing, the journeys are approved by the user, and the protected tests are listed.

## What still needs a human

A passing suite says the expected flows work. It cannot say whether the feature is worth building, whether the UI is right, whether the code will be maintainable, or whether it is safe. Those calls stay with the user, along with approving the journey list and the properties.

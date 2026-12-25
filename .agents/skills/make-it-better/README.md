# make-it-better

An [Agent Skills](https://agentskills.io/specification) skill that upgrades frontend UI or backend code quality in one focused pass without bloat. It inspects the target files or recent changes, picks ONE high-impact improvement for the layer (frontend/UI, backend/logic, or full-stack), makes it, runs the existing tests or typechecks, and summarizes the upgrade in 3 bullet points.

It only runs when you ask for it, for example "make it better", "polish this page", "improve this code", or "clean up this component".

## Install

```bash
# Project-local (default) → ./<agent>/skills/
npx skills add saadiqhorton/skills@make-it-better

# Global → ~/<agent>/skills/
npx skills add saadiqhorton/skills@make-it-better -g
```

## Use

Call it explicitly by naming the skill in your request, for example "use make-it-better on the settings page". Add the layer or target to point it somewhere:

```
make it better
make it better frontend: the settings page
make it better backend: src/api/orders.ts
```

<!-- harness:start -->
Each harness also has its own way to pick a skill by name:

| Harness | Explicit invocation | Source |
|---|---|---|
| Claude Code | `/make-it-better` | [docs](https://code.claude.com/docs/en/skills) |
| Cursor | `/make-it-better` | [docs](https://cursor.com/docs/context/skills) |
| Codex | `$make-it-better` | [docs](https://developers.openai.com/codex/skills) |
| OpenCode | `@make-it-better` | [docs](https://opencode.ai/docs/skills/) |
| Pi | `/skill:make-it-better` | [docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md) |
| Gemini CLI, GitHub Copilot, others | Name the skill in your request; the agent loads it | [Gemini CLI docs](https://geminicli.com/docs/cli/skills/), [Copilot docs](https://docs.github.com/en/copilot/concepts/agents/about-agent-skills) |
<!-- harness:end -->

### Explicit invocation only

The skill's description says to use it only when you explicitly ask. That works in every harness, because each one decides whether to load a skill from its description.

<!-- harness:start -->
For a hard guarantee, some harnesses support a frontmatter switch you can add to the installed `SKILL.md`:

```yaml
disable-model-invocation: true
```

Claude Code ([docs](https://code.claude.com/docs/en/skills)), Cursor ([docs](https://cursor.com/docs/context/skills)), and OpenCode ([docs](https://opencode.ai/docs/skills/)) document this field; Pi reads it but ignores it ([Pi skills](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/skills.md)). Codex uses `allow_implicit_invocation: false` in `agents/openai.yaml` instead ([docs](https://developers.openai.com/codex/skills)). The open Agent Skills spec doesn't define it (`skills-ref validate` rejects it), so it isn't in the committed file. The fallback for any agent is the description itself.
<!-- harness:end -->

## Contents

- `SKILL.md` — the full instructions: the three layers, the strict guardrails, and the 3-bullet summary
- `LICENSE` — MIT
- `README.md` — this file

## License

MIT. Use freely.

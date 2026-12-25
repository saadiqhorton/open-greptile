---
name: make-it-better
description: Upgrade frontend UI or backend code quality in one focused pass without bloat. Only use when the user explicitly asks to make it better, polish, improve this code or UI, clean up, or do one focused improvement.
license: MIT
metadata:
  author: Saadiq Horton
  version: "1.0.2"
---

# Make it better

Inspect the target files or recent changes and execute ONE high-impact improvement.

Determine the layer automatically, or use the layer/target the user named:
- **If Frontend/UI:** Improve visual hierarchy, spacing consistency, accessibility, and missing states (loading, empty, error, hover/focus). Do not add novelty animations or extra libraries.
- **If Backend/Logic:** Improve error handling, edge-case validation, type safety, and readability while simplifying overly complex logic. Do not change public behavior or add unnecessary abstractions.
- **If Full-Stack:** Fix the weakest link between API contracts, error propagation, and UI state handling.

Strict Guardrails:
1. Make ONE cohesive improvement per run—do not rewrite unrelated files.
2. Keep total line count lean; remove dead code where possible.
3. Run existing tests or typechecks to verify nothing broke.
4. Summarize the exact upgrade and why it matters in 3 bullet points.

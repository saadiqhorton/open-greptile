# Feature parity with Greptile (overview)

Observed from the code on 2026-12-21 and from the research and inventory notes in this session. Greptile facts come from greptile.com docs and changelog; they are not verified against a live Greptile account.

## Goal

Close the feature gaps between OpenGreptile and Greptile, except other Git hosts (GitLab, Bitbucket, Gitea, Azure DevOps). These are feature-parity goals, not paid tiers: OpenGreptile remains free and MIT-licensed, with no product billing, subscriptions, credits, seats, invoices, checkout, or paid-feature gates. Review depth and workload settings remain functional controls, not monetization.

## Scope

In scope (one ticket group each, see `state.md`):

1. Addressed tracking: record whether each past finding was fixed, dismissed, or is still open.
2. Learning memory: learn per-repo preferences from feedback, replies, and addressed history, and let maintainers view and edit them.
3. Human PR comment learning: suggest candidate rules from recurring human review comments.
4. Analytics: addressed rate, findings by severity, reviews per PR, time to merge, and a dashboard view.
5. Comment triggers: `@greptileai` starts a review; draft reviews on demand.
6. Auto-approve, off by default and guarded.
7. Fix All: one prompt that hands every open finding to a coding agent, plus a CLI loop.
8. MCP tools beyond the current two read-only tools.
9. Plugin packaging for Claude Code and Codex.
10. Read-only ticket context from Linear and Jira.
11. Notifications: outbound webhook and Slack incoming webhook, with settings UI.
12. Repository-wide chat, not scoped to one PR.
13. Security review mode.
14. Flow tests: generated end-to-end tests that run in a sandbox. Named by our own convention, not Greptile's.
15. Multi-line inline suggestions.
16. Multi-user accounts with admin, member, and viewer roles.
17. Data deletion and retention controls.

Out of scope for this phase: other Git hosts, SSO/SAML, hosted multi-tenant operation, IDE plugins beyond Claude Code and Codex packaging.

## Constraints

- Keep the privacy rule: Convex stores job metadata only. Diffs, source, findings text, learned memory, and notification bodies stay on the worker.
- Keep the existing review engine contracts. Changes to prompts or the findings schema need updated tests.
- Auto-approve must never approve changes that touch auth, secrets, or CI configuration.
- Any feature that runs generated code (flow tests) runs only in an isolated sandbox. Flow tests (Flowcheck) are on by default and set up in the dashboard, not in `.env` (owner decision, 2026-12-25).
- Frontend and backend work are separate tickets.

## Decisions to confirm before the matching ticket starts

These are not settled. Each ticket that depends on one is marked `blocked` in `state.md` until the owner confirms.

- Auto-approve (T09): approve on a 5/5 score with zero open findings, or require a human check as well?
- Flow tests (T21): settled. A Docker container per run, with no network unless the repository allows domains or open network (built in PR #26).
- Roles (T24): is the first admin the existing dashboard owner, and do viewers see code and findings or only summaries?
- Ticket context (T15): which Linear and Jira credentials does the worker store, and in which settings store?
- Notifications (T16): which events are sent by default?

## Greptile facts used as reference

- Addressed rate and bugs caught on the analytics page: https://www.greptile.com/docs/analytics
- Memory and learning: https://www.greptile.com/docs/how-greptile-works/memory-and-learning
- Auto-approve: https://www.greptile.com/docs/code-review/auto-approve-prs.md
- MCP tools and skills: https://www.greptile.com/docs/mcp/tools.md and https://www.greptile.com/docs/mcp/skills.md
- Triggers: https://www.greptile.com/docs/code-review-bot/trigger-code-review
- Roles and permissions: https://www.greptile.com/docs/account/organization-settings

# Evaluate Pi Durable for OpenGreptile reviews

Phase 02 remains active. This evaluation uses pinned Pi dependencies on the experimental worktree. Default adoption requires the recovery and comparison checks below.

## Decision to make

Can OpenGreptile finish large reviews sooner, recover interrupted work and still catch the same defects across different kinds of projects? Test recovery and review strategy separately. Adopt Pi only if it earns its place in the worker.

Start with one general-purpose investigator. Add parallel investigations only if a measured bottleneck warrants them. Avoid a fixed list of reviewer roles or assumptions about language, framework or directory layout.

## 1. Establish the baseline

Build a local replay command that takes a pinned base, head, engine, provider configuration and budget. Disable GitHub writes and production queue access. Record the engine revision and policy with every run. Use the same snapshots and model settings for each comparison.

The original dry run used engine revision `4361d90` and merge base `08bd22d3d53d855ca58c60ef27491fbe310f6520`. These counts describe planned batches before model execution. Retries and repairs can change the number of requests.

| Fixture | Head | Planned batches |
| --- | --- | ---: |
| PR #22 | `6aeccd46afe88864cae89c06addac7970fe9365f` | 34 |
| PR #23 | `698ed4a28d7c84bbb3f1a7d4f2dfb3f77f62b8fb` | 126 |
| PR #24 | `4361d90a3de96b77238709d81881fea0c808e1ef` | 172 |

Measured replay on 2026-12-22 with `node --experimental-strip-types src/review/evaluation/cli.ts baseline .` on the pinned snapshots. The command resolves the same commits and reads the current engine's planned requests; it stops before provider dispatch, so these are counts, not calls.

| Fixture | Planned requests | Minimum served diff bytes |
| --- | ---: | ---: |
| PR #22 | 34 | 268980 |
| PR #23 | 239 | 1878071 |
| PR #24 | 284 | 2242732 |

The minimum served diff bytes are the serialized changed lines an investigator must read through `read_diff` to cover every changed line; message envelopes and related source reads come on top. The draft's 126 and 172 do not reproduce, and the cause of the historical estimate is not established, so the measured counts are the baseline.

These PRs overlap. Use them to measure work and latency. For quality, add independent local fixtures with known defects and clean controls. Include a cross-file behavioral change, a config-only change, a documentation mismatch and a project in another language. Label expected evidence before comparing outputs.

Record elapsed time to first verified finding and completion, provider calls, tokens, retries, repeated work, tool reads, excluded files and incomplete reviews. Keep queue delay separate. Count failed and timed-out runs. Score missed defects, unsupported findings and incorrect line citations against the labels.

**Exit check.** Reproducing the counts is done: the replay above replaces the draft figures. Drift from the draft is explained only to that extent — #22 matches at 34, #23 and #24 do not reproduce (126→239, 172→284) and the historical inputs are not recoverable, so no further cause is claimed. A fake provider can fail a chosen request and show which successful work gets repeated: the fixture replay does this, and the existing engine repeats one completed request when the second request is interrupted (`src/review/evaluation/replay.ts`). Both run offline before provider credits are spent.

## 2. Prove recovery with one investigation

Keep the existing `runReview(options)` entry point and `ReviewResult` contract for the worker and CLI. Compare the existing path with an opt-in Pi implementation. Pin compatible versions of Pi Durable and Pi AI in the experiment. The [Pi Durable API is experimental](https://github.com/earendil-works/pi/blob/main/packages/durable/README.md).

| Owner | Responsibility |
| --- | --- |
| Worker in `src/worker/jobs.ts` | Claim, lease renewal, cancellation, final save and publication |
| Review engine in `src/review/index.ts` | Snapshot, policy, scope, budgets, coverage, verification and result |
| Proposed Pi adapter | Model turns, tool calls, resumable task state and progress events |
| Worker-local storage | One writable session per run, retention and cleanup |

Identify a run by repository, job, generation, base, head and effective configuration fingerprint. Include model, instructions, policy, tool versions and relevant context inputs. A retry may reopen matching state after a valid claim. A new generation starts fresh. Never let an expired lease continue publishing. Keep transcript, source, findings, embeddings and tool output out of Convex and telemetry. Send only policy-allowed context to the configured model provider.

Expose bounded, read-only snapshot tools for diff, file reads and search. Enforce allowed paths on every read and treat repository content as untrusted. No shell, network tool or repository code execution. Verify tool calls, streaming, cancellation and usage with the configured OpenCode Go model before broadening provider support.

**Exit check.** Interrupt a local run after a committed tool result, during a model call and after final save. Reopen the same session. Completed work must survive. Count any repeated in-flight request against the budget. Simulate lease loss, a newer head and an explicit rerun. Require zero stale or duplicate publications with mocked GitHub. If recovery fails, retain the replay suite and stop the Pi migration.

## 3. Test a project-independent review strategy

Give the investigator a compact change inventory and relevant repository guidance. Let it request evidence and follow relationships across files. Each investigation records its question, starting paths, inspected evidence, remaining budget and outcome. Small changes can finish in one investigation without a separate planning call.

Track each changed file as reviewed, excluded with a reason, or unresolved. A file appearing in the inventory does not establish coverage. Enforce shared limits on calls, time, tokens and tool output across retries. If coverage remains unresolved, mark the review incomplete and withhold a clean check. Reuse the existing source-line verification and publication rules. Produce one coherent summary from verified results.

**Exit check.** Compare the current engine and candidate on the same fixtures. Alternate runs and report median and range across at least five paired runs per performance case. Require lower median completion time on both large cases, no lost baseline detections on the labeled set, no increase in unsupported findings and no false clean result. Record cost separately. If the candidate misses a defect, inspect its coverage and evidence before changing concurrency.

### Observed (2026-12-22)

What is built and exercised in this tree:

- Worker gate (`src/worker/jobs.ts`): `REVIEW_ENGINE=pi-durable-preview` with `MODEL_PROVIDER=opencode` and `OPENCODE_PLAN=go` on a non-comment job forces `preview` publication, skips semantic indexing, renews the lease immediately before the Pi run and again before `saveReview`, and stores `durablePreview: true`. Other providers and comment jobs stay on the existing path.
- Publish block (`src/worker/main.ts`, `src/worker/store.ts`): `/api/publish` answers `409 preview_not_publishable` when the stored review carries `durablePreview`, and `/api/jobs` reports the flag. The dashboard shows the preview notice and hides the publish action (`src/dashboard/components/ReviewDetail.tsx`, `src/dashboard/components/ReviewTable.tsx`).
- Adapter (`src/review/durable-runtime.ts`): one session lock per run directory, a `session.budget.sqlite` ledger with a `model_calls` row keyed by a hash of task, attempt and serialized request, a reservation before the provider request and a settlement of `actual_tokens` after the response, and resume from committed state.
- Tools and coverage (`src/review/durable-tools.ts`, `src/review/durable-review.ts`): read-only `list_changes`, `read_diff`, `read_source`, `search_source`; tool output is charged against `toolBytes` and a file counts as reviewed only when the served `read_diff` offsets cover every changed line, otherwise it stays unresolved and a clean verdict is withheld.
- Retention (`src/review/durable-retention.ts`): sweeps session directories older than 30 days under `DATA_DIR/durable-reviews`.
- Scripted replay (`src/review/evaluation/replay.ts`): a loopback OpenAI-compatible SSE server drives both engines over five fixtures (cross-file, config-only, documentation mismatch, Python, plus a clean control) and asserts no missed, unsupported or badly cited findings, no false clean result and no false finding on the clean control. It also checks that an answer with no diff evidence ends `incomplete` with zero files reviewed, and that the existing engine repeats one completed request when the second request is interrupted. Run it with `node --experimental-strip-types src/review/evaluation/cli.ts fixtures`.
- CLI preview (`src/worker/cli.ts`): `npm run review -- --base <sha> --head <sha> --durable-preview [--durable-generation N]`, enabled only when the configured provider is `opencode` with `OPENCODE_PLAN=go`; sessions go under `DATA_DIR/durable-reviews`.

Open blocker: the default tool budget is 180000 bytes (`defaultLimits.toolBytes` in `src/review/durable-review.ts`), while PR #23 and PR #24 need at least 1878071 and 2242732 served diff bytes. The scripted fixtures prove transport, tool round trips, citation handling and the budget/coverage accounting, not completion on the large snapshots, so the §4 rollout decision stays open.

## 4. Decide on rollout

Keep cross-commit reuse out of the first experiment. A later change can invalidate earlier conclusions through callers, tests or policy even when the reviewed file is unchanged. Test that case before sharing analysis across revisions.

If the checks pass, offer an opt-in preview with publishing disabled. Compare output on additional repositories, exercise the dashboard and CLI, and run the project gate. Verify reverting to the existing engine on a fresh run. Keep unsupported providers on the existing path. Decide on default adoption only after reviewing quality, latency, cost and recovery together.

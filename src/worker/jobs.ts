import { z } from 'zod';
import { dataDir, defaultProvider, getProvider, mode } from './config.ts';
import { join } from 'node:path';
import { answerThread, fetchRepository, publishReview, reportReviewCheck, supersedeReviewCheckFor, syncSummaryDescription, WorkerError } from './github.ts';
import { request } from './remote.ts';
import {
  getKnowledge, clearFailureReason, clearFilterReason, deleteFindingStatesByPrefix, getWorkerSetting, isPreferenceKeyManual,
  listFindingStates, listPreferences, purgeReviewsBefore, reviewFeedback, saveBadge, saveFailureReason, saveFilterReason,
  saveFindingStates, saveOverview, savePreferences, saveReview, settingsFor,
} from './store.ts';
import { errorDetail, redact } from './redact.ts';
import { recordReviewTimings, stageTimer } from './timings.ts';
import { badgeFacts } from './badge.ts';
import { runFlowcheckForJob, type FlowcheckHookResult } from './flowcheck-hook.ts';
import { keywordIndexPath, semanticRetriever, snapshotKey, updateSemanticIndex } from './semantic.ts';
import { ReviewEngineError, reviewPreflight, runReview } from '../review/index.ts';
import { severityCounts as countSeverities } from '../review/severity.ts';
import { repoKey, type FindingState, type Job, type LearnedPreference, type PriorFinding, type ReviewProgress, type ReviewStageName, type StoredReview } from './types.ts';
import { derivePreferences, type DerivedPreference } from '../review/preferences.ts';
import { retentionDays } from '../review/durable-retention.ts';
import { appendLiveModelText, clearLiveModel, recordLiveModelActivity, setLiveModelStage, startLiveModel, updateLiveModelBatchProgress, updateLiveModelReviewerProgress } from './live-model.ts';
import { parseReviewBatchChars, parseReviewBatchWorkers } from './config-schema.ts';
import { leaseHeartbeat } from './lease-heartbeat.ts';

const relatedSchema = z.record(z.string(), z.array(z.object({ label: z.string(), repositoryPath: z.string(), ref: z.string().optional() })).max(4));
const relatedRepositories = relatedSchema.parse(JSON.parse(process.env.REVIEW_RELATED_REPOS_JSON ?? '{}'));

export const runKey = (job: Job) => `${job.id}:${job.generation}`;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Keep the coordinator's diagnostic vocabulary smaller than the worker's.
// Provider bodies, prompts, and source excerpts never cross this boundary.
const coordinatorCodes = new Set([
  'git_fetch_failed', 'github_failed', 'github_installation_mismatch',
  'github_publish_rejected', 'invalid_repository', 'lease_expired',
  'provider_failed', 'provider_unavailable', 'provider_invalid_response',
  'publication_uncertain', 'repository_disabled', 'review_failed', 'stale_revision',
]);

function coordinatorCode(code: string) {
  const mapped = {
    provider_credentials: 'provider_failed',
    provider_quota: 'provider_unavailable',
    provider_response: 'provider_invalid_response',
    // The doctor owns the detail of these; Convex keeps the smaller vocabulary.
    github_auth_failed: 'github_failed',
    github_private_key: 'github_failed',
    convex_request_failed: 'review_failed',
    convex_not_configured: 'review_failed',
  }[code] ?? code;
  return coordinatorCodes.has(mapped) ? mapped : 'review_failed';
}

// Live progress belongs to the worker running this attempt. It never goes to Convex.
const activeReviews = new Map<string, { attempt: Job['attempts']; progress: ReviewProgress }>();
const activeReviewControllers = new Map<string, Set<AbortController>>();

const pullKey = (job: Pick<Job, 'repositoryId' | 'owner' | 'repo' | 'number'>) =>
  job.repositoryId === undefined ? `${job.owner}/${job.repo}#${job.number}`.toLowerCase() : `${job.repositoryId}:${job.number}`;

/** How many learned statements one review may carry into the prompt (T03). */
const learningsCap = 8;
/** The prompt's knowledge block never grows past this many entries. */
const knowledgeCap = 8;
const learningsTitle = 'Learnings from past reviews';

/**
 * How an earlier finding ended, from GitHub's thread flags and the reactions on
 * its comment. Precedence: `outdated` wins only when the thread is unresolved but
 * its line changed; a resolved thread is `addressed`, because the line moving no
 * longer says anything once the thread was closed. A resolved thread maintainers
 * down-voted is `dismissed`, which is the negative signal preferences read. Every
 * other thread is still `open`.
 */
function findingState(finding: PriorFinding, approval: number): FindingState {
  if (finding.resolved) return approval < 0 ? 'dismissed' : 'addressed';
  return finding.lineChanged ? 'outdated' : 'open';
}

/** Up-votes minus down-votes per finding comment URL, so one thread's reactions follow it. */
function approvalByUrl(feedback: Array<{ url: string; up: number; down: number }>) {
  return new Map(feedback.map(({ url, up, down }) => [url, up - down]));
}

/** The identity a review's own finding shares with the thread GitHub opened for it. */
const findingKey = (finding: { path: string; title: string }) => `${finding.path}:${finding.title.toLowerCase()}`;

/**
 * Merges what this run derived with what the repo already learned, then keeps
 * the strongest statements by absolute evidence so a strongly negative one is
 * not lost behind weak positives. A `manual` row is the maintainer's own
 * wording, so a derived statement never replaces it and the cap never drops
 * one; a key the maintainer deleted (`removed`) is not derived back at all.
 */
function mergePreferences(stored: LearnedPreference[], derived: DerivedPreference[], removed: ReadonlySet<string>) {
  const merged = new Map<string, DerivedPreference & { manual?: true }>(stored.map((preference) => [preference.key, {
    key: preference.key, statement: preference.statement, evidence: preference.evidence,
    // Only a manual row carries the flag, so a derived write stays flag-free.
    ...(preference.manual ? { manual: true as const } : {}),
  }]));
  for (const preference of derived) {
    if (merged.get(preference.key)?.manual || removed.has(preference.key)) continue;
    merged.set(preference.key, preference);
  }
  const byStrength = (a: DerivedPreference, b: DerivedPreference) =>
    Math.abs(b.evidence) - Math.abs(a.evidence) || a.key.localeCompare(b.key);
  const ordered = [...merged.values()].sort(byStrength);
  // A hand-written statement outranks a derived one even at zero evidence, since
  // nothing else here is the maintainer speaking for themselves.
  const kept = [...ordered.filter((preference) => preference.manual), ...ordered.filter((preference) => !preference.manual)]
    .slice(0, learningsCap);
  return kept.sort(byStrength);
}

/**
 * The retention sweep for the worker's own review rows (T25). It reads the same
 * setting the dashboard writes, falling back to the environment, and treats `0`
 * as "keep forever". The caller catches, so a store problem only logs and never
 * fails the review it runs beside.
 */
async function purgeExpiredReviews() {
  const days = retentionDays(getWorkerSetting('retentionDays') ?? process.env.REVIEW_RETENTION_DAYS);
  if (days > 0) purgeReviewsBefore(Date.now() - days * 86_400_000);
}

/** Stop an in-flight local review as soon as an authenticated close event lands. */
export function cancelActiveReviewForPull(repositoryId: number, number: number) {
  for (const controller of activeReviewControllers.get(`${repositoryId}:${number}`) ?? []) controller.abort();
}

export function reviewProgress(job: Job) {
  const active = activeReviews.get(runKey(job));
  return job.status === 'running' && active && active.attempt === job.attempts ? active.progress : undefined;
}

export async function processJob(job: Job) {
  const controller = new AbortController();
  const lease = { id: job.id, lease: job.lease };
  const label = `${job.owner}/${job.repo}#${job.number}`;
  const key = runKey(job);
  const progress: ReviewProgress = { stage: 'fetch', completed: [], automatic: false };
  const active = { attempt: job.attempts, progress };
  let durablePreviewRun = false;
  const activeForPull = activeReviewControllers.get(pullKey(job)) ?? new Set<AbortController>();
  activeForPull.add(controller);
  activeReviewControllers.set(pullKey(job), activeForPull);
  if (!job.commentId) {
    activeReviews.set(key, active);
    startLiveModel(key, job.attempts);
  }
  function beginStage(stage: ReviewStageName) {
    if (stage === progress.stage) return;
    progress.completed.push(progress.stage);
    progress.stage = stage;
    setLiveModelStage(key, stage);
  }
  const renew = async () => {
    if (controller.signal.aborted) throw new WorkerError('job_changed');
    await request('renew', lease);
  };
  const stopHeartbeat = leaseHeartbeat(renew, (code) => {
    console.error(`Review of ${label} stopped: its coordinator lease could not be renewed (${code}). Another claim will run it again.`);
    controller.abort();
  });
  try {
    const settings = settingsFor(job.owner, job.repo);
    const providerName = settings.provider ?? defaultProvider;
    const provider = getProvider(providerName);
    const configuredMode = settings.mode ?? mode;
    const durablePreview = !job.commentId && process.env.REVIEW_ENGINE === 'pi-durable-preview' &&
      providerName === 'opencode' && process.env.OPENCODE_PLAN === 'go';
    durablePreviewRun = durablePreview;
    const publicationMode = durablePreview ? 'preview' : configuredMode;
    progress.automatic = publicationMode === 'automatic';
    if (job.commentId) {
      beginStage('model');
      if (publicationMode === 'automatic') await answerThread(job, provider, controller.signal, renew);
      await request('finish', { ...lease, status: 'completed' });
      clearFailureReason(job.id);
      return;
    }
    const timer = stageTimer();
    const { previousDiscussion, checks, facts, ...snapshot } = await fetchRepository(job, controller.signal);
    timer.lap('fetch');
    beginStage('preflight');
    // Per-PR filters and the draft opt-in are decided here, before any index or
    // model work and before anything is published (P2-03, P2-04). A skipped pull
    // request finishes with the `filtered` outcome and the rule that matched.
    //
    // The draft state has two sources: the flag the webhook intake recorded on the
    // job, and the live pull. The live pull wins when it answers, so a draft that
    // was promoted to ready is reviewed without the opt-in. When the live pull
    // carries no draft field at all, the intake flag decides, so a draft is never
    // reviewed by accident.
    const draft = facts?.draft === true || (facts?.draft === undefined && job.draft === true);
    const skipped = await reviewPreflight({
      repositoryPath: snapshot.repositoryPath,
      head: job.head,
      policyRef: snapshot.policyRef,
      facts,
      draft,
      signal: controller.signal,
    });
    if (skipped) {
      saveFilterReason(job.id, skipped);
      clearFailureReason(job.id);
      await request('finish', { ...lease, status: 'filtered', draft: job.draft === true });
      return;
    }
    // A rerun that no longer matches its filters must not keep the old reason.
    clearFilterReason(job.id);
    // Retention runs beside the review and must never fail it: a store problem only logs.
    await purgeExpiredReviews().catch((error) => {
      console.warn(`Old reviews could not be purged (${redact(errorDetail(error))}).`);
    });
    const repository = repoKey(job.owner, job.repo);
    // A failed read is not evidence that the findings are gone: the comments still
    // exist on GitHub, so this run leaves the rows it already holds untouched
    // rather than sweeping the `pending:` placeholders and saving nothing over them.
    if (!previousDiscussion.readFailed) {
      const approval = approvalByUrl(previousDiscussion.feedback);
      const priorFindings = previousDiscussion.findings ?? [];
      // A finding this run posted earlier is keyed `pending:` until GitHub exposes
      // its discussion URL. Now that the real URL is known, that placeholder row is
      // replaced rather than left beside it as a second entry for one finding.
      deleteFindingStatesByPrefix(repository, `pending:${repository}#${job.number}:`);
      // Persist how each earlier finding stands before the model looks at the diff,
      // so a state this run cannot re-derive (a dismissed thread) survives.
      saveFindingStates(repository, priorFindings.map((finding) => ({
        ...finding,
        state: findingState(finding, approval.get(finding.url) ?? 0),
      })));
    }
    const indexPath = keywordIndexPath(job.owner, job.repo);
    beginStage('index');
    if (!durablePreview) await updateSemanticIndex(job.owner, job.repo, snapshot, { signal: controller.signal });
    const notes = getKnowledge(job.owner, job.repo);
    const feedback = reviewFeedback(job.owner, job.repo, previousDiscussion.feedback);
    const knowledge = notes ? [{ title: 'Maintainer notes', content: notes }] : [];
    if (feedback.length) knowledge.push({ title: 'Prior review feedback (up/down counts)', content: JSON.stringify(feedback) });
    const stored = listPreferences(repository);
    const derived = derivePreferences({ findings: listFindingStates(repository), feedback: previousDiscussion.feedback });
    // A key whose manual row the maintainer deleted stays deleted, however strong
    // the evidence gets; only a manual edit brings it back.
    const removed = new Set(derived.map(({ key }) => key).filter((key) => isPreferenceKeyManual(repository, key)));
    const learnings = mergePreferences(stored, derived, removed);
    savePreferences(repository, learnings);
    if (learnings.length) {
      knowledge.push({ title: learningsTitle, content: learnings.map(({ statement }) => statement).join('\n') });
    }
    // The engine appends policy and repository knowledge after this block, so the
    // block is bounded from the tail: learnings are the newest and least
    // authoritative entry, so they are what goes if it ever overflows.
    while (knowledge.length > knowledgeCap) {
      const learningsAt = knowledge.findLastIndex((entry) => entry.title === learningsTitle);
      if (learningsAt >= 0) knowledge.splice(learningsAt, 1);
      else knowledge.pop();
    }
    // `leaseHeartbeat` renews on an interval, but a heartbeat that has not fired
    // yet is not proof the lease is still ours: a fetched snapshot only shows the
    // coordinator accepted a claim at some earlier moment. Renew explicitly before
    // committing to the model run so a lease lost mid-review is caught here rather
    // than after the work.
    if (durablePreview) await renew();
    const result = await runReview({
      ...snapshot, provider, signal: controller.signal,
      ...(durablePreview ? {
        durable: {
          storageRoot: join(dataDir, 'durable-reviews'),
          scope: JSON.stringify([repoKey(job.owner, job.repo), job.id]),
          generation: job.generation,
        },
      } : {}),
      indexPath,
      // Hybrid retrieval when an embedding provider is configured; keyword search otherwise.
      semantic: durablePreview ? undefined : semanticRetriever(job.owner, job.repo, snapshotKey(snapshot.head)),
      knowledge,
      relatedRepositories: relatedRepositories[repoKey(job.owner, job.repo)] ?? [],
      extras: process.env.REVIEW_EXTRAS === 'true',
      batchConcurrency: parseReviewBatchWorkers(process.env.REVIEW_BATCH_WORKERS),
      batchChars: parseReviewBatchChars(process.env.REVIEW_BATCH_CHARS),
      onModelText: (text, reset, channel) => appendLiveModelText(key, text, reset === true, job.attempts, channel),
      onModelActivity: () => recordLiveModelActivity(key),
      onModelBatchProgress: (batchProgress) => updateLiveModelBatchProgress(key, batchProgress),
      onReviewerProgress: (reviewerProgress) => updateLiveModelReviewerProgress(key, reviewerProgress),
      record: (name, ms) => {
        timer.record(name, ms);
        // The engine reports index before the model request and model before the
        // worker publishes, so this keeps the failure stage accurate.
        if (name === 'index') beginStage('model');
        if (name === 'model') beginStage('save');
      },
    });
    beginStage('save');
    const seen = new Set(previousDiscussion.unresolved.map((entry) => `${entry.path}:${entry.title.toLowerCase()}`));
    result.findings = result.findings.filter((entry) => !seen.has(`${entry.path}:${entry.title.toLowerCase()}`));
    const finalReview: StoredReview = {
      ...result, ...(durablePreview ? { durablePreview: true } : {}),
      unresolved: previousDiscussion.unresolved.map(({ path, title, url }) => ({ path, title, url })), checks,
    };
    // As above: the interval heartbeat may not have fired since the review began,
    // so renew immediately before the save rather than trusting a stale lease.
    await renew();
    saveReview(key, finalReview);
    // After the save the review's own findings are what this run posts. Their
    // discussion URLs do not exist until GitHub accepts the review, so each row is
    // keyed by the pull request and the finding's own heading (`pending:`) and
    // recorded `open`; the next read of the threads supplies the real URLs.
    saveFindingStates(repository, result.findings.map((entry) => ({
      url: `pending:${repository}#${job.number}:${findingKey(entry)}`,
      path: entry.path,
      title: entry.title,
      severity: entry.severity,
      resolved: false,
      lineChanged: false,
      state: 'open' as const,
    })));
    // Badge facts stay local and PR-scoped, so the badge does not depend on the
    // 100-job coordinator history window (P1-10).
    saveBadge(job.owner, job.repo, job.number, badgeFacts(finalReview));
    if (result.knowledgeOverview) saveOverview(job.owner, job.repo, result.knowledgeOverview);
    const allFindings = [...result.findings, ...result.outsideDiff];
    const findingCount = allFindings.length;
    const severityCounts = countSeverities(allFindings);
    // The publish stage starts after the engine reported index and model, so the
    // boundary is reset before it is measured (P2-01).
    timer.mark();
    if (progress.automatic) beginStage('publish');
    const reviewId = publicationMode === 'automatic' && findingCount
      ? await publishReview(job, finalReview, renew)
      : undefined;
    // A clean review posts no inline review, but it still has to clear a summary
    // that an earlier failing review wrote into the PR description (P1-09).
    if (publicationMode === 'automatic' && !findingCount && finalReview.summarySettings && finalReview.summarySettings.target !== 'review') {
      await syncSummaryDescription(job, finalReview, renew);
    }
    // A clean automatic review posts no inline review, so nothing has published a
    // check run for this head yet (P2-02).
    if (publicationMode === 'automatic' && !findingCount) await reportReviewCheck(job, finalReview);
    if (reviewId !== undefined || publicationMode === 'automatic') timer.lap('publish');
    // Stage timings are worker data: Convex receives counts and codes only (P2-01).
    timer.timings.total = timer.elapsed();
    recordReviewTimings(job, timer.timings);
    // Flowcheck runs only after the review is published. It never fails the review (09-flowcheck.md).
    let flowcheck: FlowcheckHookResult | undefined;
    if (publicationMode === 'automatic') {
      try {
        flowcheck = await runFlowcheckForJob(job, {
          repositoryPath: snapshot.repositoryPath,
          baseSha: snapshot.policyRef,
          headSha: job.head,
          overrides: settings.flowcheck,
        }, { signal: controller.signal });
      } catch (error) {
        console.error(`Flowcheck for ${label} failed; the review is unaffected: ${redact(errorDetail(error))}`);
      }
    }
    await request('finish', {
      ...lease, status: 'completed', findingCount, severityCounts, reviewId,
      ...(flowcheck === undefined ? {} : {
        flowcheckStatus: flowcheck.flowcheckStatus,
        flowcheckFlowCount: flowcheck.flowcheckFlowCount,
        flowcheckPassedCount: flowcheck.flowcheckPassedCount,
      }),
    });
    clearFailureReason(job.id);
  } catch (error) {
    if (controller.signal.aborted) return;
    const disposition = error instanceof WorkerError ? error
      : error instanceof ReviewEngineError ? new WorkerError(error.code, ['provider_unavailable', 'provider_quota'].includes(error.code), error.detail)
      : new WorkerError(error instanceof Error && error.message === 'provider_unavailable' ? 'provider_unavailable' : 'review_failed', true, errorDetail(error));
    if (disposition.code === 'job_changed') return;
    // The operator-facing reason: which stage, which code, and the provider's or
    // API's own message. Secrets are stripped; the coordinator only gets the code.
    const detail = redact(disposition.detail ?? '');
    const reason = `failed at ${progress.stage}: ${disposition.code}${detail && detail !== disposition.code ? ` — ${detail}` : ''}`;
    saveFailureReason(job.id, reason);
    console.error(
      `Review of ${label} ${reason}. ` +
      (disposition.retry ? 'The coordinator will retry it.' : 'It will not be retried; fix the configuration and rerun.'),
    );
    // A newer head replaced this revision: close the older head's check run so
    // the pull request does not keep a stale verdict (P2-02).
    if (disposition.code === 'stale_revision' && !durablePreviewRun) await supersedeReviewCheckFor(job);
    try {
      await request('finish', {
        ...lease,
        status: disposition.code === 'stale_revision' ? 'superseded' : disposition.retry ? 'retry' : 'failed',
        errorCode: coordinatorCode(disposition.code),
      });
    } catch {
      // The lease expires in Convex and another claim will recover the job.
      console.error(`Worker could not report the failed review of ${label}. Check the coordinator connection.`);
    }
  } finally {
    stopHeartbeat();
    if (activeReviews.get(key) === active) activeReviews.delete(key);
    activeForPull.delete(controller);
    if (!activeForPull.size) activeReviewControllers.delete(pullKey(job));
    clearLiveModel(key);
  }
}

export function runWorker(signal: AbortSignal) {
  void (async () => {
    while (!signal.aborted) {
      try {
        const job = await request<Job | null>('claim');
        if (job) {
          await processJob(job);
          continue;
        }
      } catch (error) {
        if (!signal.aborted) console.error(`Worker could not reach the review coordinator (${redact(errorDetail(error))}). Retrying.`);
      }
      await wait(15_000);
    }
  })();
}

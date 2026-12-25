import { z } from 'zod';
import { dataDir, defaultProvider, getProvider, mode } from './config.ts';
import { join } from 'node:path';
import { answerThread, fetchRepository, publishReview, reportReviewCheck, supersedeReviewCheckFor, syncSummaryDescription, WorkerError } from './github.ts';
import { request } from './remote.ts';
import {
  getKnowledge, clearFailureReason, clearFilterReason, reviewFeedback, saveBadge, saveFailureReason, saveFilterReason,
  saveOverview, saveReview, settingsFor,
} from './store.ts';
import { errorDetail, redact } from './redact.ts';
import { recordReviewTimings, stageTimer } from './timings.ts';
import { badgeFacts } from './badge.ts';
import { runFlowcheckForJob, type FlowcheckHookResult } from './flowcheck-hook.ts';
import { keywordIndexPath, semanticRetriever, snapshotKey, updateSemanticIndex } from './semantic.ts';
import { ReviewEngineError, reviewPreflight, runReview } from '../review/index.ts';
import { severityCounts as countSeverities } from '../review/severity.ts';
import { repoKey, type Job, type ReviewProgress, type ReviewStageName, type StoredReview } from './types.ts';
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
    const indexPath = keywordIndexPath(job.owner, job.repo);
    beginStage('index');
    if (!durablePreview) await updateSemanticIndex(job.owner, job.repo, snapshot, { signal: controller.signal });
    const notes = getKnowledge(job.owner, job.repo);
    const feedback = reviewFeedback(job.owner, job.repo, previousDiscussion.feedback);
    const knowledge = notes ? [{ title: 'Maintainer notes', content: notes }] : [];
    if (feedback.length) knowledge.push({ title: 'Prior review feedback (up/down counts)', content: JSON.stringify(feedback) });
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
    await renew();
    saveReview(key, finalReview);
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

import { z } from 'zod';
import { defaultProvider, getProvider, mode } from './config.ts';
import { answerThread, fetchRepository, publishReview, reportReviewCheck, supersedeReviewCheckFor, syncSummaryDescription, WorkerError } from './github.ts';
import { request } from './remote.ts';
import { getKnowledge, clearFilterReason, reviewFeedback, saveBadge, saveFilterReason, saveOverview, saveReview, settingsFor } from './store.ts';
import { recordReviewTimings, stageTimer } from './timings.ts';
import { badgeFacts } from './badge.ts';
import { keywordIndexPath, semanticRetriever, snapshotKey, updateSemanticIndex } from './semantic.ts';
import { ReviewEngineError, reviewPreflight, runReview } from '../review/index.ts';
import { severityCounts as countSeverities } from '../review/severity.ts';
import { repoKey, type Job, type StoredReview } from './types.ts';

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
  }[code] ?? code;
  return coordinatorCodes.has(mapped) ? mapped : 'review_failed';
}

export async function processJob(job: Job) {
  const controller = new AbortController();
  const lease = { id: job.id, lease: job.lease };
  const renew = async () => {
    if (controller.signal.aborted) throw new WorkerError('job_changed');
    await request('renew', lease);
  };
  const heartbeat = setInterval(() => void renew().catch(() => controller.abort()), 25_000);
  try {
    const settings = settingsFor(job.owner, job.repo);
    const provider = getProvider(settings.provider ?? defaultProvider);
    const publicationMode = settings.mode ?? mode;
    if (job.commentId) {
      if (publicationMode === 'automatic') await answerThread(job, provider, controller.signal, renew);
      await request('finish', { ...lease, status: 'completed' });
      return;
    }
    const timer = stageTimer();
    const { previousDiscussion, checks, facts, ...snapshot } = await fetchRepository(job, controller.signal);
    timer.lap('fetch');
    // Per-PR filters and the draft opt-in are decided here, before any index or
    // model work and before anything is published (P2-03, P2-04). A skipped pull
    // request finishes with the `filtered` outcome and the rule that matched.
    const skipped = await reviewPreflight({
      repositoryPath: snapshot.repositoryPath,
      head: job.head,
      policyRef: snapshot.policyRef,
      facts,
      draft: facts?.draft === true,
      signal: controller.signal,
    });
    if (skipped) {
      saveFilterReason(job.id, skipped);
      await request('finish', { ...lease, status: 'filtered', draft: job.draft === true });
      return;
    }
    // A rerun that no longer matches its filters must not keep the old reason.
    clearFilterReason(job.id);
    const indexPath = keywordIndexPath(job.owner, job.repo);
    // Optional and worker-local. Failures are logged and leave FTS5 as the only retrieval.
    await updateSemanticIndex(job.owner, job.repo, snapshot, { signal: controller.signal });
    const notes = getKnowledge(job.owner, job.repo);
    const feedback = reviewFeedback(job.owner, job.repo, previousDiscussion.feedback);
    const knowledge = notes ? [{ title: 'Maintainer notes', content: notes }] : [];
    if (feedback.length) knowledge.push({ title: 'Prior review feedback (up/down counts)', content: JSON.stringify(feedback) });
    const result = await runReview({
      ...snapshot, provider, signal: controller.signal,
      indexPath,
      // Hybrid retrieval when an embedding provider is configured; keyword search otherwise.
      semantic: semanticRetriever(job.owner, job.repo, snapshotKey(snapshot.head)),
      knowledge,
      relatedRepositories: relatedRepositories[repoKey(job.owner, job.repo)] ?? [],
      extras: process.env.REVIEW_EXTRAS === 'true',
      record: timer.record,
    });
    const seen = new Set(previousDiscussion.unresolved.map((entry) => `${entry.path}:${entry.title.toLowerCase()}`));
    result.findings = result.findings.filter((entry) => !seen.has(`${entry.path}:${entry.title.toLowerCase()}`));
    const finalReview: StoredReview = {
      ...result, unresolved: previousDiscussion.unresolved.map(({ path, title, url }) => ({ path, title, url })), checks,
    };
    await renew();
    saveReview(runKey(job), finalReview);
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
    await request('finish', { ...lease, status: 'completed', findingCount, severityCounts, reviewId });
  } catch (error) {
    if (controller.signal.aborted) return;
    const disposition = error instanceof WorkerError ? error
      : error instanceof ReviewEngineError ? new WorkerError(error.code, ['provider_unavailable', 'provider_quota'].includes(error.code))
      : new WorkerError(error instanceof Error && error.message === 'provider_unavailable' ? 'provider_unavailable' : 'review_failed', true);
    if (disposition.code === 'job_changed') return;
    // A newer head replaced this revision: close the older head's check run so
    // the pull request does not keep a stale verdict (P2-02).
    if (disposition.code === 'stale_revision') await supersedeReviewCheckFor(job);
    try {
      await request('finish', {
        ...lease,
        status: disposition.code === 'stale_revision' ? 'superseded' : disposition.retry ? 'retry' : 'failed',
        errorCode: coordinatorCode(disposition.code),
      });
    } catch {
      // The lease expires in Convex and another claim will recover the job.
      console.error('Worker could not report a failed review. Check the coordinator connection.');
    }
  } finally {
    clearInterval(heartbeat);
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
      } catch {
        if (!signal.aborted) console.error('Worker could not reach the review coordinator. Retrying.');
      }
      await wait(15_000);
    }
  })();
}

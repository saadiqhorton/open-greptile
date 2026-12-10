import { z } from 'zod';
import { defaultProvider, getProvider, mode } from './config.ts';
import { answerThread, fetchRepository, publishReview, syncSummaryDescription, WorkerError } from './github.ts';
import { request } from './remote.ts';
import { getKnowledge, reviewFeedback, saveBadge, saveOverview, saveReview, settingsFor } from './store.ts';
import { badgeFacts } from './badge.ts';
import { keywordIndexPath, semanticRetriever, snapshotKey, updateSemanticIndex } from './semantic.ts';
import { ReviewEngineError, runReview } from '../review/index.ts';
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
    const { previousDiscussion, checks, ...snapshot } = await fetchRepository(job, controller.signal);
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
    const reviewId = publicationMode === 'automatic' && findingCount
      ? await publishReview(job, finalReview, renew)
      : undefined;
    // A clean review posts no inline review, but it still has to clear a summary
    // that an earlier failing review wrote into the PR description (P1-09).
    if (publicationMode === 'automatic' && !findingCount && finalReview.summarySettings && finalReview.summarySettings.target !== 'review') {
      await syncSummaryDescription(job, finalReview, renew);
    }
    await request('finish', { ...lease, status: 'completed', findingCount, severityCounts, reviewId });
  } catch (error) {
    if (controller.signal.aborted) return;
    const disposition = error instanceof WorkerError ? error
      : error instanceof ReviewEngineError ? new WorkerError(error.code, ['provider_unavailable', 'provider_quota'].includes(error.code))
      : new WorkerError(error instanceof Error && error.message === 'provider_unavailable' ? 'provider_unavailable' : 'review_failed', true);
    if (disposition.code === 'job_changed') return;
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

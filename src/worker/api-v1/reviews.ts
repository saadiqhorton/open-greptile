import { z } from 'zod';
import { isSeverity } from '../../review/severity.ts';
import { loadReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { paginate } from './pagination.ts';
import { ApiProblem } from './problem.ts';
import type { ApiRoute } from './router.ts';
import { parseRemoteUrl, repositoryIdFor } from './routes.ts';
import { createdReviewHeaders, findCreatedReview, findCreatedReviewFindings, listCreatedReviews, retryAfterSince } from './review-create.ts';

// Same key as `runKey` in jobs.ts. Importing jobs.ts would load GitHub, flowcheck and the review
// engine, so the format is copied here; keep the two in step.
const runKey = (job: Job) => `${job.id}:${job.generation}`;

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

const reviewStatuses = ['PENDING', 'REVIEWING_FILES', 'GENERATING_SUMMARY', 'COMPLETED', 'FAILED', 'SKIPPED'] as const;
export type ReviewStatus = (typeof reviewStatuses)[number];

const codeReviewsQuery = z.strictObject({
  status: z.enum(reviewStatuses).optional(),
  remoteUrl: z.string().min(1).max(2048).optional(),
  repositoryId: z.string().min(1).max(256).optional(),
  pageSize: z.string().optional(),
  cursor: z.string().max(64).optional(),
});

const findingsQuery = z.strictObject({
  reviewId: z.string().min(1).max(256).optional(),
  repositoryId: z.string().min(1).max(256).optional(),
  mergeRequestKey: z.string().min(1).max(255).optional(),
  pageSize: z.string().optional(),
  cursor: z.string().max(64).optional(),
});

type CodeReviewsQuery = z.infer<typeof codeReviewsQuery>;
type FindingsQuery = z.infer<typeof findingsQuery>;

/**
 * Worker job status to the documented review status. A running job has no stage on the job
 * record, so every running job reports REVIEWING_FILES and GENERATING_SUMMARY is never produced.
 * `cancelled` and `superseded` never ran to completion, so they report SKIPPED; a retry waits to run again.
 */
function reviewStatusOf(job: Job): ReviewStatus | null {
  switch (job.status) {
    case 'queued': return 'PENDING';
    case 'retry': return 'PENDING';
    case 'running': return 'REVIEWING_FILES';
    case 'completed': return 'COMPLETED';
    case 'failed': return 'FAILED';
    case 'filtered': return 'SKIPPED';
    case 'cancelled':
    case 'superseded': return 'SKIPPED';
    default: return null;
  }
}

/** A comment-reply job answers in its thread and never starts a review, so it is not a review. */
function isCommentReply(job: Job): boolean {
  return job.commentId !== undefined;
}

/** `result` is present only on a completed review; `body` is the summary and the score is 0-5 or null. */
function resultOf(status: ReviewStatus | null, review: StoredReview | undefined) {
  if (status !== 'COMPLETED' || !review) return null;
  return { body: review.summary, confidenceScore: review.confidence ?? null };
}

/**
 * Inline findings, then the ones outside the diff, in the order the review stored them.
 * API-29 severity: P0 is a critical runtime or security issue, P1 a likely bug, P2 a style or best-practice suggestion.
 */
function findingsOf(reviewId: string, review: Pick<StoredReview, 'findings' | 'outsideDiff'> | undefined) {
  if (!review) return [];
  return [...review.findings, ...review.outsideDiff].map((finding) => ({
    reviewId,
    filePath: finding.path,
    lineStart: finding.line,
    title: finding.title,
    body: finding.body,
    // Reviews stored before P1-05 are migrated on read; anything else reports null, never a guess.
    severity: isSeverity(finding.severity) ? finding.severity : null,
  }));
}

/** API-69: a cancelled job is SKIPPED with CANCELLED; every other review carries null. A filtered job has no reason in the three documented values yet. */
function listItem(job: Job) {
  const status = reviewStatusOf(job);
  const review = loadReview(runKey(job));
  return {
    id: job.id,
    status,
    owner: job.owner,
    repo: job.repo,
    number: job.number,
    head: job.head,
    createdAt: job.createdAt,
    skipReason: job.status === 'cancelled' ? 'CANCELLED' : null,
    // API-62: a review shows BASE while PENDING, then the tier it ran at; no stored tier reads as BASE.
    tier: status === 'PENDING' ? 'BASE' : review?.tier ?? 'BASE',
    confidenceScore: resultOf(status, review)?.confidenceScore ?? null,
  };
}

function detailOf(job: Job) {
  const status = reviewStatusOf(job);
  const review = loadReview(runKey(job));
  return {
    id: job.id,
    status,
    owner: job.owner,
    repo: job.repo,
    number: job.number,
    head: job.head,
    createdAt: job.createdAt,
    skipReason: job.status === 'cancelled' ? 'CANCELLED' : null,
    tier: status === 'PENDING' ? 'BASE' : review?.tier ?? 'BASE',
    result: resultOf(status, review),
    findings: findingsOf(job.id, review),
  };
}

/**
 * A rerun does not repeat findings that are still open, so every run of a job counts, newest run first and each run's
 * findings in the order it stored them. A finding a newer run reports at the same place is left out of the older ones.
 */
function everyRun(job: Job): Pick<StoredReview, 'findings' | 'outsideDiff'> {
  const merged: StoredReview['outsideDiff'] = [];
  const seen = new Set<string>();
  const place = (finding: { path: string; line: number; title: string }) => `${finding.path}:${finding.line}:${finding.title}`;
  for (let generation = job.generation; generation >= 1; generation--) {
    const review = loadReview(runKey({ ...job, generation }));
    if (!review) continue;
    const fresh = [...review.findings, ...review.outsideDiff].filter((finding) => !seen.has(place(finding)));
    merged.push(...fresh);
    for (const finding of fresh) seen.add(place(finding));
  }
  // One list, so a later concatenation cannot reorder an older inline finding ahead of a newer one.
  return { findings: [], outsideDiff: merged };
}

/**
 * API-38: the findings of one merge request's reviews, newest review first and each review's
 * findings in the order it stored them. Jobs and created reviews both count.
 */
function mergeRequestFindings(jobs: Job[], repositoryId: string, mergeRequestKey: string) {
  const runs = [
    ...jobs
      .filter((job) => !isCommentReply(job) && repositoryIdFor(job) === repositoryId && String(job.number) === mergeRequestKey)
      .map((job) => ({ id: job.id, createdAt: job.createdAt, stored: everyRun(job) })),
    ...listCreatedReviews()
      .filter((review) => review.repositoryId === repositoryId && review.number !== null && String(review.number) === mergeRequestKey)
      .map((review) => ({ id: review.id, createdAt: Date.parse(review.createdAt), stored: findCreatedReviewFindings(review.id) })),
  ];
  return runs
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
    .flatMap((run) => findingsOf(run.id, run.stored));
}

/**
 * API-37 and API-39: a findings request names exactly one selector. A reviewId selects one review;
 * repositoryId with mergeRequestKey selects a merge request. customRuleId has no data, so it is refused.
 */
function findingsSelector(q: FindingsQuery): { reviewId: string } | { repositoryId: string; mergeRequestKey: string } {
  if (q.reviewId !== undefined) {
    if (q.repositoryId !== undefined || q.mergeRequestKey !== undefined) {
      throw new ApiProblem(400, 'bad_request', 'Bad request', 'reviewId cannot be combined with repositoryId or mergeRequestKey.');
    }
    return { reviewId: q.reviewId };
  }
  if (q.mergeRequestKey !== undefined && q.repositoryId === undefined) {
    throw new ApiProblem(400, 'bad_request', 'Bad request', 'mergeRequestKey requires repositoryId.');
  }
  if (q.repositoryId === undefined || q.mergeRequestKey === undefined) {
    throw new ApiProblem(400, 'bad_request', 'Bad request', 'Give reviewId, or repositoryId with mergeRequestKey; customRuleId is not supported.');
  }
  return { repositoryId: q.repositoryId, mergeRequestKey: q.mergeRequestKey };
}

/**
 * The review routes. The job source is the dashboard's own history, passed in so this module
 * stays free of worker side effects. A review's id is its job id.
 */
export function reviewRoutes(deps: { jobs: () => Promise<Job[]> }): ApiRoute[] {
  return [
    {
      method: 'GET',
      path: '/v1/code-reviews',
      query: codeReviewsQuery,
      handler: async ({ query }) => {
        const q = query as CodeReviewsQuery;
        // API-32: a remoteUrl that is not a recognised GitHub URL matches nothing, so the page is empty.
        const remote = q.remoteUrl === undefined ? undefined : parseRemoteUrl(q.remoteUrl);
        const unrecognisedRemote = q.remoteUrl !== undefined && remote === undefined;
        // Jobs and created reviews share one newest-first list; the id breaks ties so the order is stable across calls.
        const entries = [
          ...(await deps.jobs()).filter((job) => !isCommentReply(job)).map((job) => ({ id: job.id, createdAt: job.createdAt, status: reviewStatusOf(job), owner: job.owner, repo: job.repo, repositoryId: repositoryIdFor(job), render: () => listItem(job) })),
          ...listCreatedReviews().map((review) => ({ id: review.id, createdAt: Date.parse(review.createdAt), status: review.status, owner: review.owner, repo: review.repo, repositoryId: review.repositoryId, render: () => review })),
        ]
          .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
          .filter((entry) => q.status === undefined || entry.status === q.status)
          .filter((entry) => !unrecognisedRemote && (remote === undefined || (entry.owner.toLowerCase() === remote.owner && entry.repo.toLowerCase() === remote.repo)))
          .filter((entry) => q.repositoryId === undefined || entry.repositoryId === q.repositoryId);
        const page = paginate(entries, {
          pageSize: q.pageSize,
          cursor: q.cursor,
          defaultSize: DEFAULT_PAGE_SIZE,
          max: MAX_PAGE_SIZE,
          scope: `code-reviews?status=${q.status ?? ''}&remoteUrl=${q.remoteUrl ?? ''}&repositoryId=${q.repositoryId ?? ''}`,
        });
        return { status: 200, body: { items: page.items.map((entry) => entry.render()), nextCursor: page.nextCursor } };
      },
    },
    {
      method: 'GET',
      path: '/v1/code-reviews/:id',
      handler: async ({ params }) => {
        // Created reviews answer with Retry-After while they run, so clients poll at the documented interval.
        const created = findCreatedReview(params.id);
        if (created) {
          const body = { ...created, findings: findingsOf(created.id, findCreatedReviewFindings(created.id)) };
          return { status: 200, body, headers: createdReviewHeaders(params.id) };
        }
        const job = (await deps.jobs()).find((entry) => entry.id === params.id && !isCommentReply(entry));
        if (!job) throw new ApiProblem(404, 'not_found', 'Not found', 'No code review has this id.');
        // API-67: a job still queued or running answers with the same Retry-After a created review does.
        const status = reviewStatusOf(job);
        const retryAfter = status === 'PENDING' || status === 'REVIEWING_FILES' ? retryAfterSince(job.createdAt) : undefined;
        const headers: Record<string, string> = {};
        if (retryAfter !== undefined) headers['retry-after'] = String(retryAfter);
        return { status: 200, body: detailOf(job), headers };
      },
    },
    {
      method: 'GET',
      path: '/v1/findings',
      query: findingsQuery,
      handler: async ({ query }) => {
        const q = query as FindingsQuery;
        const selector = findingsSelector(q);
        if ('mergeRequestKey' in selector) {
          const page = paginate(mergeRequestFindings(await deps.jobs(), selector.repositoryId, selector.mergeRequestKey), {
            pageSize: q.pageSize,
            cursor: q.cursor,
            defaultSize: DEFAULT_PAGE_SIZE,
            max: MAX_PAGE_SIZE,
            scope: `findings?repositoryId=${selector.repositoryId}&mergeRequestKey=${selector.mergeRequestKey}`,
          });
          return { status: 200, body: { items: page.items, nextCursor: page.nextCursor } };
        }
        const reviewId = selector.reviewId;
        // A created review keeps its findings with its record; a job's are in its run's stored review.
        const created = findCreatedReviewFindings(reviewId);
        const job = created ? undefined : (await deps.jobs()).find((entry) => entry.id === reviewId && !isCommentReply(entry));
        if (!created && !job) throw new ApiProblem(404, 'not_found', 'Not found', 'No code review has this id.');
        const stored = created ?? (job ? loadReview(runKey(job)) : undefined);
        const page = paginate(findingsOf(reviewId, stored), {
          pageSize: q.pageSize,
          cursor: q.cursor,
          defaultSize: DEFAULT_PAGE_SIZE,
          max: MAX_PAGE_SIZE,
          scope: `findings?reviewId=${reviewId}`,
        });
        return { status: 200, body: { items: page.items, nextCursor: page.nextCursor } };
      },
    },
  ];
}

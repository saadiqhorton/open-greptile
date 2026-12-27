import { z } from 'zod';
import { isSeverity } from '../../review/severity.ts';
import { loadReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { paginate } from './pagination.ts';
import { ApiProblem } from './problem.ts';
import type { ApiRoute } from './router.ts';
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
  pageSize: z.string().optional(),
  cursor: z.string().max(64).optional(),
});

const findingsQuery = z.strictObject({
  reviewId: z.string().min(1).max(256),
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

/** Inline findings, then the ones outside the diff, in the order the review stored them. */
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

/** A cancelled job is SKIPPED with the reason a created review gives, so clients can tell it apart. */
const cancellation = (job: Job) => (job.status === 'cancelled' ? { skipReason: 'CANCELLED' as const } : {});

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
    ...cancellation(job),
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
    ...cancellation(job),
    result: resultOf(status, review),
    findings: findingsOf(job.id, review),
  };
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
        // Jobs and created reviews share one newest-first list; the id breaks ties so the order is stable across calls.
        const entries = [
          ...(await deps.jobs()).filter((job) => !isCommentReply(job)).map((job) => ({ id: job.id, createdAt: job.createdAt, status: reviewStatusOf(job), render: () => listItem(job) })),
          ...listCreatedReviews().map((review) => ({ id: review.id, createdAt: Date.parse(review.createdAt), status: review.status, render: () => review })),
        ]
          .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
          .filter((entry) => q.status === undefined || entry.status === q.status);
        const page = paginate(entries, {
          pageSize: q.pageSize,
          cursor: q.cursor,
          defaultSize: DEFAULT_PAGE_SIZE,
          max: MAX_PAGE_SIZE,
          scope: `code-reviews?status=${q.status ?? ''}`,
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
        // A created review keeps its findings with its record; a job's are in its run's stored review.
        const created = findCreatedReviewFindings(q.reviewId);
        const job = created ? undefined : (await deps.jobs()).find((entry) => entry.id === q.reviewId && !isCommentReply(entry));
        if (!created && !job) throw new ApiProblem(404, 'not_found', 'Not found', 'No code review has this id.');
        const stored = created ?? (job ? loadReview(runKey(job)) : undefined);
        const page = paginate(findingsOf(q.reviewId, stored), {
          pageSize: q.pageSize,
          cursor: q.cursor,
          defaultSize: DEFAULT_PAGE_SIZE,
          max: MAX_PAGE_SIZE,
          scope: `findings?reviewId=${q.reviewId}`,
        });
        return { status: 200, body: { items: page.items, nextCursor: page.nextCursor } };
      },
    },
  ];
}

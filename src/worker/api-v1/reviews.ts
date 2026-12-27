import { z } from 'zod';
import { isSeverity } from '../../review/severity.ts';
import { loadReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { paginate } from './pagination.ts';
import { ApiProblem } from './problem.ts';
import type { ApiRoute } from './router.ts';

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
 * `cancelled` and `superseded` have no documented equivalent and report null.
 */
function reviewStatusOf(job: Job): ReviewStatus | null {
  switch (job.status) {
    case 'queued': return 'PENDING';
    case 'running': return 'REVIEWING_FILES';
    case 'completed': return 'COMPLETED';
    case 'failed': return 'FAILED';
    case 'filtered': return 'SKIPPED';
    default: return null;
  }
}

/** `result` is present only on a completed review; `body` is the summary and the score is 0-5 or null. */
function resultOf(status: ReviewStatus | null, review: StoredReview | undefined) {
  if (status !== 'COMPLETED' || !review) return null;
  return { body: review.summary, confidenceScore: review.confidence ?? null };
}

/** Inline findings, then the ones outside the diff, in the order the review stored them. */
function findingsOf(reviewId: string, review: StoredReview | undefined) {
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
        // Newest first; the id breaks ties so the order is stable across calls.
        const jobs = [...(await deps.jobs())]
          .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
          .filter((job) => q.status === undefined || reviewStatusOf(job) === q.status);
        const page = paginate(jobs, {
          pageSize: q.pageSize,
          cursor: q.cursor,
          defaultSize: DEFAULT_PAGE_SIZE,
          max: MAX_PAGE_SIZE,
          scope: `code-reviews?status=${q.status ?? ''}`,
        });
        return { status: 200, body: { items: page.items.map(listItem), nextCursor: page.nextCursor } };
      },
    },
    {
      method: 'GET',
      path: '/v1/code-reviews/:id',
      handler: async ({ params }) => {
        const job = (await deps.jobs()).find((entry) => entry.id === params.id);
        if (!job) throw new ApiProblem(404, 'not_found', 'Not found', 'No code review has this id.');
        return { status: 200, body: detailOf(job) };
      },
    },
    {
      method: 'GET',
      path: '/v1/findings',
      query: findingsQuery,
      handler: async ({ query }) => {
        const q = query as FindingsQuery;
        const job = (await deps.jobs()).find((entry) => entry.id === q.reviewId);
        if (!job) throw new ApiProblem(404, 'not_found', 'Not found', 'No code review has this id.');
        const page = paginate(findingsOf(job.id, loadReview(runKey(job))), {
          pageSize: q.pageSize,
          cursor: q.cursor,
          defaultSize: DEFAULT_PAGE_SIZE,
          max: MAX_PAGE_SIZE,
          scope: `findings?reviewId=${job.id}`,
        });
        return { status: 200, body: { items: page.items, nextCursor: page.nextCursor } };
      },
    },
  ];
}

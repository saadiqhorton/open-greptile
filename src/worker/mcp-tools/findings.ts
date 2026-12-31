import { z } from 'zod';
import { distinctRepositories, repositoryIdFor } from '../api-v1/routes.ts';
import { findCreatedReview, findCreatedReviewFindings, findCreatedReviewVerdict, listCreatedReviews } from '../api-v1/review-create.ts';
import { loadReview } from '../store.ts';
import { repoKey, type Job } from '../types.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

// Same key as `runKey` in jobs.ts and reviews.ts; copied because importing jobs.ts loads the review engine.
const runKey = (job: Job) => `${job.id}:${job.generation}`;

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

/** The findings tools (MCP-50 and MCP-62). Findings are read from the review stored by each completed job. */
export function findingTools(deps: McpDeps): McpTool[] {
  return [listFindings(deps), getCodeReview(deps)];
}

/** The newest generation of each job id, so a re-run replaces the earlier run. */
function latestGeneration(jobs: Job[], id: string): Job | undefined {
  let best: Job | undefined;
  for (const job of jobs) {
    if (job.id !== id) continue;
    if (best === undefined || job.generation > best.generation) best = job;
  }
  return best;
}

function listFindings(deps: McpDeps): McpTool {
  return {
    name: 'list_findings',
    description: 'List code review findings for exactly one filter: reviewId, or repositoryId with mergeRequestKey. pageSize (default 20, max 100) and cursor paginate.',
    input: {
      reviewId: z.string().min(1).max(100).optional(),
      repositoryId: z.string().min(1).max(256).optional(),
      mergeRequestKey: z.string().min(1).max(255).optional(),
      pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
      cursor: z.string().regex(/^\d{1,9}$/).max(64).optional(),
    },
    readOnly: true,
    handler: async (args) => {
      const reviewId = args.reviewId as string | undefined;
      const repositoryId = args.repositoryId as string | undefined;
      const mergeRequestKey = args.mergeRequestKey as string | undefined;
      const pageSize = (args.pageSize as number | undefined) ?? DEFAULT_PAGE_SIZE;
      const offset = Number((args.cursor as string | undefined) ?? '0');
      const byReview = reviewId !== undefined;
      const byMergeRequest = repositoryId !== undefined || mergeRequestKey !== undefined;
      if (byReview === byMergeRequest) {
        throw new McpToolError('bad_request', 'Pass exactly one filter: reviewId, or repositoryId with mergeRequestKey.');
      }
      if (byMergeRequest && (repositoryId === undefined || mergeRequestKey === undefined)) {
        throw new McpToolError('bad_request', 'repositoryId and mergeRequestKey must be given together.');
      }

      const jobs = await deps.jobs();
      let selected: Job[] = [];
      // Reviews created over /v1 are not coordinator jobs; they are selected beside them.
      const created: string[] = [];
      if (reviewId !== undefined) {
        const job = latestGeneration(jobs, reviewId);
        if (job) selected = [job];
        else if (findCreatedReview(reviewId)) created.push(reviewId);
        else throw new McpToolError('not_found', 'No review has this reviewId.');
      } else {
        const repository = distinctRepositories(await deps.repositories()).find((entry) => repositoryIdFor(entry) === repositoryId);
        if (!repository) throw new McpToolError('not_found', 'No repository has this repositoryId.');
        const ids = new Set(jobs
          .filter((job) => repoKey(job.owner, job.repo) === repoKey(repository.owner, repository.repo) && String(job.number) === mergeRequestKey)
          .map((job) => job.id));
        selected = [...ids].map((id) => latestGeneration(jobs, id)).filter((job): job is Job => job !== undefined);
        created.push(...listCreatedReviews()
          .filter((review) => review.repositoryId === repositoryId && String(review.number) === mergeRequestKey)
          .map((review) => review.id));
      }

      const all: Array<Record<string, unknown>> = [];
      const stored = [
        ...selected.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
          .filter((job) => job.status === 'completed')
          .map((job) => ({ id: job.id, review: loadReview(runKey(job)) })),
        ...created.map((id) => ({ id, review: findCreatedReviewFindings(id) })),
      ];
      for (const { id, review } of stored) {
        if (!review) continue;
        for (const [kind, findings] of [['inline', review.findings], ['outside_diff', review.outsideDiff]] as const) {
          for (const finding of findings) {
            all.push({
              reviewId: id,
              kind,
              path: finding.path,
              line: finding.line,
              severity: finding.severity,
              title: finding.title,
              body: finding.body,
              ...(finding.suggestion === undefined ? {} : { suggestion: finding.suggestion }),
            });
          }
        }
      }
      const page = all.slice(offset, offset + pageSize);
      const next = offset + pageSize < all.length ? String(offset + pageSize) : null;
      return { findings: page, nextCursor: next };
    },
  };
}

function getCodeReview(deps: McpDeps): McpTool {
  return {
    name: 'get_code_review',
    description: 'Get one code review by reviewId, with its verdict, summary, confidence and findings. Returns null while the review is running or when it has no stored result.',
    input: { id: z.string().min(1).max(100) },
    readOnly: true,
    handler: async (args) => {
      const job = latestGeneration(await deps.jobs(), args.id as string);
      if (!job) {
        const created = findCreatedReview(args.id as string);
        if (!created) throw new McpToolError('not_found', 'No review has this id.');
        if (created.status !== 'COMPLETED') return null;
        // The same fields a job's review returns, whichever way the review was started.
        return {
          ...created,
          status: 'completed',
          verdict: findCreatedReviewVerdict(created.id),
          confidence: created.confidenceScore,
          summary: created.result?.body,
          ...findCreatedReviewFindings(created.id),
        };
      }
      if (job.status !== 'completed') return null;
      const review = loadReview(runKey(job));
      if (!review) return null;
      return {
        id: job.id,
        status: job.status,
        owner: job.owner,
        repo: job.repo,
        number: job.number,
        head: job.head,
        createdAt: job.createdAt,
        verdict: review.verdict,
        confidence: review.confidence,
        summary: review.summary,
        filesReviewed: review.filesReviewed,
        findings: review.findings,
        outsideDiff: review.outsideDiff,
      };
    },
  };
}

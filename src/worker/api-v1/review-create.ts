import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ReviewResult } from '../../review/types.ts';
import { ApiProblem } from './problem.ts';
import type { ApiRoute } from './router.ts';
import { repositoryIdFor, type V1Repository } from './routes.ts';
import {
  finalCreatedReviewStatuses,
  findCreatedReviewRecord,
  insertCreatedReview,
  listCreatedReviewRecords,
  updateCreatedReview,
  type CreatedReviewRecord,
} from './review-create-store.ts';

/** Documented limits for POST /v1/code-reviews. */
export const maxReviewRequestBodyBytes = 18_200_000;
export const maxReviewCreationsPerHour = 700;
const creationWindowMs = 3_600_000;
const instructionsMaxChars = 2_000;
/** API-67: the first check is due 30 seconds after creation and then every 30 seconds. */
const pollIntervalSeconds = 30;
const firstPollDelayMs = 30_000;

export type CheckoutInput = {
  owner: string;
  repo: string;
  repositoryId: string;
  baseCommitKey: string;
  headCommitKey: string;
  signal: AbortSignal;
};

/** Full commit ids of both sides, in a clone that holds them. */
export type CheckedOutCommits = { repositoryPath: string; base: string; head: string };

export type ReviewRunInput = {
  owner: string;
  repo: string;
  repositoryPath: string;
  base: string;
  head: string;
  instructions: string | null;
  signal: AbortSignal;
};

export type ReviewCreateDeps = {
  repositories: () => Promise<V1Repository[]>;
  checkout: (input: CheckoutInput) => Promise<CheckedOutCommits>;
  review: (input: ReviewRunInput) => Promise<ReviewResult>;
  now?: () => number;
};

const commitKey = z.string().regex(/^[0-9a-f]{7,40}$/, 'must be 7 to 40 lowercase hexadecimal characters');
const branchName = z.string().min(1).max(255);
const instructionsText = z
  .string()
  .min(1)
  .refine((text) => Array.from(text).length <= instructionsMaxChars, `must be at most ${instructionsMaxChars} characters`);

const createBody = z
  .strictObject({
    changeType: z.literal('COMMITS', { error: 'changeType must be COMMITS' }),
    repositoryId: z.string().min(1),
    baseCommitKey: commitKey,
    headCommitKey: commitKey,
    sourceBranch: branchName,
    targetBranch: branchName,
    instructions: instructionsText.optional(),
    post: z.boolean().optional(),
    tier: z.enum(['BASE', 'PLUS', 'APEX', 'AUTO']).optional(),
  })
  .superRefine((body, ctx) => {
    if (body.post === true) {
      ctx.addIssue({ code: 'custom', path: ['post'], message: 'post: true is not supported; COMMITS reviews are never posted to the merge request' });
    }
    if (body.tier === 'PLUS' || body.tier === 'APEX') {
      ctx.addIssue({ code: 'custom', path: ['tier'], message: `tier ${body.tier} is not supported; reviews run at BASE depth` });
    }
  });

type CreateBody = z.infer<typeof createBody>;

/** A handler result that may carry response headers, e.g. Location on 201. */
type CreatedResult = { status: number; body?: unknown; headers?: Record<string, string> };

/** 429 carrying the Retry-After header the router must send for it. */
class ReviewCreationsLimited extends ApiProblem {
  constructor(retryAfter: number) {
    super(429, 'rate_limited', 'Too many requests', `At most ${maxReviewCreationsPerHour} reviews can be created per hour for the organization.`);
    this.headers = { 'retry-after': String(retryAfter) };
  }
}

/** Controllers of reviews still running in this process, keyed by review id. */
const running = new Map<string, AbortController>();

function enforceCreationLimit(now: number) {
  const windowStart = now - creationWindowMs;
  const recent = listCreatedReviewRecords()
    .map((review) => Date.parse(review.createdAt))
    .filter((time) => time > windowStart);
  if (recent.length < maxReviewCreationsPerHour) return;
  // The oldest creation in the window leaves it first, which frees a slot.
  const oldest = Math.min(...recent);
  throw new ReviewCreationsLimited(Math.max(1, Math.ceil((oldest + creationWindowMs - now) / 1000)));
}

/**
 * API-64: a new review for the same head commit in the same repository cancels every review
 * that has not finished yet. A cancelled review ends SKIPPED with skipReason CANCELLED.
 */
function cancelSameHeadReviews(repositoryId: string, headCommitKey: string, now: string) {
  for (const other of listCreatedReviewRecords()) {
    if (other.repositoryId !== repositoryId || other.headCommitKey !== headCommitKey) continue;
    if (finalCreatedReviewStatuses.includes(other.status)) continue;
    updateCreatedReview(other.id, { status: 'SKIPPED', skipReason: 'CANCELLED', updatedAt: now });
    running.get(other.id)?.abort();
    running.delete(other.id);
  }
}

function startReview(record: CreatedReviewRecord, controller: AbortController, deps: ReviewCreateDeps, clock: () => number) {
  const { signal } = controller;
  // A finished review (including one cancelled by a newer request) is never overwritten.
  const settle = (patch: Partial<CreatedReviewRecord>) => {
    const current = findCreatedReviewRecord(record.id);
    if (!current || finalCreatedReviewStatuses.includes(current.status)) return;
    updateCreatedReview(record.id, { ...patch, updatedAt: new Date(clock()).toISOString() });
  };
  void (async () => {
    try {
      const commits = await deps.checkout({
        owner: record.owner,
        repo: record.repo,
        repositoryId: record.repositoryId,
        baseCommitKey: record.baseCommitKey,
        headCommitKey: record.headCommitKey,
        signal,
      });
      if (signal.aborted) return;
      settle({ status: 'REVIEWING_FILES' });
      const result = await deps.review({
        owner: record.owner,
        repo: record.repo,
        repositoryPath: commits.repositoryPath,
        base: commits.base,
        head: commits.head,
        instructions: record.instructions,
        signal,
      });
      if (signal.aborted) return;
      settle({ status: 'COMPLETED', summary: result.summary });
    } catch (error) {
      if (signal.aborted) return;
      console.error(`Review ${record.id} failed:`, error);
      settle({ status: 'FAILED' });
    } finally {
      if (running.get(record.id) === controller) running.delete(record.id);
    }
  })();
}

/** The public view of a created review. Only BASE depth runs, so tier is always BASE. */
export function viewCreatedReview(record: CreatedReviewRecord) {
  return {
    id: record.id,
    status: record.status,
    changeType: record.changeType,
    repositoryId: record.repositoryId,
    baseCommitKey: record.baseCommitKey,
    headCommitKey: record.headCommitKey,
    sourceBranch: record.sourceBranch,
    targetBranch: record.targetBranch,
    instructions: record.instructions,
    tier: 'BASE' as const,
    post: false as const,
    skipReason: record.skipReason,
    result: record.summary === null ? null : { body: record.summary },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** The review as GET /v1/code-reviews/{id} returns it, or undefined when no review has this id. */
export function findCreatedReview(id: string) {
  const record = findCreatedReviewRecord(id);
  return record ? viewCreatedReview(record) : undefined;
}

/** Every created review, newest first. */
export function listCreatedReviews() {
  return listCreatedReviewRecords().reverse().map(viewCreatedReview);
}

/**
 * API-67: seconds until the next check while the review is not final, else undefined. The first
 * check is due 30 seconds after creation, so an earlier poll is told the remaining wait.
 */
export function pollRetryAfter(record: CreatedReviewRecord, now: number = Date.now()): number | undefined {
  if (finalCreatedReviewStatuses.includes(record.status)) return undefined;
  const firstCheck = Date.parse(record.createdAt) + firstPollDelayMs;
  if (now >= firstCheck) return pollIntervalSeconds;
  return Math.ceil((firstCheck - now) / 1000);
}

/** The headers a GET /v1/code-reviews/{id} response carries: Retry-After while the review runs. */
export function createdReviewHeaders(id: string, now: number = Date.now()): Record<string, string> {
  const record = findCreatedReviewRecord(id);
  const retryAfter = record ? pollRetryAfter(record, now) : undefined;
  return retryAfter === undefined ? {} : { 'retry-after': String(retryAfter) };
}

/**
 * Marks reviews left non-final by a previous process as FAILED. Call once at startup, before
 * any request is served, because only reviews started by this process have a running controller.
 */
export function failInterruptedCreatedReviews(): number {
  const updatedAt = new Date().toISOString();
  let count = 0;
  for (const record of listCreatedReviewRecords()) {
    if (finalCreatedReviewStatuses.includes(record.status) || running.has(record.id)) continue;
    updateCreatedReview(record.id, { status: 'FAILED', updatedAt });
    count += 1;
  }
  return count;
}

export function reviewCreateRoutes(deps: ReviewCreateDeps): ApiRoute[] {
  const clock = deps.now ?? Date.now;
  return [
    {
      method: 'POST',
      path: '/v1/code-reviews',
      bodyLimit: maxReviewRequestBodyBytes,
      body: createBody,
      handler: async ({ body }): Promise<CreatedResult> => {
        const input = body as CreateBody;
        const repository = (await deps.repositories()).find((entry) => repositoryIdFor(entry) === input.repositoryId);
        if (!repository) throw new ApiProblem(404, 'not_found', 'Not found', 'No repository has this id.');
        const now = clock();
        enforceCreationLimit(now);
        const createdAt = new Date(now).toISOString();
        cancelSameHeadReviews(input.repositoryId, input.headCommitKey, createdAt);
        const record: CreatedReviewRecord = {
          id: randomUUID(),
          changeType: 'COMMITS',
          repositoryId: input.repositoryId,
          owner: repository.owner,
          repo: repository.repo,
          baseCommitKey: input.baseCommitKey,
          headCommitKey: input.headCommitKey,
          sourceBranch: input.sourceBranch,
          targetBranch: input.targetBranch,
          instructions: input.instructions ?? null,
          status: 'PENDING',
          skipReason: null,
          summary: null,
          createdAt,
          updatedAt: createdAt,
        };
        insertCreatedReview(record);
        const controller = new AbortController();
        running.set(record.id, controller);
        startReview(record, controller, deps, clock);
        return {
          status: 201,
          body: viewCreatedReview(record),
          headers: { location: `/v1/code-reviews/${record.id}` },
        };
      },
    },
  ];
}

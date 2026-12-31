import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ReviewResult } from '../../review/types.ts';
import type { TierRequest } from '../../review/tier-contract.ts';
import { ApiProblem } from './problem.ts';
import type { ApiRoute } from './router.ts';
import { repositoryIdFor, type V1Repository } from './routes.ts';
import {
  finalCreatedReviewStatuses,
  findCreatedReviewRecord,
  insertCreatedReview,
  listCreatedReviewRecords,
  updateCreatedReview, updateCreatedReviews,
  type CreatedReviewRecord,
} from './review-create-store.ts';

/** Documented limits for POST /v1/code-reviews. */
export const maxReviewRequestBodyBytes = 18_200_000;
export const maxReviewCreationsPerHour = 700;
const creationWindowMs = 3_600_000;
const instructionsMaxChars = 2_000;
/** API-57: a DIFF review carries at most 3,000,000 UTF-8 bytes of diff and 500 commit keys. */
const maxDiffBytes = 3_000_000;
const maxDiffCommitKeys = 500;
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
  /** The tier the request named; undefined leaves the engine's default. */
  requestedTier?: TierRequest;
  signal: AbortSignal;
};

export type ReviewCreateDeps = {
  repositories: () => Promise<V1Repository[]>;
  checkout: (input: CheckoutInput) => Promise<CheckedOutCommits>;
  /** Writes a DIFF review's diff onto `base` in the clone and returns the new commit's full id. */
  applyDiff: (input: { repositoryPath: string; base: string; diff: string; signal: AbortSignal }) => Promise<string>;
  /** Looks up a merge request by its number in the repository; undefined when the SCM has no such pull request. */
  pullRequest: (input: { owner: string; repo: string; number: number }) => Promise<PullRequestLookup | undefined>;
  review: (input: ReviewRunInput) => Promise<ReviewResult>;
  now?: () => number;
};

const commitKey = z.string().regex(/^[0-9a-f]{7,40}$/, 'must be 7 to 40 lowercase hexadecimal characters');
const branchName = z.string().min(1).max(255);
const instructionsText = z
  .string()
  .min(1)
  .refine((text) => Array.from(text).length <= instructionsMaxChars, `must be at most ${instructionsMaxChars} characters`);
const diffText = z
  .string()
  .min(1)
  .refine((text) => Buffer.byteLength(text, 'utf8') <= maxDiffBytes, `must be at most ${maxDiffBytes} UTF-8 bytes`);
const commitKeyList = z.array(commitKey).min(1).max(maxDiffCommitKeys);
const fullCommitId = /^[0-9a-f]{40}$/;

/** Fields every changeType shares. post: true is refused for every type (API-61 is not implemented). */
const sharedFields = {
  repositoryId: z.string().min(1),
  instructions: instructionsText.optional(),
  post: z.boolean().optional(),
  tier: z.enum(['BASE', 'PLUS', 'APEX', 'AUTO']).optional(),
};

function refuseUnsupportedOptions(body: { post?: boolean; tier?: string }, ctx: z.RefinementCtx) {
  if (body.post === true) {
    ctx.addIssue({ code: 'custom', path: ['post'], message: 'post: true is not supported; reviews created here are never posted to the merge request' });
  }
}

const commitsBody = z
  .strictObject({
    ...sharedFields,
    changeType: z.literal('COMMITS'),
    baseCommitKey: commitKey,
    headCommitKey: commitKey,
    sourceBranch: branchName,
    targetBranch: branchName,
  })
  .superRefine(refuseUnsupportedOptions);

/** The commit keys run oldest first: the first is the base, the last is the commit the diff leads to. */
const diffBody = z
  .strictObject({
    repositoryId: sharedFields.repositoryId,
    instructions: sharedFields.instructions,
    tier: sharedFields.tier,
    changeType: z.literal('DIFF'),
    diff: diffText,
    commitKeys: commitKeyList,
    sourceBranch: branchName,
    targetBranch: branchName,
  })
  .superRefine(refuseUnsupportedOptions);

const mergeRequestBody = z
  .strictObject({
    ...sharedFields,
    changeType: z.literal('MERGE_REQUEST'),
    mergeRequestKey: z.string().min(1).max(255),
  })
  .superRefine(refuseUnsupportedOptions);

const createBody = z.discriminatedUnion('changeType', [commitsBody, diffBody, mergeRequestBody]);

type CreateBody = z.infer<typeof createBody>;

/** The open merge request an API key asked to review, as the SCM reports it. */
export type PullRequestLookup = {
  state: 'open' | 'closed';
  baseSha: string;
  headSha: string;
  sourceBranch: string;
  targetBranch: string;
};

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
  cancelReviews(listCreatedReviewRecords().filter((other) => other.repositoryId === repositoryId &&
    other.headCommitKey === headCommitKey && !finalCreatedReviewStatuses.includes(other.status)), now);
}

function cancelReviews(reviews: CreatedReviewRecord[], now: string) {
  updateCreatedReviews(new Set(reviews.map((review) => review.id)), { status: 'SKIPPED', skipReason: 'CANCELLED', updatedAt: now });
  for (const { id } of reviews) {
    running.get(id)?.abort();
    running.delete(id);
  }
}

/** Cancels every running review of this commit but the most recently requested one. */
function supersedeSameCommit(record: CreatedReviewRecord, headSha: string, now: string) {
  const same = listCreatedReviewRecords().filter((other) => other.repositoryId === record.repositoryId &&
    other.headSha === headSha && headSha.startsWith(other.headCommitKey) && !finalCreatedReviewStatuses.includes(other.status));
  cancelReviews(same.slice(0, -1), now);
}

function startReview(record: CreatedReviewRecord, controller: AbortController, deps: ReviewCreateDeps, clock: () => number, diff: string | null, requestedTier: TierRequest | undefined) {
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
      // A DIFF review reviews the diff applied to the base commit, so its head is the commit that results.
      const diffHead = diff === null ? commits.head : await deps.applyDiff({ repositoryPath: commits.repositoryPath, base: commits.base, diff, signal });
      if (signal.aborted) return;
      settle({ status: 'REVIEWING_FILES', headSha: diffHead });
      // A short and a full id name one commit, which only checkout reveals: the older review of it is cancelled.
      if (diff === null) supersedeSameCommit(record, diffHead, new Date(clock()).toISOString());
      if (signal.aborted) return;
      const result = await deps.review({
        owner: record.owner,
        repo: record.repo,
        repositoryPath: commits.repositoryPath,
        base: commits.base,
        head: diffHead,
        instructions: record.instructions,
        requestedTier,
        signal,
      });
      if (signal.aborted) return;
      settle({ status: 'COMPLETED', verdict: result.verdict, summary: result.summary, confidence: result.confidence, findings: result.findings, outsideDiff: result.outsideDiff, tier: result.tier ?? 'BASE' });
    } catch (error) {
      if (signal.aborted) return;
      console.error(`Review ${record.id} failed:`, error);
      settle({ status: 'FAILED' });
    } finally {
      if (running.get(record.id) === controller) running.delete(record.id);
    }
  })();
}

/** The public view of a created review. A review shows BASE until it completes, then the tier it ran at. */
export function viewCreatedReview(record: CreatedReviewRecord) {
  return {
    id: record.id,
    status: record.status,
    changeType: record.changeType,
    repositoryId: record.repositoryId,
    owner: record.owner,
    repo: record.repo,
    number: record.mergeRequestKey === null ? null : Number(record.mergeRequestKey),
    head: record.headSha,
    baseCommitKey: record.baseCommitKey,
    headCommitKey: record.headCommitKey,
    sourceBranch: record.sourceBranch,
    targetBranch: record.targetBranch,
    instructions: record.instructions,
    tier: record.tier ?? 'BASE',
    post: false as const,
    skipReason: record.skipReason,
    confidenceScore: record.confidence,
    result: record.summary === null ? null : { body: record.summary, ...(record.confidence == null ? {} : { confidenceScore: record.confidence }) },
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/** The review as GET /v1/code-reviews/{id} returns it, or undefined when no review has this id. */
export function findCreatedReview(id: string) {
  const record = findCreatedReviewRecord(id);
  return record ? viewCreatedReview(record) : undefined;
}

/** The findings a created review stored, or undefined when no created review has this id. */
export function findCreatedReviewVerdict(id: string) {
  return findCreatedReviewRecord(id)?.verdict;
}

export function findCreatedReviewFindings(id: string) {
  const record = findCreatedReviewRecord(id);
  return record ? { findings: record.findings, outsideDiff: record.outsideDiff } : undefined;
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
  return retryAfterSince(Date.parse(record.createdAt), now);
}

/** API-67 for a review that is not final and was created at `createdAtMs` (epoch milliseconds). */
export function retryAfterSince(createdAtMs: number, now: number = Date.now()): number {
  const firstCheck = createdAtMs + firstPollDelayMs;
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

/** API-58: the merge request named by `mergeRequestKey`, which must be open. Not found or not open refuse the create. */
async function openMergeRequest(deps: ReviewCreateDeps, repository: V1Repository, mergeRequestKey: string): Promise<PullRequestLookup> {
  const number = /^[1-9]\d*$/.test(mergeRequestKey) ? Number(mergeRequestKey) : undefined;
  const pull = number === undefined ? undefined : await deps.pullRequest({ owner: repository.owner, repo: repository.repo, number });
  if (!pull) throw new ApiProblem(404, 'not_found', 'Not found', 'No merge request has this key.');
  if (pull.state !== 'open') {
    throw new ApiProblem(422, 'merge_request_not_open', 'Merge request not open', 'Only an open merge request can be reviewed; this one is closed or merged.');
  }
  return pull;
}

/** The commit range and branches a created review runs on. A DIFF's range runs from its first commit key to its last. */
function rangeOf(input: CreateBody, pull: PullRequestLookup | undefined) {
  switch (input.changeType) {
    case 'COMMITS':
      return { baseCommitKey: input.baseCommitKey, headCommitKey: input.headCommitKey, sourceBranch: input.sourceBranch, targetBranch: input.targetBranch };
    case 'DIFF':
      return { baseCommitKey: input.commitKeys[0], headCommitKey: input.commitKeys[input.commitKeys.length - 1], sourceBranch: input.sourceBranch, targetBranch: input.targetBranch };
    case 'MERGE_REQUEST':
      if (!pull) throw new ApiProblem(404, 'not_found', 'Not found', 'No merge request has this key.');
      return { baseCommitKey: pull.baseSha, headCommitKey: pull.headSha, sourceBranch: pull.sourceBranch, targetBranch: pull.targetBranch };
  }
}

export function reviewCreateRoutes(deps: ReviewCreateDeps): ApiRoute[] {
  const clock = deps.now ?? Date.now;
  return [
    {
      method: 'POST',
      permission: 'reviews:create',
      path: '/v1/code-reviews',
      bodyLimit: maxReviewRequestBodyBytes,
      body: createBody,
      handler: async ({ body }): Promise<CreatedResult> => {
        const input = body as CreateBody;
        const repository = (await deps.repositories()).find((entry) => repositoryIdFor(entry) === input.repositoryId);
        if (!repository) throw new ApiProblem(404, 'not_found', 'Not found', 'No repository has this id.');
        const pull = input.changeType === 'MERGE_REQUEST' ? await openMergeRequest(deps, repository, input.mergeRequestKey) : undefined;
        const range = rangeOf(input, pull);
        const now = clock();
        enforceCreationLimit(now);
        const createdAt = new Date(now).toISOString();
        cancelSameHeadReviews(input.repositoryId, range.headCommitKey, createdAt);
        const record: CreatedReviewRecord = {
          id: randomUUID(),
          changeType: input.changeType,
          repositoryId: input.repositoryId,
          owner: repository.owner,
          repo: repository.repo,
          mergeRequestKey: input.changeType === 'MERGE_REQUEST' ? input.mergeRequestKey : null,
          ...range,
          instructions: input.instructions ?? null,
          status: 'PENDING',
          skipReason: null,
          summary: null,
          // The head is known now for a pull request and a full-id COMMITS review; a DIFF's head is the commit its diff makes.
          headSha: pull?.headSha ?? (input.changeType === 'COMMITS' && fullCommitId.test(range.headCommitKey) ? range.headCommitKey : null),
          confidence: null,
          findings: [],
          outsideDiff: [],
          createdAt,
          updatedAt: createdAt,
        };
        insertCreatedReview(record);
        const controller = new AbortController();
        running.set(record.id, controller);
        const requested: TierRequest | undefined = input.tier === undefined ? undefined : { tier: input.tier, source: 'api' };
        startReview(record, controller, deps, clock, input.changeType === 'DIFF' ? input.diff : null, requested);
        return {
          status: 201,
          body: viewCreatedReview(record),
          headers: { location: `/v1/code-reviews/${record.id}` },
        };
      },
    },
  ];
}

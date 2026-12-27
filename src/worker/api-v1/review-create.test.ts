import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewResult } from '../../review/types.ts';
import { ApiProblem } from './problem.ts';
import { createApiKey } from './keys.ts';
import type { ApiRoute } from './router.ts';
import { handleApiV1 } from './router.ts';
import {
  createdReviewHeaders,
  failInterruptedCreatedReviews,
  findCreatedReview,
  listCreatedReviews,
  maxReviewRequestBodyBytes,
  reviewCreateRoutes,
  type ReviewCreateDeps,
  type ReviewRunInput,
} from './review-create.ts';
import { insertCreatedReview, type CreatedReviewRecord } from './review-create-store.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const servers: Server[] = [];

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-review-create-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(state.dataDir, { recursive: true, force: true });
});

const baseCommit = 'b'.repeat(40);
const headCommit = 'c'.repeat(40);

const validBody = {
  changeType: 'COMMITS',
  repositoryId: '4242',
  baseCommitKey: 'abc1234',
  headCommitKey: 'def5678',
  sourceBranch: 'feature',
  targetBranch: 'main',
};

type Reviewer = (input: ReviewRunInput) => Promise<ReviewResult>;

function fakeDeps(overrides: Partial<ReviewCreateDeps> = {}): ReviewCreateDeps {
  return {
    repositories: async () => [{ owner: 'acme', repo: 'widgets', repositoryId: 4242 }],
    checkout: async () => ({ repositoryPath: '/clones/acme/widgets.git', base: baseCommit, head: headCommit }),
    review: async () => ({ summary: 'Looks good.', verdict: 'clean' }) as ReviewResult,
    applyDiff: async () => headCommit,
    pullRequest: async () => undefined,
    ...overrides,
  };
}

function route(deps: ReviewCreateDeps): ApiRoute {
  return reviewCreateRoutes(deps)[0];
}

function parses(deps: ReviewCreateDeps, body: Record<string, unknown>): boolean {
  return route(deps).body!.safeParse(body).success;
}

async function create(deps: ReviewCreateDeps, body: Record<string, unknown>) {
  const key = createApiKey({ name: 'review create test', expiresInDays: 30, creator: 'owner@example.test' }).key;
  const handler = route(deps);
  const parsed = handler.body!.parse(body);
  return handler.handler({ key, params: {}, query: {}, body: parsed }) as Promise<{ status: number; body: { id: string; status: string; instructions: string | null; post: boolean }; headers?: Record<string, string> }>;
}

function recordFor(overrides: Partial<CreatedReviewRecord> = {}): CreatedReviewRecord {
  const stamp = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    changeType: 'COMMITS',
    mergeRequestKey: null,
    repositoryId: '4242',
    owner: 'acme',
    repo: 'widgets',
    baseCommitKey: 'abc1234',
    headCommitKey: 'def5678',
    sourceBranch: 'feature',
    targetBranch: 'main',
    instructions: null,
    status: 'PENDING',
    skipReason: null,
    summary: null,
    headSha: null,
    confidence: null,
    findings: [],
    outsideDiff: [],
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  };
}

/** One write: inserting through the store rewrites the whole file each time. */
function seedRecords(reviews: CreatedReviewRecord[]) {
  writeFileSync(join(state.dataDir, 'created-code-reviews.json'), JSON.stringify({ version: 1, reviews }), { mode: 0o600 });
}

/** Resolves once `count` reviews have been handed to the reviewer, so tests can hold them open. */
function gatedReviewer() {
  const calls: { input: ReviewRunInput; resolve: (result: ReviewResult) => void }[] = [];
  const waiting: (() => void)[] = [];
  const review: Reviewer = (input) => new Promise<ReviewResult>((resolve) => {
    calls.push({ input, resolve });
    waiting.splice(0).forEach((wake) => wake());
  });
  const started = (count: number) => new Promise<void>((resolve) => {
    const check = () => { if (calls.length >= count) resolve(); else waiting.push(check); };
    check();
  });
  return { review, calls, started };
}

describe('POST /v1/code-reviews COMMITS input', () => {
  it('rejects commit keys that are not 7 to 40 lowercase hexadecimal characters', () => {
    const deps = fakeDeps();
    expect(parses(deps, { ...validBody, baseCommitKey: 'abc123' })).toBe(false);
    expect(parses(deps, { ...validBody, headCommitKey: 'a'.repeat(41) })).toBe(false);
    expect(parses(deps, { ...validBody, headCommitKey: 'ABC1234' })).toBe(false);
    expect(parses(deps, { ...validBody, headCommitKey: 'xyz1234' })).toBe(false);
    expect(parses(deps, { ...validBody, baseCommitKey: 'abc1234', headCommitKey: 'a'.repeat(40) })).toBe(true);
  });

  it('creates a COMMITS review from two commit keys with no diff in the body', async () => {
    const deps = fakeDeps();
    expect(parses(deps, { ...validBody, diff: 'diff --git a/x b/x' })).toBe(false);
    const result = await create(deps, validBody);
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({ changeType: 'COMMITS', repositoryId: '4242', baseCommitKey: 'abc1234', headCommitKey: 'def5678', sourceBranch: 'feature', targetBranch: 'main' });
  });

  it('rejects an unknown changeType and fields that do not belong to the changeType', () => {
    const deps = fakeDeps();
    expect(parses(deps, { ...validBody, changeType: 'PATCH' })).toBe(false);
    expect(parses(deps, { ...validBody, changeType: 'DIFF' })).toBe(false);
    expect(parses(deps, { ...validBody, changeType: 'MERGE_REQUEST' })).toBe(false);
  });
});

describe('POST /v1/code-reviews creation', () => {
  it('returns 201 with a Location header and a PENDING review', async () => {
    const gate = gatedReviewer();
    const result = await create(fakeDeps({ review: gate.review }), validBody);
    expect(result.status).toBe(201);
    expect(result.headers?.location).toBe(`/v1/code-reviews/${result.body.id}`);
    expect(result.body.status).toBe('PENDING');
    expect(findCreatedReview(result.body.id)).toMatchObject({ id: result.body.id });
  });

  it('keeps the documented body limit of 18,200,000 bytes', () => {
    expect(route(fakeDeps()).bodyLimit).toBe(18_200_000);
    expect(maxReviewRequestBodyBytes).toBe(18_200_000);
  });

  it('answers 429 once the organization has created 700 reviews in the hour', async () => {
    const now = Date.now();
    seedRecords(Array.from({ length: 700 }, () => recordFor({ createdAt: new Date(now - 1000).toISOString() })));
    const deps = fakeDeps();
    const handler = route(deps);
    const error = await handler.handler({ key: createApiKey({ name: 'limit', expiresInDays: 30, creator: 'owner@example.test' }).key, params: {}, query: {}, body: handler.body!.parse(validBody) }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiProblem);
    expect((error as ApiProblem).status).toBe(429);
    const retryAfter = Number((error as ApiProblem & { headers: Record<string, string> }).headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(3500);
    expect(retryAfter).toBeLessThanOrEqual(3600);
  });

  it('allows a creation once the oldest review in the hour has left the window', async () => {
    const now = Date.now();
    const old = new Date(now - 3_600_001).toISOString();
    seedRecords(Array.from({ length: 700 }, () => recordFor({ createdAt: old })));
    const result = await create(fakeDeps({ now: () => now }), validBody);
    expect(result.status).toBe(201);
  });

  it('runs the review in the background against the checked-out commits and records the summary', async () => {
    const checkout = vi.fn(async () => ({ repositoryPath: '/clones/acme/widgets.git', base: baseCommit, head: headCommit }));
    const review = vi.fn(async (_input: ReviewRunInput) => ({ summary: 'Two small concerns.', verdict: 'findings' }) as ReviewResult);
    const result = await create(fakeDeps({ checkout, review }), validBody);
    await vi.waitFor(() => expect(findCreatedReview(result.body.id)?.status).toBe('COMPLETED'));
    expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', repo: 'widgets', baseCommitKey: 'abc1234', headCommitKey: 'def5678' }));
    expect(review).toHaveBeenCalledWith(expect.objectContaining({ repositoryPath: '/clones/acme/widgets.git', base: baseCommit, head: headCommit }));
    expect(findCreatedReview(result.body.id)?.result).toEqual({ body: 'Two small concerns.' });
  });

  it('records FAILED when the commits cannot be checked out', async () => {
    const result = await create(fakeDeps({ checkout: async () => { throw new Error('unknown revision'); } }), validBody);
    await vi.waitFor(() => expect(findCreatedReview(result.body.id)?.status).toBe('FAILED'));
    expect(findCreatedReview(result.body.id)?.result).toBeNull();
  });

  it('answers 404 for a repositoryId that no repository has', async () => {
    const handler = route(fakeDeps());
    const key = createApiKey({ name: 'missing repo', expiresInDays: 30, creator: 'owner@example.test' }).key;
    await expect(handler.handler({ key, params: {}, query: {}, body: handler.body!.parse({ ...validBody, repositoryId: '999' }) })).rejects.toMatchObject({ status: 404 });
  });
});

describe('POST /v1/code-reviews instructions and post', () => {
  it('stores instructions of 1 to 2,000 characters and passes them to the review', async () => {
    const deps = fakeDeps();
    expect(parses(deps, { ...validBody, instructions: 'a'.repeat(2000) })).toBe(true);
    expect(parses(deps, { ...validBody, instructions: 'a'.repeat(2001) })).toBe(false);
    expect(parses(deps, { ...validBody, instructions: '' })).toBe(false);

    const gate = gatedReviewer();
    const result = await create(fakeDeps({ review: gate.review }), { ...validBody, instructions: 'Focus on the retry loop.' });
    expect(result.body.instructions).toBe('Focus on the retry loop.');
    await gate.started(1);
    expect(gate.calls[0].input.instructions).toBe('Focus on the retry loop.');
    expect(findCreatedReview(result.body.id)?.instructions).toBe('Focus on the retry loop.');
  });

  it('defaults post to false and refuses post: true for COMMITS reviews', async () => {
    const deps = fakeDeps();
    expect(parses(deps, { ...validBody, post: true })).toBe(false);
    expect(parses(deps, { ...validBody, post: false })).toBe(true);
    const result = await create(deps, validBody);
    expect(result.body.post).toBe(false);
  });
});

describe('POST /v1/code-reviews tier', () => {
  it('accepts BASE and AUTO and refuses PLUS, APEX and unknown tiers', async () => {
    const deps = fakeDeps();
    expect(parses(deps, { ...validBody, tier: 'BASE' })).toBe(true);
    expect(parses(deps, { ...validBody, tier: 'AUTO' })).toBe(true);
    expect(parses(deps, { ...validBody, tier: 'PLUS' })).toBe(false);
    expect(parses(deps, { ...validBody, tier: 'APEX' })).toBe(false);
    expect(parses(deps, { ...validBody, tier: 'ULTRA' })).toBe(false);
    const result = await create(deps, { ...validBody, tier: 'AUTO' });
    expect(findCreatedReview(result.body.id)?.tier).toBe('BASE');
  });
});

describe('POST /v1/code-reviews cancellation', () => {
  it('cancels the running review for the same head commit and ends it SKIPPED with CANCELLED', async () => {
    const gate = gatedReviewer();
    const deps = fakeDeps({ review: gate.review });
    const first = await create(deps, validBody);
    await gate.started(1);
    const firstSignal = gate.calls[0].input.signal;

    const second = await create(deps, { ...validBody, instructions: 'Second push.' });
    expect(firstSignal.aborted).toBe(true);
    expect(findCreatedReview(first.body.id)).toMatchObject({ status: 'SKIPPED', skipReason: 'CANCELLED' });
    expect(findCreatedReview(second.body.id)?.status).not.toBe('SKIPPED');
  });

  it('leaves reviews of other head commits running', async () => {
    const gate = gatedReviewer();
    const deps = fakeDeps({ review: gate.review });
    const first = await create(deps, validBody);
    await gate.started(1);
    await create(deps, { ...validBody, headCommitKey: '1234567' });
    expect(gate.calls[0].input.signal.aborted).toBe(false);
    expect(findCreatedReview(first.body.id)?.status).not.toBe('SKIPPED');
  });
});

describe('GET review Retry-After', () => {
  it('sends Retry-After until the review is final, counted from 30 seconds after creation', async () => {
    const start = Date.now();
    const gate = gatedReviewer();
    const deps = fakeDeps({ review: gate.review, now: () => start });
    const result = await create(deps, validBody);
    await gate.started(1);
    expect(createdReviewHeaders(result.body.id, start + 10_000)).toEqual({ 'retry-after': '20' });
    expect(createdReviewHeaders(result.body.id, start + 31_000)).toEqual({ 'retry-after': '30' });

    gate.calls[0].resolve({ summary: 'Done.', verdict: 'clean' } as ReviewResult);
    await vi.waitFor(() => expect(findCreatedReview(result.body.id)?.status).toBe('COMPLETED'));
    expect(createdReviewHeaders(result.body.id, start + 31_000)).toEqual({});
  });

  it('lists created reviews newest first', async () => {
    const gate = gatedReviewer();
    const deps = fakeDeps({ review: gate.review });
    const first = await create(deps, validBody);
    const second = await create(deps, { ...validBody, headCommitKey: '1234567' });
    expect(listCreatedReviews().map((review) => review.id)).toEqual([second.body.id, first.body.id]);
  });
});

describe('restart recovery', () => {
  it('marks reviews left non-final by a previous process FAILED', () => {
    insertCreatedReview(recordFor({ status: 'REVIEWING_FILES' }));
    expect(failInterruptedCreatedReviews()).toBe(1);
    expect(listCreatedReviews()[0].status).toBe('FAILED');
  });
});

describe('POST /v1/code-reviews over HTTP', () => {
  function bearer(secret: string) {
    return { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
  }

  async function serve(deps: ReviewCreateDeps) {
    const server = createServer((req, res) => {
      void handleApiV1(req, res, reviewCreateRoutes(deps));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }

  function call(port: number, body: string, headers: Record<string, string>) {
    const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders; json: Record<string, unknown> }>();
    const req = httpRequest({ host: '127.0.0.1', port, method: 'POST', path: '/v1/code-reviews', headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : {} });
      });
    });
    req.on('error', reject);
    req.end(body);
    return promise;
  }

  it('answers 201 with a Location header for a valid COMMITS request', async () => {
    const secret = createApiKey({ name: 'http create', expiresInDays: 30, creator: 'owner@example.test' }).secret;
    const port = await serve(fakeDeps({ review: gatedReviewer().review }));
    const response = await call(port, JSON.stringify(validBody), bearer(secret));
    expect(response.status).toBe(201);
    expect(response.json.status).toBe('PENDING');
    expect(response.headers.location).toBe(`/v1/code-reviews/${response.json.id as string}`);
  });

  it('answers 404 problem JSON for an unknown repositoryId', async () => {
    const secret = createApiKey({ name: 'http missing', expiresInDays: 30, creator: 'owner@example.test' }).secret;
    const port = await serve(fakeDeps());
    const response = await call(port, JSON.stringify({ ...validBody, repositoryId: '999' }), bearer(secret));
    expect(response.status).toBe(404);
    expect(response.json.type).toBe('not_found');
  });

  it('answers 400 for an unknown field such as a diff', async () => {
    const secret = createApiKey({ name: 'http unknown', expiresInDays: 30, creator: 'owner@example.test' }).secret;
    const port = await serve(fakeDeps());
    const response = await call(port, JSON.stringify({ ...validBody, diff: 'x' }), bearer(secret));
    expect(response.status).toBe(400);
  });
});

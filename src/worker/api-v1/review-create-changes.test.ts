import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiProblem } from './problem.ts';
import { createApiKey } from './keys.ts';
import type { ApiRoute } from './router.ts';
import { retryAfterSince, reviewCreateRoutes, type ReviewCreateDeps } from './review-create.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
  get providerUrl() { return 'http://127.0.0.1:9'; },
}));

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-review-changes-'));
});

afterEach(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

const baseCommit = 'b'.repeat(40);
const headCommit = 'c'.repeat(40);

function fakeDeps(overrides: Partial<ReviewCreateDeps> = {}): ReviewCreateDeps {
  return {
    repositories: async () => [{ owner: 'acme', repo: 'widgets', repositoryId: 4242 }],
    checkout: async () => ({ repositoryPath: '/clones/acme/widgets.git', base: baseCommit, head: headCommit }),
    applyDiff: async () => 'd'.repeat(40),
    pullRequest: async () => undefined,
    // Never settles: the review stays running, so these tests only exercise the create path.
    review: () => new Promise<never>(() => {}),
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
  const key = createApiKey({ name: 'review create changes', expiresInDays: 30, creator: 'owner@example.test' }).key;
  const handler = route(deps);
  return handler.handler({ key, params: {}, query: {}, body: handler.body!.parse(body) }) as Promise<{ status: number; body: { id: string; status: string }; headers?: Record<string, string> }>;
}

const diffBody = {
  repositoryId: '4242',
  changeType: 'DIFF',
  diff: 'diff --git a/a.txt b/a.txt\n',
  commitKeys: ['a'.repeat(40), 'b'.repeat(40)],
  sourceBranch: 'feature',
  targetBranch: 'main',
};

const mergeRequestBody = { repositoryId: '4242', changeType: 'MERGE_REQUEST', mergeRequestKey: '7' };

describe('POST /v1/code-reviews DIFF (API-57)', () => {
  it('accepts a DIFF with up to 500 commit keys', () => {
    expect(parses(fakeDeps(), diffBody)).toBe(true);
    expect(parses(fakeDeps(), { ...diffBody, commitKeys: Array.from({ length: 501 }, (_, index) => index.toString(16).padStart(40, 'a')) })).toBe(false);
  });

  it('refuses a DIFF whose commit keys are not lowercase hexadecimal', () => {
    expect(parses(fakeDeps(), { ...diffBody, commitKeys: ['ABCDEF1'] })).toBe(false);
  });

  it('refuses a DIFF whose diff exceeds 3,000,000 UTF-8 bytes', () => {
    expect(parses(fakeDeps(), { ...diffBody, diff: 'x'.repeat(3_000_001) })).toBe(false);
    expect(parses(fakeDeps(), { ...diffBody, diff: 'x'.repeat(3_000_000) })).toBe(true);
  });

  it('applies the diff to the first commit key and reviews the result', async () => {
    const applyDiff = vi.fn(async () => 'd'.repeat(40));
    const review = vi.fn(() => new Promise<never>(() => {}));
    const response = await create(fakeDeps({ applyDiff, review, checkout: async () => ({ repositoryPath: '/clones/acme/widgets.git', base: 'a'.repeat(40), head: 'b'.repeat(40) }) }), diffBody);
    expect(response.status).toBe(201);
    expect(response.headers?.location).toBe(`/v1/code-reviews/${response.body.id}`);
    await vi.waitFor(() => expect(applyDiff).toHaveBeenCalledWith(expect.objectContaining({ base: 'a'.repeat(40), diff: diffBody.diff })));
  });
});

describe('POST /v1/code-reviews MERGE_REQUEST (API-58)', () => {
  it('refuses a merge request key that is not a pull request number', async () => {
    await expect(create(fakeDeps(), { ...mergeRequestBody, mergeRequestKey: 'seven' })).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a merge request the SCM does not know', async () => {
    await expect(create(fakeDeps({ pullRequest: async () => undefined }), mergeRequestBody)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses a closed or merged merge request with merge_request_not_open', async () => {
    const pullRequest = async () => ({ state: 'closed' as const, baseSha: baseCommit, headSha: headCommit, sourceBranch: 'feature', targetBranch: 'main' });
    const error = await create(fakeDeps({ pullRequest }), mergeRequestBody).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiProblem);
    expect(error).toMatchObject({ status: 422, type: 'merge_request_not_open' });
  });

  it('creates a review of an open merge request at the SCM-reported head', async () => {
    const pullRequest = vi.fn(async () => ({ state: 'open' as const, baseSha: baseCommit, headSha: headCommit, sourceBranch: 'feature', targetBranch: 'main' }));
    const checkout = vi.fn(async () => ({ repositoryPath: '/clones/acme/widgets.git', base: baseCommit, head: headCommit }));
    const response = await create(fakeDeps({ pullRequest, checkout }), mergeRequestBody);
    expect(response.status).toBe(201);
    expect(pullRequest).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', number: 7 });
    await vi.waitFor(() => expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ baseCommitKey: baseCommit, headCommitKey: headCommit })));
  });

  it('refuses post: true on a merge request because publishing is not implemented', () => {
    expect(parses(fakeDeps(), { ...mergeRequestBody, post: true })).toBe(false);
  });
});

describe('Retry-After for created reviews (API-67)', () => {
  it('sends 30 seconds once the first check is due, and the time left before it', () => {
    const created = Date.parse('2026-01-01T00:00:00.000Z');
    expect(retryAfterSince(created, created + 30_000)).toBe(30);
    expect(retryAfterSince(created, created + 10_000)).toBe(20);
  });
});

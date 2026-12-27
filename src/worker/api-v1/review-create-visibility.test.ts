import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiProblem } from './problem.ts';
import { createApiKey } from './keys.ts';
import type { ApiRoute } from './router.ts';
import { findCreatedReview, reviewCreateRoutes, type ReviewCreateDeps } from './review-create.ts';
import { reviewRoutes } from './reviews.ts';
import type { ReviewResult, InlineFinding } from '../../review/types.ts';
import type { Job } from '../types.ts';
import { findingsCommand, reviewsCommand } from '../cli/reviews.ts';
import type { CliContext } from '../cli/context.ts';
import type * as Remote from '../cli/remote.ts';

const state = vi.hoisted(() => ({
  dataDir: '',
  jobs: [] as Job[],
  dispatch: (_path: string): Promise<unknown> => Promise.resolve({ ok: false, message: 'unset' }),
}));

vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
  get providerUrl() { return 'http://127.0.0.1:9'; },
}));

// The CLI reads the API through apiGet; route it straight into the server's route handlers.
vi.mock('../cli/remote.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof Remote>()),
  apiGet: async (_context: unknown, path: string, query: Record<string, string | undefined> = {}) => {
    const defined = Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined);
    return state.dispatch(`${path}?${new URLSearchParams(defined).toString()}`);
  },
}));

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-review-visibility-'));
  state.jobs = [];
  state.dispatch = dispatch;
});

afterEach(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

const finding = {
  path: 'src/a.ts', line: 12, side: 'RIGHT', title: 'Null check', body: 'Guard the value.', severity: 'HIGH',
} as unknown as InlineFinding;

/** The stub model's answer: one inline finding and a confidence score of 4. */
const modelResult = {
  summary: 'Mostly fine.', verdict: 'COMMENT', confidence: 4, findings: [finding], outsideDiff: [], filesReviewed: 1,
} as unknown as ReviewResult;

function deps(overrides: Partial<ReviewCreateDeps> = {}): ReviewCreateDeps {
  return {
    repositories: async () => [{ owner: 'acme', repo: 'widgets', repositoryId: 4242 }],
    checkout: async () => ({ repositoryPath: '/clones/acme/widgets.git', base: 'b'.repeat(40), head: 'c'.repeat(40) }),
    applyDiff: async () => 'd'.repeat(40),
    pullRequest: async () => undefined,
    review: async () => modelResult,
    ...overrides,
  };
}

/** Creates a review through the real POST route and waits until the stub model has finished it. */
async function createAndFinish(d: ReviewCreateDeps, body: Record<string, unknown>): Promise<string> {
  const handler = reviewCreateRoutes(d)[0];
  const key = createApiKey({ name: 'review visibility', expiresInDays: 30, creator: 'owner@example.test' }).key;
  const response = await handler.handler({ key, params: {}, query: {}, body: handler.body!.parse(body) });
  const created = response as { body: { id: string } };
  await vi.waitFor(() => expect(findCreatedReview(created.body.id)?.status).toBe('COMPLETED'));
  return created.body.id;
}

const commitBody = {
  repositoryId: '4242', changeType: 'COMMITS', baseCommitKey: 'b'.repeat(40), headCommitKey: 'c'.repeat(40), sourceBranch: 'feature', targetBranch: 'main',
};
const diffBody = {
  repositoryId: '4242', changeType: 'DIFF', diff: 'diff --git a/a.txt b/a.txt\n', commitKeys: ['a'.repeat(40), 'b'.repeat(40)], sourceBranch: 'feature', targetBranch: 'main',
};

function job(overrides: Record<string, unknown>): Job {
  return {
    id: 'job-1', generation: 1, status: 'completed', createdAt: Date.now(), owner: 'acme', repo: 'widgets', number: 9, head: 'f'.repeat(40), ...overrides,
  } as unknown as Job;
}

/** Serves a GET path from the real review routes, the same way the HTTP server would. */
async function dispatch(path: string): Promise<unknown> {
  const url = new URL(path, 'http://api.test');
  if (url.pathname.startsWith('/v1/repositories/')) return { ok: true, body: { fullName: 'acme/widgets' } };
  const key = createApiKey({ name: 'review visibility read', expiresInDays: 30, creator: 'owner@example.test' }).key;
  for (const route of reviewRoutes({ jobs: async () => state.jobs }) as ApiRoute[]) {
    const names = [...route.path.matchAll(/:(\w+)/g)].map((match) => match[1]);
    const pattern = new RegExp(`^${route.path.replace(/:(\w+)/g, '([^/]+)')}$`);
    const match = pattern.exec(url.pathname);
    if (!match || route.method !== 'GET') continue;
    const params = Object.fromEntries(names.map((name, index) => [name, decodeURIComponent(match[index + 1])]));
    const query = route.query ? route.query.parse(Object.fromEntries(url.searchParams)) : {};
    try {
      const answer = await route.handler({ key, params, query, body: undefined } as Parameters<ApiRoute['handler']>[0]);
      return { ok: true, body: (answer as { body: unknown }).body };
    } catch (error) {
      return { ok: false, message: error instanceof ApiProblem ? error.title : String(error) };
    }
  }
  return { ok: false, message: 'no route' };
}

function cliContext(out: string[]): CliContext {
  return {
    env: {},
    configDir: state.dataDir,
    stdout: (text) => out.push(text),
    stderr: () => {},
    fetch: globalThis.fetch,
    isTTY: false,
  };
}

describe('created reviews are visible through the routes and the CLI', () => {
  it('CLI-40 a created review keeps its findings for GET /v1/findings and findings list', async () => {
    const id = await createAndFinish(deps(), diffBody);

    const out: string[] = [];
    expect(await findingsCommand(['list', '--review-id', id, '--json'], cliContext(out))).toBe(0);
    const listed: { items: { reviewId: string; title: string }[] } = JSON.parse(out.join(''));
    expect(listed.items).toEqual([expect.objectContaining({ reviewId: id, title: 'Null check' })]);
  });

  it('CLI-57 review list keeps a created merge request under its owner, repository and number', async () => {
    const pullRequest = async () => ({ state: 'open' as const, baseSha: 'a'.repeat(40), headSha: 'e'.repeat(40), sourceBranch: 'feature', targetBranch: 'main' });
    const checkout = async () => ({ repositoryPath: '/clones/acme/widgets.git', base: 'a'.repeat(40), head: 'e'.repeat(40) });
    const id = await createAndFinish(deps({ pullRequest, checkout }), { repositoryId: '4242', changeType: 'MERGE_REQUEST', mergeRequestKey: '7' });

    const out: string[] = [];
    expect(await reviewsCommand(['list', '--repository-id', '4242', '--json'], cliContext(out))).toBe(0);
    const listed: { items: { id: string; owner: string; repo: string; number: number | null; head: string | null }[] } = JSON.parse(out.join(''));
    expect(listed.items).toEqual([expect.objectContaining({ id, owner: 'acme', repo: 'widgets', number: 7, head: 'e'.repeat(40) })]);
  });

  it('CLI-62 a created DIFF review reports the commit its diff makes as its head', async () => {
    const id = await createAndFinish(deps(), diffBody);

    const out: string[] = [];
    expect(await reviewsCommand(['get', id, '--json'], cliContext(out))).toBe(0);
    const review: { head: string; number: number | null; owner: string; repo: string } = JSON.parse(out.join(''));
    expect(review).toEqual(expect.objectContaining({ owner: 'acme', repo: 'widgets', number: null, head: 'd'.repeat(40) }));
  });

  it('CLI-109 a created review reports its confidence score at the top level and in result', async () => {
    const id = await createAndFinish(deps(), commitBody);

    const out: string[] = [];
    expect(await reviewsCommand(['get', id, '--json'], cliContext(out))).toBe(0);
    const review: { head: string; confidenceScore: number; result: { confidenceScore: number; body: string } } = JSON.parse(out.join(''));
    expect(review.head).toBe('c'.repeat(40));
    expect(review.confidenceScore).toBe(4);
    expect(review.result).toEqual({ body: 'Mostly fine.', confidenceScore: 4 });
  });

  it('CLI-110 cancelled and superseded jobs report SKIPPED, and comment replies are not reviews', async () => {
    state.jobs = [
      job({ id: 'cancelled-1', status: 'cancelled' }),
      job({ id: 'superseded-1', status: 'superseded' }),
      job({ id: 'comment-1', status: 'completed', commentId: 55, parentCommentId: 54 }),
    ];

    const out: string[] = [];
    expect(await reviewsCommand(['list', '--status', 'SKIPPED', '--json'], cliContext(out))).toBe(0);
    const listed: { items: { id: string; status: string }[] } = JSON.parse(out.join(''));
    // Both jobs are created in the same instant or a millisecond apart, so their order is not part of the claim.
    expect(listed.items.map((item) => [item.id, item.status]).sort()).toEqual([['cancelled-1', 'SKIPPED'], ['superseded-1', 'SKIPPED']]);

    expect(await dispatch('/v1/code-reviews/comment-1')).toEqual({ ok: false, message: 'Not found' });
    expect(await dispatch('/v1/findings?reviewId=comment-1')).toEqual({ ok: false, message: 'Not found' });
  });
});

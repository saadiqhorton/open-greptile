import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ReviewResult } from '../../review/types.ts';
import type { Job } from '../types.ts';
import { createApiKey, type ApiKeyRole } from './keys.ts';
import { handleApiV1, type ApiRoute } from './router.ts';
import { maxReviewCreationsPerHour, maxReviewRequestBodyBytes, reviewCreateRoutes, type ReviewCreateDeps } from './review-create.ts';
import { insertCreatedReview, type CreatedReviewRecord } from './review-create-store.ts';
import { reviewRoutes } from './reviews.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const servers: Server[] = [];
const baseCommit = 'b'.repeat(40);
const headCommit = 'c'.repeat(40);

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-parity-proof-api-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
  rmSync(state.dataDir, { recursive: true, force: true });
});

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

async function serve(routes: ApiRoute[]): Promise<number> {
  const server = createServer((req, res) => {
    void handleApiV1(req, res, routes);
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  return (server.address() as AddressInfo).port;
}

function call(port: number, method: string, path: string, options: { headers?: Record<string, string>; body?: string } = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined && headers['content-length'] === undefined) {
    headers['content-length'] = String(Buffer.byteLength(options.body));
  }
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders; json: Record<string, unknown> }>();
  const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : {} });
    });
  });
  req.on('error', reject);
  req.end(options.body);
  return promise;
}

function keyWith(role: ApiKeyRole) {
  return createApiKey({ name: `${role.toLowerCase()} proof key`, expiresInDays: null, creator: 'test', role }).secret;
}

function bearer(secret: string) {
  return { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
}

const createBody = JSON.stringify({
  changeType: 'COMMITS',
  repositoryId: '4242',
  baseCommitKey: 'abc1234',
  headCommitKey: 'def5678',
  sourceBranch: 'feature',
  targetBranch: 'main',
});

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

describe('API parity proofs', () => {
  it('API-59 POST code-reviews answers 201 with a Location header and PENDING status and the limits are documented constants', async () => {
    const routes = reviewCreateRoutes(fakeDeps());
    const port = await serve(routes);
    const response = await call(port, 'POST', '/v1/code-reviews', { headers: bearer(keyWith('MEMBER')), body: createBody });
    expect(response.status).toBe(201);
    expect(response.headers.location).toBe(`/v1/code-reviews/${response.json.id as string}`);
    expect(response.json.status).toBe('PENDING');
    expect(routes[0].bodyLimit).toBe(18_200_000);
    expect(maxReviewRequestBodyBytes).toBe(18_200_000);
    expect(maxReviewCreationsPerHour).toBe(700);
  });

  it('API-63 a viewer key is refused POST code-reviews with 403 permission_required naming reviews:create while members and admins create', async () => {
    const port = await serve(reviewCreateRoutes(fakeDeps()));
    const refused = await call(port, 'POST', '/v1/code-reviews', { headers: bearer(keyWith('VIEWER')), body: createBody });
    expect(refused.status).toBe(403);
    expect(refused.json.type).toBe('permission_required');
    expect(refused.json.permission).toBe('reviews:create');
    const member = await call(port, 'POST', '/v1/code-reviews', { headers: bearer(keyWith('MEMBER')), body: createBody });
    expect(member.status).toBe(201);
    const admin = await call(port, 'POST', '/v1/code-reviews', { headers: bearer(keyWith('ADMIN')), body: createBody });
    expect(admin.status).toBe(201);
  });

  it('API-63 a viewer key reads a code review it is refused to create and gets 404 not_found rather than 403', async () => {
    const port = await serve(reviewRoutes({ jobs: async () => [] }));
    const read = await call(port, 'GET', '/v1/code-reviews/no-such-review', { headers: bearer(keyWith('VIEWER')) });
    expect(read.status).toBe(404);
    expect(read.json.type).toBe('not_found');
  });

  it('API-67 a created review still running answers GET with Retry-After and omits it once final', async () => {
    const stamp = new Date(Date.now() - 1_000).toISOString();
    const running = recordFor({ status: 'REVIEWING_FILES', createdAt: stamp, updatedAt: stamp });
    insertCreatedReview(running);
    const port = await serve(reviewRoutes({ jobs: async () => [] }));
    const pending = await call(port, 'GET', `/v1/code-reviews/${running.id}`, { headers: bearer(keyWith('VIEWER')) });
    expect(pending.status).toBe(200);
    expect(pending.headers['retry-after']).toBeDefined();
    const final = recordFor({ status: 'COMPLETED' });
    insertCreatedReview(final);
    const done = await call(port, 'GET', `/v1/code-reviews/${final.id}`, { headers: bearer(keyWith('VIEWER')) });
    expect(done.status).toBe(200);
    expect(done.headers['retry-after']).toBeUndefined();
  });
});

describe('API-67 for reviews started by the pull request', () => {
  it('API-67 a running job answers GET with Retry-After and a finished one omits it', async () => {
    const jobs = (['running', 'completed'] as const).map((status) => ({
      id: `job-${status}`, generation: 1, owner: 'acme', repo: 'widgets', number: 3, head: headCommit, status, createdAt: Date.now(),
    }));
    const port = await serve(reviewRoutes({ jobs: async () => jobs as unknown as Job[] }));
    const headers = { authorization: `Bearer ${createApiKey({ name: 'poll', expiresInDays: 30, creator: 'owner@example.test' }).secret}` };
    const running = await call(port, 'GET', '/v1/code-reviews/job-running', { headers });
    expect(Number(running.headers['retry-after'])).toBeGreaterThan(0);
    const done = await call(port, 'GET', '/v1/code-reviews/job-completed', { headers });
    expect(done.status).toBe(200);
    expect(done.headers['retry-after']).toBeUndefined();
  });
});

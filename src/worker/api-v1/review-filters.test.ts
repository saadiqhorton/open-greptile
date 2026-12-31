import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey } from './keys.ts';
import { handleApiV1 } from './router.ts';
import { reviewRoutes } from './reviews.ts';
import { saveReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

// store.ts caches its SQLite connection, so one data directory serves the whole file.
let jobs: Job[] = [];
const servers: Server[] = [];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-review-filters-'));
});

afterAll(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(state.dataDir, { recursive: true, force: true });
});

async function serve() {
  const server = createServer((req, res) => {
    void handleApiV1(req, res, reviewRoutes({ jobs: async () => jobs }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

function call(port: number, method: string, path: string, options: { headers?: Record<string, string>; body?: string } = {}) {
  const headers: Record<string, string> = { ...options.headers };
  if (options.body !== undefined && headers['content-length'] === undefined) {
    headers['content-length'] = String(Buffer.byteLength(options.body));
  }
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders; text: string; json: Record<string, unknown> }>();
  const req = httpRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode ?? 0, headers: res.headers, text, json: text ? JSON.parse(text) : {} });
    });
  });
  req.on('error', reject);
  req.end(options.body);
  return promise;
}

function bearer(secret: string) {
  return { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
}

function newSecret() {
  return createApiKey({ name: 'review filters test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

function jobRecord(overrides: Partial<Job> & { id: string }): Job {
  return {
    generation: 1,
    owner: 'acme',
    repo: 'web',
    number: 7,
    head: 'abc123',
    installationId: 1,
    status: 'completed',
    createdAt: Date.UTC(2025, 0, 1),
    ...overrides,
  };
}

function reviewRecord(overrides: Partial<StoredReview> = {}): StoredReview {
  return {
    summary: 'Looks fine.',
    verdict: 'findings',
    confidence: 4,
    findings: [],
    outsideDiff: [],
    filesReviewed: 1,
    ...overrides,
  } as StoredReview;
}

function finding(overrides: Record<string, unknown> = {}) {
  return {
    path: 'src/app.ts',
    line: 12,
    side: 'RIGHT',
    severity: 'P1',
    title: 'Null check missing',
    body: 'value may be undefined',
    ...overrides,
  };
}

describe('v1 review filters', () => {
  it('API-32 filters code reviews by a GitHub remoteUrl and answers an empty page for an unrecognised one', async () => {
    jobs = [
      jobRecord({ id: 'flt-api32-web', owner: 'acme', repo: 'web', createdAt: 3 }),
      jobRecord({ id: 'flt-api32-api', owner: 'acme', repo: 'api', createdAt: 2 }),
    ];
    const port = await serve();
    const secret = newSecret();
    const match = await call(port, 'GET', `/v1/code-reviews?remoteUrl=${encodeURIComponent('https://github.com/acme/web.git')}`, { headers: bearer(secret) });
    expect(match.status).toBe(200);
    expect((match.json.items as { id: string }[]).map((item) => item.id)).toEqual(['flt-api32-web']);
    const unknown = await call(port, 'GET', `/v1/code-reviews?remoteUrl=${encodeURIComponent('https://gitlab.com/acme/web')}`, { headers: bearer(secret) });
    expect(unknown.status).toBe(200);
    expect(unknown.json.items).toEqual([]);
  });

  it('API-33 filters code reviews by repositoryId and answers an empty page for an unknown id', async () => {
    jobs = [
      jobRecord({ id: 'flt-api33-numeric', repositoryId: 4242, createdAt: 5 }),
      jobRecord({ id: 'flt-api33-other', owner: 'acme', repo: 'api', createdAt: 4 }),
    ];
    const port = await serve();
    const secret = newSecret();
    const match = await call(port, 'GET', '/v1/code-reviews?repositoryId=4242', { headers: bearer(secret) });
    expect((match.json.items as { id: string }[]).map((item) => item.id)).toEqual(['flt-api33-numeric']);
    const unknown = await call(port, 'GET', '/v1/code-reviews?repositoryId=999999', { headers: bearer(secret) });
    expect(unknown.status).toBe(200);
    expect(unknown.json.items).toEqual([]);
  });

  it('API-37 GET /v1/findings refuses a request with no selector or with reviewId combined with another selector', async () => {
    jobs = [];
    const port = await serve();
    const secret = newSecret();
    const none = await call(port, 'GET', '/v1/findings', { headers: bearer(secret) });
    expect(none.status).toBe(400);
    expect(none.json).toMatchObject({ type: 'bad_request', status: 400 });
    const combined = await call(port, 'GET', '/v1/findings?reviewId=flt-api37&repositoryId=4242&mergeRequestKey=7', { headers: bearer(secret) });
    expect(combined.status).toBe(400);
    expect(combined.json).toMatchObject({ type: 'bad_request', status: 400 });
  });

  it('API-38 GET /v1/findings with repositoryId and mergeRequestKey lists one merge request findings newest review first', async () => {
    jobs = [
      jobRecord({ id: 'flt-api38-old', repositoryId: 4242, number: 7, createdAt: 10 }),
      jobRecord({ id: 'flt-api38-new', repositoryId: 4242, number: 7, createdAt: 20 }),
      jobRecord({ id: 'flt-api38-other', repositoryId: 4242, number: 8, createdAt: 30 }),
    ];
    saveReview('flt-api38-old:1', reviewRecord({ findings: [finding({ title: 'old finding' })] as unknown as StoredReview['findings'] }));
    saveReview('flt-api38-new:1', reviewRecord({ findings: [finding({ title: 'new a' }), finding({ title: 'new b' })] as unknown as StoredReview['findings'] }));
    saveReview('flt-api38-other:1', reviewRecord({ findings: [finding({ title: 'other pull request' })] as unknown as StoredReview['findings'] }));
    const port = await serve();
    const response = await call(port, 'GET', '/v1/findings?repositoryId=4242&mergeRequestKey=7', { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    expect((response.json.items as { title: string }[]).map((item) => item.title)).toEqual(['new a', 'new b', 'old finding']);
  });

  it('API-38 GET /v1/findings refuses mergeRequestKey without repositoryId', async () => {
    const port = await serve();
    const response = await call(port, 'GET', '/v1/findings?mergeRequestKey=7', { headers: bearer(newSecret()) });
    expect(response.status).toBe(400);
    expect(response.json).toMatchObject({ type: 'bad_request', status: 400 });
  });

  it('API-69 list items carry skipReason CANCELLED for a cancelled job and null for a completed one', async () => {
    jobs = [
      jobRecord({ id: 'flt-api69-cancelled', status: 'cancelled', createdAt: 2 }),
      jobRecord({ id: 'flt-api69-done', status: 'completed', createdAt: 1 }),
    ];
    const port = await serve();
    const response = await call(port, 'GET', '/v1/code-reviews', { headers: bearer(newSecret()) });
    const reasons = (response.json.items as { id: string; skipReason: string | null }[]).map((item) => [item.id, item.skipReason]);
    expect(reasons).toEqual([['flt-api69-cancelled', 'CANCELLED'], ['flt-api69-done', null]]);
  });
});

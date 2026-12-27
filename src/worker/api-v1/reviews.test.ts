import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey } from './keys.ts';
import { handleApiV1 } from './router.ts';
import { reviewRoutes } from './reviews.ts';
import { repositoryIdFor } from './routes.ts';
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
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-reviews-'));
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
  return createApiKey({ name: 'reviews test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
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

describe('v1 review routes', () => {
  it('keeps a same-titled finding at another line across reruns, newest run first', async () => {
    const job = jobRecord({ id: 'rev-reruns', number: 41, generation: 2 });
    jobs = [job];
    saveReview(`${job.id}:1`, reviewRecord({ findings: [finding({ line: 10 })] as StoredReview['findings'] }));
    saveReview(`${job.id}:2`, reviewRecord({
      findings: [finding({ line: 40 })] as StoredReview['findings'],
      outsideDiff: [finding({ line: 90, title: 'Retry missing' })] as StoredReview['outsideDiff'],
    }));
    const port = await serve();
    const response = await call(port, 'GET', `/v1/findings?repositoryId=${repositoryIdFor(job)}&mergeRequestKey=41`, { headers: bearer(newSecret()) });
    expect((response.json.items as { lineStart: number }[]).map((item) => item.lineStart)).toEqual([40, 90, 10]);
  });

  it('API-28 finding objects carry reviewId, filePath, lineStart, title, body and severity', async () => {
    const job = jobRecord({ id: 'rev-api28', status: 'completed' });
    jobs = [job];
    saveReview(`${job.id}:${job.generation}`, reviewRecord({ findings: [finding()] as StoredReview['findings'] }));
    const port = await serve();
    const response = await call(port, 'GET', `/v1/findings?reviewId=${job.id}`, { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    const [item] = response.json.items as Record<string, unknown>[];
    expect(Object.keys(item).sort()).toEqual(['body', 'filePath', 'lineStart', 'reviewId', 'severity', 'title']);
    expect(item).toMatchObject({ reviewId: job.id, filePath: 'src/app.ts', lineStart: 12, title: 'Null check missing', body: 'value may be undefined', severity: 'P1' });
  });

  it('API-29 maps legacy severity labels to P0-P2 on read and reports unrecognised values as null', async () => {
    const job = jobRecord({ id: 'rev-api29', status: 'completed' });
    jobs = [job];
    saveReview(`${job.id}:${job.generation}`, reviewRecord({
      findings: [
        finding({ severity: 'critical', title: 'a' }),
        finding({ severity: 'high', title: 'b' }),
        finding({ severity: 'medium', title: 'c' }),
        finding({ severity: 'bogus', title: 'd' }),
      ] as unknown as StoredReview['findings'],
    }));
    const port = await serve();
    const response = await call(port, 'GET', `/v1/findings?reviewId=${job.id}`, { headers: bearer(newSecret()) });
    const severities = (response.json.items as { title: string; severity: string | null }[]).map((item) => [item.title, item.severity]);
    expect(severities).toEqual([['a', 'P0'], ['b', 'P1'], ['c', 'P2'], ['d', null]]);
  });

  it('API-31 returns one review by id with status, result body, confidenceScore and findings', async () => {
    const job = jobRecord({ id: 'rev-api31', status: 'completed' });
    jobs = [job];
    saveReview(`${job.id}:${job.generation}`, reviewRecord({ summary: 'Summary text', confidence: 3, findings: [finding()] as StoredReview['findings'] }));
    const port = await serve();
    const response = await call(port, 'GET', `/v1/code-reviews/${job.id}`, { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({
      id: job.id,
      status: 'COMPLETED',
      owner: 'acme',
      repo: 'web',
      number: 7,
      head: 'abc123',
      result: { body: 'Summary text', confidenceScore: 3 },
    });
    expect(response.json.findings).toHaveLength(1);
  });

  it('API-36 returns 404 not_found for a code review or findings review id that does not exist', async () => {
    jobs = [];
    const port = await serve();
    const secret = newSecret();
    const missing = await call(port, 'GET', '/v1/code-reviews/no-such-review', { headers: bearer(secret) });
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ type: 'not_found', status: 404, instance: '/v1/code-reviews/no-such-review' });
    const findings = await call(port, 'GET', '/v1/findings?reviewId=no-such-review', { headers: bearer(secret) });
    expect(findings.status).toBe(404);
    expect(findings.json).toMatchObject({ type: 'not_found', status: 404 });
  });

  it('API-68 completed review result carries body and confidenceScore, and result is null before completion', async () => {
    const done = jobRecord({ id: 'rev-api68-done', status: 'completed' });
    const running = jobRecord({ id: 'rev-api68-running', status: 'running', number: 8 });
    jobs = [done, running];
    saveReview(`${done.id}:${done.generation}`, reviewRecord({ summary: 'Body', confidence: 5 }));
    const port = await serve();
    const secret = newSecret();
    const completed = await call(port, 'GET', `/v1/code-reviews/${done.id}`, { headers: bearer(secret) });
    expect(completed.json.result).toEqual({ body: 'Body', confidenceScore: 5 });
    const pending = await call(port, 'GET', `/v1/code-reviews/${running.id}`, { headers: bearer(secret) });
    expect(pending.json.result).toBeNull();
  });

  it('API-72 maps queued, running, completed, failed and filtered jobs to PENDING, REVIEWING_FILES, COMPLETED, FAILED and SKIPPED', async () => {
    jobs = [
      jobRecord({ id: 'rev-api72-queued', status: 'queued', createdAt: 5 }),
      jobRecord({ id: 'rev-api72-running', status: 'running', createdAt: 4 }),
      jobRecord({ id: 'rev-api72-completed', status: 'completed', createdAt: 3 }),
      jobRecord({ id: 'rev-api72-failed', status: 'failed', createdAt: 2 }),
      jobRecord({ id: 'rev-api72-filtered', status: 'filtered', createdAt: 1 }),
    ];
    const port = await serve();
    const secret = newSecret();
    const response = await call(port, 'GET', '/v1/code-reviews', { headers: bearer(secret) });
    const statuses = (response.json.items as { id: string; status: string }[]).map((item) => [item.id, item.status]);
    expect(statuses).toEqual([
      ['rev-api72-queued', 'PENDING'],
      ['rev-api72-running', 'REVIEWING_FILES'],
      ['rev-api72-completed', 'COMPLETED'],
      ['rev-api72-failed', 'FAILED'],
      ['rev-api72-filtered', 'SKIPPED'],
    ]);
    const summarising = await call(port, 'GET', '/v1/code-reviews?status=GENERATING_SUMMARY', { headers: bearer(secret) });
    expect(summarising.json.items).toEqual([]);
  });
});

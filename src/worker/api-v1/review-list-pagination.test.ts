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
import type { Job } from '../types.ts';

// API-8 and API-52 on the code review list: pageSize and cursor behave the same on GET /v1/code-reviews
// as on the repository and rule lists, and the review list defaults to 20 with a maximum of 100.

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

let jobs: Job[] = [];
const servers: Server[] = [];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-review-pages-'));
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

function call(port: number, path: string, headers: Record<string, string>) {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders; json: Record<string, any> }>();
  const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path, headers, agent: false }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode ?? 0, headers: res.headers, json: text ? JSON.parse(text) : {} });
    });
  });
  req.on('error', reject);
  req.end();
  return promise;
}

function jobRecord(index: number, status: Job['status'] = 'completed'): Job {
  return {
    id: `page-${String(index).padStart(3, '0')}-${randomUUID().slice(0, 8)}`,
    generation: 1,
    owner: 'acme',
    repo: 'web',
    number: index,
    head: `head${index}`,
    installationId: 1,
    status,
    createdAt: Date.UTC(2025, 0, 1) + index * 1000,
  };
}

function bearer(secret: string) {
  return { authorization: `Bearer ${secret}` };
}

function newSecret() {
  return createApiKey({ name: 'review pages test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

describe('code review list pagination', () => {
  it('API-52 defaults a code review page to 20 and caps pageSize at 100', async () => {
    jobs = Array.from({ length: 105 }, (_, index) => jobRecord(index + 1));
    const port = await serve();
    const secret = newSecret();
    const defaults = await call(port, '/v1/code-reviews', bearer(secret));
    expect(defaults.status).toBe(200);
    expect(defaults.json.items).toHaveLength(20);
    expect(typeof defaults.json.nextCursor).toBe('string');
    const capped = await call(port, '/v1/code-reviews?pageSize=500', bearer(secret));
    expect(capped.json.items).toHaveLength(100);
  });

  it('API-8 walks every review through nextCursor and ends with a null nextCursor', async () => {
    jobs = Array.from({ length: 45 }, (_, index) => jobRecord(index + 1));
    const port = await serve();
    const secret = newSecret();
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard += 1) {
      const path: string = `/v1/code-reviews?pageSize=10${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const page = await call(port, path, bearer(secret));
      expect(page.status).toBe(200);
      seen.push(...page.json.items.map((item: { id: string }) => item.id));
      cursor = page.json.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(seen).toHaveLength(45);
    expect(new Set(seen).size).toBe(45);
  });

  it('API-8 refuses pageSize below 1 with bad_request and a cursor from another status filter with invalid_cursor', async () => {
    jobs = Array.from({ length: 30 }, (_, index) => jobRecord(index + 1));
    const port = await serve();
    const secret = newSecret();
    for (const pageSize of ['0', '-3', 'abc']) {
      const response = await call(port, `/v1/code-reviews?pageSize=${pageSize}`, bearer(secret));
      expect(response.status).toBe(400);
      expect(response.json.type).toBe('bad_request');
    }
    const first = await call(port, '/v1/code-reviews?pageSize=5', bearer(secret));
    expect(first.json.nextCursor).not.toBeNull();
    const otherFilter = await call(port, `/v1/code-reviews?status=FAILED&pageSize=5&cursor=${encodeURIComponent(first.json.nextCursor)}`, bearer(secret));
    expect(otherFilter.status).toBe(400);
    expect(otherFilter.json.type).toBe('invalid_cursor');
    const garbage = await call(port, '/v1/code-reviews?cursor=not-a-cursor', bearer(secret));
    expect(garbage.json.type).toBe('invalid_cursor');
  });

  it('API-8 answers an empty findings page with a null nextCursor for a review that has no findings', async () => {
    jobs = [jobRecord(1, 'completed')];
    const port = await serve();
    const secret = newSecret();
    const page = await call(port, `/v1/findings?reviewId=${jobs[0].id}`, bearer(secret));
    expect(page.status).toBe(200);
    expect(page.json).toEqual({ items: [], nextCursor: null });
  });
});

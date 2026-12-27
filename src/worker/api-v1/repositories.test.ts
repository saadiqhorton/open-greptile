import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeStore } from '../store.ts';
import { createApiKey } from './keys.ts';
import { handleApiV1 } from './router.ts';
import { apiV1Routes, type V1Repository } from './routes.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

let repositories: V1Repository[] = [];
const servers: Server[] = [];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-repositories-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  repositories = [
    { owner: 'acme', repo: 'web', repositoryId: 101 },
    { owner: 'acme', repo: 'api', repositoryId: 102 },
    { owner: 'Other', repo: 'Web', repositoryId: 201 },
  ];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

async function serve() {
  const routes = apiV1Routes({ repositories: async () => repositories });
  const server = createServer((req, res) => {
    void handleApiV1(req, res, routes);
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  return (server.address() as AddressInfo).port;
}

function call(port: number, method: string, path: string, options: { headers?: Record<string, string> } = {}) {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders; json: Record<string, any> }>();
  const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: options.headers, agent: false }, (res) => {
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

function bearer(secret: string) {
  return { authorization: `Bearer ${secret}` };
}

function newSecret() {
  return createApiKey({ name: 'repositories test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

describe('API v1 repositories', () => {
  it('API-43 lists repositories sorted by name, then owner, with each id and fullName', async () => {
    const port = await serve();
    const response = await call(port, 'GET', '/v1/repositories', { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    expect(response.json.items.map((item: { fullName: string }) => item.fullName)).toEqual(['acme/api', 'acme/web', 'Other/Web']);
    expect(response.json.items[0]).toMatchObject({ id: '102', owner: 'acme', name: 'api', fullName: 'acme/api' });
    expect(response.json.nextCursor).toBeNull();
  });

  it('API-43 filters by a case-insensitive whole repository name, not a substring', async () => {
    const port = await serve();
    const key = newSecret();
    const byName = await call(port, 'GET', '/v1/repositories?name=WEB', { headers: bearer(key) });
    expect(byName.json.items.map((item: { fullName: string }) => item.fullName)).toEqual(['acme/web', 'Other/Web']);
    const partial = await call(port, 'GET', '/v1/repositories?name=we', { headers: bearer(key) });
    expect(partial.status).toBe(200);
    expect(partial.json.items).toEqual([]);
  });

  it('API-43 resolves a remoteUrl to the matching repository id, ignoring scheme, www and .git', async () => {
    const port = await serve();
    const key = newSecret();
    for (const remote of ['github.com/acme/api', 'https://www.github.com/acme/api.git', 'GitHub.com/ACME/api/']) {
      const response = await call(port, 'GET', `/v1/repositories?remoteUrl=${encodeURIComponent(remote)}`, { headers: bearer(key) });
      expect(response.status, remote).toBe(200);
      expect(response.json.items.map((item: { id: string }) => item.id), remote).toEqual(['102']);
    }
    const unknown = await call(port, 'GET', `/v1/repositories?remoteUrl=${encodeURIComponent('github.com/acme/missing')}`, { headers: bearer(key) });
    expect(unknown.json.items).toEqual([]);
  });

  it('API-43 refuses a remoteUrl that is not a GitHub owner/repo with 400 bad_request', async () => {
    const port = await serve();
    const response = await call(port, 'GET', `/v1/repositories?remoteUrl=${encodeURIComponent('gitlab.com/acme/api')}`, { headers: bearer(newSecret()) });
    expect(response.status).toBe(400);
    expect(response.json.type).toBe('bad_request');
  });

  it('API-43 rejects name or remoteUrl values over 2048 characters and unknown query parameters', async () => {
    const port = await serve();
    const key = newSecret();
    const long = 'a'.repeat(2049);
    const tooLong = await call(port, 'GET', `/v1/repositories?name=${long}`, { headers: bearer(key) });
    expect(tooLong.status).toBe(400);
    expect(tooLong.json.type).toBe('bad_request');
    const unknown = await call(port, 'GET', '/v1/repositories?owner=acme', { headers: bearer(key) });
    expect(unknown.status).toBe(400);
    expect(unknown.json.type).toBe('unknown_field');
  });

  it('API-43 pages by pageSize with a default of 50, caps pageSize at 100 and follows nextCursor to the end', async () => {
    repositories = Array.from({ length: 101 }, (_, index) => ({ owner: 'acme', repo: `r${String(index).padStart(3, '0')}`, repositoryId: 1000 + index }));
    const port = await serve();
    const key = newSecret();
    const first = await call(port, 'GET', '/v1/repositories', { headers: bearer(key) });
    expect(first.json.items).toHaveLength(50);
    expect(first.json.nextCursor).not.toBeNull();

    const capped = await call(port, 'GET', '/v1/repositories?pageSize=500', { headers: bearer(key) });
    expect(capped.json.items).toHaveLength(100);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const query = cursor === null ? '?pageSize=40' : `?pageSize=40&cursor=${encodeURIComponent(cursor)}`;
      const page = await call(port, 'GET', `/v1/repositories${query}`, { headers: bearer(key) });
      // The documented list shape, asserted by the two checks below.
      const body = page.json as { items: { name: string }[]; nextCursor: string | null };
      seen.push(...body.items.map((item) => item.name));
      cursor = body.nextCursor;
    } while (cursor !== null);
    expect(seen).toHaveLength(101);
    expect(new Set(seen).size).toBe(101);
  });

  it('API-43 rejects pageSize below 1 with bad_request and a foreign cursor with invalid_cursor', async () => {
    const port = await serve();
    const key = newSecret();
    const zero = await call(port, 'GET', '/v1/repositories?pageSize=0', { headers: bearer(key) });
    expect(zero.status).toBe(400);
    expect(zero.json.type).toBe('bad_request');
    const cursor = (await call(port, 'GET', '/v1/repositories?pageSize=1', { headers: bearer(key) })).json.nextCursor;
    const reused = await call(port, 'GET', `/v1/repositories?pageSize=1&name=web&cursor=${encodeURIComponent(cursor)}`, { headers: bearer(key) });
    expect(reused.status).toBe(400);
    expect(reused.json.type).toBe('invalid_cursor');
  });

  it('API-44 returns one repository by id and 404 not_found for an unknown id', async () => {
    const port = await serve();
    const key = newSecret();
    const found = await call(port, 'GET', '/v1/repositories/201', { headers: bearer(key) });
    expect(found.status).toBe(200);
    expect(found.json).toMatchObject({ id: '201', fullName: 'Other/Web' });
    const missing = await call(port, 'GET', '/v1/repositories/999', { headers: bearer(key) });
    expect(missing.status).toBe(404);
    expect(missing.json.type).toBe('not_found');
  });

  it('API-45 keeps a GitHub repository id when the repository is renamed on the same owner', async () => {
    const port = await serve();
    const key = newSecret();
    repositories = [{ owner: 'acme', repo: 'web-renamed', repositoryId: 101 }];
    const listed = await call(port, 'GET', '/v1/repositories?remoteUrl=github.com/acme/web-renamed', { headers: bearer(key) });
    expect(listed.json.items).toEqual([expect.objectContaining({ id: '101', fullName: 'acme/web-renamed' })]);
    const byId = await call(port, 'GET', '/v1/repositories/101', { headers: bearer(key) });
    expect(byId.json).toMatchObject({ id: '101', name: 'web-renamed' });
    const old = await call(port, 'GET', `/v1/repositories?remoteUrl=${encodeURIComponent('github.com/acme/web')}`, { headers: bearer(key) });
    expect(old.json.items).toEqual([]);
  });
});

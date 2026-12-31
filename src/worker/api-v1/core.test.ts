import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createApiKey, listApiKeys, revokeApiKey, verifyApiKey } from './keys.ts';
import { ApiProblem, sendProblem } from './problem.ts';
import { handleApiV1, type ApiRoute } from './router.ts';
import { paginate } from './pagination.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const day = 24 * 60 * 60 * 1000;
const servers: Server[] = [];

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-v1-'));
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(state.dataDir, { recursive: true, force: true });
});

function keyFile() {
  return join(state.dataDir, 'api-keys.json');
}

function problemOf(run: () => unknown): ApiProblem {
  try {
    run();
  } catch (error) {
    if (error instanceof ApiProblem) return error;
    throw error;
  }
  throw new Error('expected an ApiProblem');
}

const echo: ApiRoute = {
  method: 'POST',
  path: '/v1/echo/:id',
  bodyLimit: 64,
  body: z.strictObject({ name: z.string().min(1) }),
  query: z.strictObject({ pageSize: z.string().optional() }),
  handler: async ({ key, params, body, query }) => ({ status: 200, body: { id: params.id, keyId: key.id, body, query } }),
};

const boom: ApiRoute = {
  method: 'GET',
  path: '/v1/boom',
  handler: async () => {
    throw new Error('database password=hunter2 at /srv/data/app.db');
  },
};

const remove: ApiRoute = {
  method: 'DELETE',
  path: '/v1/things/:id',
  handler: async () => ({ status: 204 }),
};

async function serve(routes: ApiRoute[]) {
  const server = createServer((req, res) => {
    void handleApiV1(req, res, routes);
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
  return createApiKey({ name: 'test key', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

describe('API v1 keys', () => {
  it('stores only a SHA-256 hash of the secret, 0600, and returns the secret once', () => {
    const { key, secret } = createApiKey({ name: 'ci', expiresInDays: 90, creator: 'owner@example.test' });
    expect(secret).toMatch(/^og_[A-Za-z0-9_-]{43}$/);

    const file = readFileSync(keyFile(), 'utf8');
    expect(file).not.toContain(secret);
    expect(JSON.parse(file).keys[0].secretHash).toBe(createHash('sha256').update(secret).digest('hex'));
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);

    const listed = listApiKeys();
    expect(listed).toEqual([key]);
    expect(JSON.stringify(listed)).not.toContain('secretHash');
    expect(key).toMatchObject({ name: 'ci', creator: 'owner@example.test', role: 'ADMIN', revokedAt: null });
    expect(key.expiresAt! - key.createdAt).toBe(90 * day);
    expect(verifyApiKey(secret)?.id).toBe(key.id);
  });

  it('gives a key no expiry when expiresInDays is null', () => {
    const { key } = createApiKey({ name: 'forever', expiresInDays: null, creator: 'owner@example.test' });
    expect(key.expiresAt).toBeNull();
  });

  it('expires keys at the chosen lifetime and not before', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const { secret } = createApiKey({ name: 'short', expiresInDays: 30, creator: 'owner@example.test' });
    vi.setSystemTime(new Date(Date.now() + 30 * day - 1));
    expect(verifyApiKey(secret)).toBeDefined();
    vi.setSystemTime(new Date(Date.now() + 1));
    expect(verifyApiKey(secret)).toBeUndefined();
  });

  it('revokes a key at once, keeps the first revocation time, and reports unknown ids', () => {
    const { key, secret } = createApiKey({ name: 'revoke me', expiresInDays: 365, creator: 'owner@example.test' });
    expect(revokeApiKey(key.id)).toBe(true);
    const first = listApiKeys()[0].revokedAt;
    expect(first).not.toBeNull();
    expect(verifyApiKey(secret)).toBeUndefined();
    expect(revokeApiKey(key.id)).toBe(true);
    expect(listApiKeys()[0].revokedAt).toBe(first);
    expect(revokeApiKey('00000000-0000-4000-8000-000000000000')).toBe(false);
  });

  it('rejects unknown secrets and lifetimes outside 30, 90, 365 or null', () => {
    newSecret();
    expect(verifyApiKey('og_not-a-real-key')).toBeUndefined();
    const problem = problemOf(() => createApiKey({ name: 'bad', expiresInDays: 7 as never, creator: 'owner@example.test' }));
    expect(problem.status).toBe(400);
    expect(problem.type).toBe('bad_request');
  });

  it('fails closed when the key file is damaged', () => {
    writeFileSync(keyFile(), '{"version":1}');
    expect(() => verifyApiKey('og_anything')).toThrow();
  });
});

describe('API v1 problem details', () => {
  it('API-16 serves RFC 9457 problems as application/problem+json with type, title, status, detail and instance', async () => {
    const port = await (async () => {
      const server = createServer((_req, res) => {
        sendProblem(res, new ApiProblem(400, 'bad_request', 'Invalid request', 'name is required.'), '/v1/echo/1');
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      return (server.address() as AddressInfo).port;
    })();
    const response = await call(port, 'GET', '/anything');
    expect(response.status).toBe(400);
    expect(response.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(response.json).toEqual({
      type: 'bad_request',
      title: 'Invalid request',
      status: 400,
      detail: 'name is required.',
      instance: '/v1/echo/1',
    });
  });

  it('API-16 omits detail and instance when they are not given', async () => {
    const server = createServer((_req, res) => {
      sendProblem(res, new ApiProblem(503, 'busy', 'Busy'));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const response = await call((server.address() as AddressInfo).port, 'GET', '/');
    expect(response.json).toEqual({ type: 'busy', title: 'Busy', status: 503 });
  });
});

describe('API v1 router', () => {
  it('returns the handler result with the authenticated key record', async () => {
    const port = await serve([echo]);
    const secret = newSecret();
    const response = await call(port, 'POST', '/v1/echo/abc?pageSize=5', { headers: bearer(secret), body: '{"name":"a"}' });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ id: 'abc', body: { name: 'a' }, query: { pageSize: '5' } });
    expect(response.json.keyId).toBe(listApiKeys()[0].id);
  });

  it('returns 204 with no body when a handler has none to send', async () => {
    const port = await serve([remove]);
    const response = await call(port, 'DELETE', '/v1/things/1', { headers: bearer(newSecret()) });
    expect(response.status).toBe(204);
    expect(response.text).toBe('');
  });

  it('returns 401 with WWW-Authenticate for missing, malformed, unknown, revoked and expired keys', async () => {
    const port = await serve([echo]);
    const revoked = createApiKey({ name: 'r', expiresInDays: 30, creator: 'owner@example.test' });
    revokeApiKey(revoked.key.id);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const expiring = createApiKey({ name: 'e', expiresInDays: 30, creator: 'owner@example.test' });
    vi.setSystemTime(new Date('2026-02-15T00:00:00Z'));

    const headers: Array<Record<string, string>> = [
      {},
      { authorization: 'Basic abc' },
      { authorization: 'Bearer og_bad!chars' },
      { authorization: 'Bearer og_' + 'A'.repeat(43) },
      { authorization: `Bearer ${revoked.secret}` },
      { authorization: `Bearer ${expiring.secret}` },
    ];
    for (const header of headers) {
      const response = await call(port, 'POST', '/v1/echo/1', { headers: { ...header, 'content-type': 'application/json' }, body: '{"name":"a"}' });
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(response.json.type).toBe('unauthorized');
    }
  });

  it('API-26 returns 404 unknown_endpoint with detail naming the method and path for unmatched routes', async () => {
    const port = await serve([echo, boom]);
    const secret = newSecret();

    const missing = await call(port, 'GET', '/v1/missing', { headers: bearer(secret) });
    expect(missing.status).toBe(404);
    expect(missing.headers['content-type']).toBe('application/problem+json; charset=utf-8');
    expect(missing.json).toMatchObject({
      type: 'unknown_endpoint',
      status: 404,
      detail: 'No GET /v1/missing endpoint exists.',
      instance: '/v1/missing',
    });

    const wrongMethod = await call(port, 'POST', '/v1/boom', { headers: bearer(secret), body: '{}' });
    expect(wrongMethod.status).toBe(404);
    expect(wrongMethod.json.detail).toBe('No POST /v1/boom endpoint exists.');

    const trailing = await call(port, 'GET', '/v1/boom/', { headers: bearer(secret) });
    expect(trailing.json.type).toBe('unknown_endpoint');
  });

  it('API-35 returns 500 internal_server_error with internals omitted and Retry-After for unexpected errors', async () => {
    const port = await serve([boom]);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call(port, 'GET', '/v1/boom', { headers: bearer(newSecret()) });
    expect(response.status).toBe(500);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.json).toEqual({
      type: 'internal_server_error',
      title: 'Internal server error',
      status: 500,
      detail: 'Retry safe requests with exponential backoff, starting after the Retry-After delay.',
      instance: '/v1/boom',
    });
    expect(response.text).not.toContain('hunter2');
    expect(response.text).not.toContain('/srv');
    expect(response.text).not.toContain('stack');
  });

  it('API-35 returns 500 when the key store is damaged, not 401', async () => {
    const port = await serve([echo]);
    writeFileSync(keyFile(), '{"version":1}');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const response = await call(port, 'POST', '/v1/echo/1', { headers: bearer('og_' + 'B'.repeat(43)), body: '{"name":"a"}' });
    expect(response.status).toBe(500);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.text).not.toContain(state.dataDir);
  });

  it('returns 415 for any Content-Encoding and for a non-empty body that is not application/json', async () => {
    const port = await serve([echo]);
    const secret = newSecret();
    const gzipped = await call(port, 'POST', '/v1/echo/1', {
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: '{"name":"a"}',
    });
    expect(gzipped.status).toBe(415);
    expect(gzipped.json.type).toBe('unsupported_media_type');

    const plain = await call(port, 'POST', '/v1/echo/1', {
      headers: { authorization: `Bearer ${secret}`, 'content-type': 'text/plain' },
      body: '{"name":"a"}',
    });
    expect(plain.status).toBe(415);
  });

  it('returns 413 payload_too_large when the declared body is over the endpoint limit', async () => {
    const port = await serve([echo]);
    const body = JSON.stringify({ name: 'x'.repeat(200) });
    const response = await call(port, 'POST', '/v1/echo/1', { headers: bearer(newSecret()), body });
    expect(response.status).toBe(413);
    expect(response.json.type).toBe('payload_too_large');
  });

  it('returns 400 bad_request for invalid JSON and schema violations', async () => {
    const port = await serve([echo]);
    const secret = newSecret();
    const notJson = await call(port, 'POST', '/v1/echo/1', { headers: bearer(secret), body: '{"name":' });
    expect(notJson.status).toBe(400);
    expect(notJson.json.type).toBe('bad_request');

    const emptyName = await call(port, 'POST', '/v1/echo/1', { headers: bearer(secret), body: '{"name":""}' });
    expect(emptyName.status).toBe(400);
    expect(emptyName.json.type).toBe('bad_request');
    expect(emptyName.json.detail).toContain('name');
  });

  it('returns 400 unknown_field for undeclared body keys and query parameters', async () => {
    const port = await serve([echo]);
    const secret = newSecret();
    const bodyField = await call(port, 'POST', '/v1/echo/1', { headers: bearer(secret), body: '{"name":"a","extra":1}' });
    expect(bodyField.status).toBe(400);
    expect(bodyField.json).toMatchObject({ type: 'unknown_field', detail: 'The body field "extra" is not accepted here.' });

    const queryField = await call(port, 'POST', '/v1/echo/1?cursor=1', { headers: bearer(secret), body: '{"name":"a"}' });
    expect(queryField.status).toBe(400);
    expect(queryField.json.type).toBe('unknown_field');
  });
});

describe('API v1 pagination', () => {
  const items = Array.from({ length: 10 }, (_, index) => index);
  const scope = 'repositories|org-1|';

  it('API-49 pages through a list with the cursor and omits nextCursor on the last page', () => {
    const first = paginate(items, { pageSize: '4', defaultSize: 20, max: 100, scope });
    expect(first.items).toEqual([0, 1, 2, 3]);
    expect(first.nextCursor).not.toBeNull();
    expect(first.nextCursor!.length).toBeLessThanOrEqual(64);

    const second = paginate(items, { pageSize: '4', cursor: first.nextCursor!, defaultSize: 20, max: 100, scope });
    expect(second.items).toEqual([4, 5, 6, 7]);
    const last = paginate(items, { pageSize: '4', cursor: second.nextCursor!, defaultSize: 20, max: 100, scope });
    expect(last).toEqual({ items: [8, 9], nextCursor: null });
  });

  it('API-49 restarts the list when cursor is omitted', () => {
    const page = paginate(items, { pageSize: '4', defaultSize: 20, max: 100, scope });
    paginate(items, { pageSize: '4', cursor: page.nextCursor!, defaultSize: 20, max: 100, scope });
    expect(paginate(items, { pageSize: '4', defaultSize: 20, max: 100, scope })).toEqual(page);
  });

  it('API-49 rejects malformed, foreign, filter-mismatched, old-version and oversized cursors with invalid_cursor', () => {
    const valid = paginate(items, { pageSize: '4', defaultSize: 20, max: 100, scope }).nextCursor!;
    const payload = valid.slice('v1.'.length);
    const cases = [
      'garbage',
      '',
      'v1.!!!!',
      `v1.${payload}!`,
      `v0.${payload}`,
      'v1.' + 'a'.repeat(62),
      'v1.' + Buffer.from('4.0123456789abcdef01234567').toString('base64url'),
    ];
    for (const cursor of cases) {
      const problem = problemOf(() => paginate(items, { cursor, pageSize: '4', defaultSize: 20, max: 100, scope }));
      expect(problem.status).toBe(400);
      expect(problem.type).toBe('invalid_cursor');
    }

    const foreignList = problemOf(() => paginate(items, { cursor: valid, defaultSize: 20, max: 100, scope: 'webhooks|org-1|' }));
    expect(foreignList.type).toBe('invalid_cursor');
    const otherOrg = problemOf(() => paginate(items, { cursor: valid, defaultSize: 20, max: 100, scope: 'repositories|org-2|' }));
    expect(otherOrg.type).toBe('invalid_cursor');
    const otherFilters = problemOf(() => paginate(items, { cursor: valid, defaultSize: 20, max: 100, scope: 'repositories|org-1|archived' }));
    expect(otherFilters.type).toBe('invalid_cursor');
  });

  it('caps pageSize at max, defaults it when absent, and rejects values that are not positive integers', () => {
    const many = Array.from({ length: 150 }, (_, index) => index);
    expect(paginate(many, { defaultSize: 20, max: 100, scope }).items).toHaveLength(20);
    expect(paginate(many, { pageSize: '500', defaultSize: 20, max: 100, scope }).items).toHaveLength(100);
    for (const pageSize of ['0', '-1', '1.5', 'abc', '']) {
      const problem = problemOf(() => paginate(many, { pageSize, defaultSize: 20, max: 100, scope }));
      expect(problem.type).toBe('bad_request');
    }
  });
});

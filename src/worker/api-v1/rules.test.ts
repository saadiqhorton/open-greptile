import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey } from './keys.ts';
import { handleApiV1 } from './router.ts';
import { activeRulesFor, ruleRoutes } from './rules.ts';
import type { StoredRule } from './rules-store.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const servers: Server[] = [];

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-rules-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(state.dataDir, { recursive: true, force: true });
});

async function serve() {
  const server = createServer((req, res) => {
    void handleApiV1(req, res, ruleRoutes());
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
  return createApiKey({ name: 'rules test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

function ruleRecord(index: number, overrides: Partial<StoredRule> = {}): StoredRule {
  const stamp = new Date(Date.UTC(2025, 0, 1, 0, 0, index)).toISOString();
  return {
    id: randomUUID(),
    type: 'CUSTOM_INSTRUCTION',
    body: `rule ${index}`,
    status: 'ACTIVE',
    scopes: {},
    namespaceId: null,
    parentId: null,
    openGreptileGenerated: false,
    createdAt: stamp,
    updatedAt: stamp,
    ...overrides,
  };
}

/** Writes rules in the store's own file format, oldest first. */
function seedRules(rules: StoredRule[]) {
  writeFileSync(join(state.dataDir, 'custom-rules.json'), JSON.stringify({ version: 1, rules, updatedAt: new Date().toISOString() }));
}

function bodiesOf(json: Record<string, unknown>) {
  return (json.items as Array<{ body: string }>).map((item) => item.body);
}

function post(port: number, secret: string, payload: unknown) {
  return call(port, 'POST', '/v1/custom-rules', { headers: bearer(secret), body: JSON.stringify(payload) });
}

function condition(field: 'repository' | 'filepath', value: string) {
  return { field, operator: 'MATCHES' as const, value };
}

describe('API v1 custom rules', () => {
  it('API-10 accepts {} and one AND or OR group of repository and filepath conditions', async () => {
    const port = await serve();
    const secret = newSecret();
    const scopes = [
      {},
      { AND: [condition('repository', 'acme/*')] },
      {
        OR: [
          condition('repository', 'acme/api'),
          { AND: [condition('filepath', 'src/**/*.ts, !src/**/*.test.ts'), condition('repository', 'acme/web')] },
        ],
      },
    ];
    for (const scope of scopes) {
      const res = await post(port, secret, { body: 'Prefer early returns', scopes: scope });
      expect(res.status).toBe(201);
      expect(res.json.scopes).toEqual(scope);
    }
  });

  it('API-10 rejects malformed scopes, nesting over 20 levels and more than 2,048 JSON nodes with 400 bad_request', async () => {
    const port = await serve();
    const secret = newSecret();
    const malformed: unknown[] = [
      condition('repository', 'acme/api'),
      { AND: [] },
      { AND: [condition('branch' as 'filepath', 'main')] },
      { AND: [{ field: 'repository', operator: 'EQUALS', value: 'acme/api' }] },
      { AND: [condition('repository', '')] },
      { AND: [condition('repository', 'acme/api, !')] },
      { AND: [1] },
      { AND: [condition('repository', 'acme/api')], OR: [condition('repository', 'acme/api')] },
      null,
    ];
    for (const scopes of malformed) {
      const res = await post(port, secret, { body: 'Prefer early returns', scopes });
      expect(res.status).toBe(400);
      expect(res.json.type).toContain('bad_request');
    }

    let nested: unknown = condition('repository', 'acme/api');
    for (let groups = 0; groups < 9; groups += 1) nested = { AND: [nested] };
    expect((await post(port, secret, { body: 'Deep but allowed', scopes: nested })).status).toBe(201);
    expect((await post(port, secret, { body: 'Too deep', scopes: { AND: [nested] } })).status).toBe(400);

    const wide = { AND: Array.from({ length: 700 }, () => condition('repository', 'a')) };
    expect((await post(port, secret, { body: 'Too many nodes', scopes: wide })).status).toBe(400);
  });

  it('API-10 rejects scopes over 16,384 bytes as JSON and accepts scopes just under it', async () => {
    const port = await serve();
    const secret = newSecret();
    const large = { AND: [condition('filepath', 'x'.repeat(16_000))] };
    expect((await post(port, secret, { body: 'Under the limit', scopes: large })).status).toBe(201);
    const over = { AND: [condition('filepath', 'x'.repeat(16_400))] };
    const res = await post(port, secret, { body: 'Over the limit', scopes: over });
    expect(res.status).toBe(400);
  });

  it('API-10 applies repository and filepath globs with ! exclusions in activeRulesFor', () => {
    seedRules([
      ruleRecord(0, { id: 'everywhere', body: 'everywhere', scopes: {} }),
      ruleRecord(1, { id: 'source', body: 'source only', scopes: { AND: [condition('repository', 'Acme/*'), condition('filepath', 'src/**/*.ts, !src/**/*.test.ts')] } }),
      ruleRecord(2, { id: 'either', body: 'web or other', scopes: { OR: [condition('repository', 'other/repo'), condition('repository', 'acme/web')] } }),
      ruleRecord(3, { id: 'paused', body: 'paused', status: 'INACTIVE', scopes: {} }),
    ]);

    expect(activeRulesFor('acme', 'api', 'src/app.ts').map((rule) => rule.id)).toEqual(['everywhere', 'source']);
    expect(activeRulesFor('acme', 'api', 'src/app.test.ts').map((rule) => rule.id)).toEqual(['everywhere']);
    expect(activeRulesFor('acme', 'api').map((rule) => rule.id)).toEqual(['everywhere', 'source']);
    expect(activeRulesFor('acme', 'web').map((rule) => rule.id)).toEqual(['everywhere', 'source', 'either']);
    expect(activeRulesFor('other', 'repo').map((rule) => rule.id)).toEqual(['everywhere', 'either']);
  });

  it('API-11 deletes a top-level rule and its PATTERN children with 204', async () => {
    seedRules([
      ruleRecord(0, { id: 'pattern', type: 'PATTERN', body: 'pattern parent' }),
      ruleRecord(1, { id: 'child', parentId: 'pattern', body: 'pattern child' }),
      ruleRecord(2, { id: 'other', body: 'unrelated' }),
    ]);
    const port = await serve();
    const secret = newSecret();

    const res = await call(port, 'DELETE', '/v1/custom-rules/pattern', { headers: bearer(secret) });
    expect(res.status).toBe(204);
    expect(res.text).toBe('');

    const left = await call(port, 'GET', '/v1/custom-rules', { headers: bearer(secret) });
    expect(bodiesOf(left.json)).toEqual(['unrelated']);
  });

  it('API-11 rejects deleting a child rule directly with 400 bad_request', async () => {
    seedRules([
      ruleRecord(0, { id: 'pattern', type: 'PATTERN', body: 'pattern parent' }),
      ruleRecord(1, { id: 'child', parentId: 'pattern', body: 'pattern child' }),
    ]);
    const port = await serve();
    const secret = newSecret();

    const res = await call(port, 'DELETE', '/v1/custom-rules/child', { headers: bearer(secret) });
    expect(res.status).toBe(400);
    expect(res.json.type).toContain('bad_request');

    const still = await call(port, 'GET', '/v1/custom-rules/child', { headers: bearer(secret) });
    expect(still.status).toBe(200);
  });

  it('API-11 returns 404 not_found when deleting an unknown rule id', async () => {
    const port = await serve();
    const res = await call(port, 'DELETE', `/v1/custom-rules/${randomUUID()}`, { headers: bearer(newSecret()) });
    expect(res.status).toBe(404);
    expect(res.json.type).toContain('not_found');
  });

  it('API-12 gets one rule by id and returns 404 not_found for an unknown id', async () => {
    const rule = ruleRecord(0, { body: 'Prefer early returns', namespaceId: 'ns-1' });
    seedRules([rule]);
    const port = await serve();
    const secret = newSecret();

    const found = await call(port, 'GET', `/v1/custom-rules/${rule.id}`, { headers: bearer(secret) });
    expect(found.status).toBe(200);
    expect(found.json).toMatchObject({ id: rule.id, type: 'CUSTOM_INSTRUCTION', body: 'Prefer early returns', status: 'ACTIVE', scopes: {}, namespaceId: 'ns-1', parentId: null, childCount: 0, openGreptileGenerated: false });

    const missing = await call(port, 'GET', `/v1/custom-rules/${randomUUID()}`, { headers: bearer(secret) });
    expect(missing.status).toBe(404);
    expect(missing.json.type).toContain('not_found');
  });

  it('API-13 lists newest first with pageSize default 20, a maximum of 100 and cursor pagination', async () => {
    seedRules(Array.from({ length: 101 }, (_, index) => ruleRecord(index)));
    const port = await serve();
    const secret = newSecret();

    const first = await call(port, 'GET', '/v1/custom-rules', { headers: bearer(secret) });
    expect(first.status).toBe(200);
    expect(bodiesOf(first.json)).toHaveLength(20);
    expect(bodiesOf(first.json)[0]).toBe('rule 100');
    const cursor = first.json.nextCursor as string;
    expect(typeof cursor).toBe('string');

    const second = await call(port, 'GET', `/v1/custom-rules?cursor=${cursor}`, { headers: bearer(secret) });
    expect(bodiesOf(second.json)[0]).toBe('rule 80');

    const capped = await call(port, 'GET', '/v1/custom-rules?pageSize=500', { headers: bearer(secret) });
    expect(bodiesOf(capped.json)).toHaveLength(100);
  });

  it('API-13 filters by status, type, openGreptileGenerated, search, namespaceId and parentId', async () => {
    seedRules([
      ruleRecord(0, { id: 'pattern-parent', type: 'PATTERN', body: 'Pattern parent' }),
      ruleRecord(1, { id: 'pattern-child', parentId: 'pattern-parent', body: 'Child rule' }),
      ruleRecord(2, { body: 'Use Strict null checks' }),
      ruleRecord(3, { status: 'INACTIVE', body: 'Avoid any' }),
      ruleRecord(4, { namespaceId: 'ns-1', body: 'Namespace only' }),
    ]);
    const port = await serve();
    const secret = newSecret();
    const list = (query: string) => call(port, 'GET', `/v1/custom-rules?${query}`, { headers: bearer(secret) });

    expect(bodiesOf((await list('status=INACTIVE')).json)).toEqual(['Avoid any']);
    expect(bodiesOf((await list('type=PATTERN')).json)).toEqual(['Pattern parent']);
    expect(bodiesOf((await list('search=STRICT')).json)).toEqual(['Use Strict null checks']);
    expect(bodiesOf((await list('namespaceId=ns-1')).json)).toEqual(['Namespace only']);
    expect(bodiesOf((await list('parentId=pattern-parent')).json)).toEqual(['Child rule']);
    expect(bodiesOf((await list('openGreptileGenerated=true')).json)).toEqual([]);
    expect(bodiesOf((await list('openGreptileGenerated=false')).json)).toHaveLength(5);

    expect(bodiesOf((await list('status=ACTIVE&status=INACTIVE')).json)).toHaveLength(5);
    const invalid = await list('status=NOPE');
    expect(invalid.status).toBe(400);
  });

  it('API-13 rejects a cursor issued for different filters with 400 invalid_cursor and accepts a changed pageSize', async () => {
    seedRules(Array.from({ length: 5 }, (_, index) => ruleRecord(index)));
    const port = await serve();
    const secret = newSecret();

    const first = await call(port, 'GET', '/v1/custom-rules?status=ACTIVE&pageSize=2', { headers: bearer(secret) });
    const cursor = first.json.nextCursor as string;
    expect(cursor).toBeTruthy();

    const resized = await call(port, 'GET', `/v1/custom-rules?status=ACTIVE&pageSize=3&cursor=${cursor}`, { headers: bearer(secret) });
    expect(resized.status).toBe(200);
    expect(bodiesOf(resized.json)).toHaveLength(3);

    const otherFilters = await call(port, 'GET', `/v1/custom-rules?status=INACTIVE&cursor=${cursor}`, { headers: bearer(secret) });
    expect(otherFilters.status).toBe(400);
    expect(otherFilters.json.type).toContain('invalid_cursor');
  });

  it('API-53 merge-patches only the fields sent, null scopes resets to {} and null namespaceId makes the rule org-wide', async () => {
    const port = await serve();
    const secret = newSecret();
    const created = await post(port, secret, { body: 'Prefer early returns', scopes: { AND: [condition('repository', 'acme/*')] }, namespaceId: 'ns-1' });
    expect(created.status).toBe(201);
    const path = `/v1/custom-rules/${created.json.id as string}`;
    const patch = (payload: unknown) => call(port, 'PATCH', path, { headers: bearer(secret), body: JSON.stringify(payload) });

    const renamed = await patch({ body: 'Prefer guard clauses' });
    expect(renamed.status).toBe(200);
    expect(renamed.json).toMatchObject({ body: 'Prefer guard clauses', scopes: { AND: [condition('repository', 'acme/*')] }, namespaceId: 'ns-1', status: 'ACTIVE' });

    const cleared = await patch({ scopes: null, namespaceId: null });
    expect(cleared.status).toBe(200);
    expect(cleared.json).toMatchObject({ body: 'Prefer guard clauses', scopes: {}, namespaceId: null });

    const ignored = await patch({ status: 'IGNORED' });
    expect(ignored.status).toBe(200);
    expect(ignored.json.status).toBe('IGNORED');
  });

  it('API-53 rejects SUGGESTED status, unknown fields, an empty patch and an unknown rule id', async () => {
    const port = await serve();
    const secret = newSecret();
    const created = await post(port, secret, { body: 'Prefer early returns' });
    const path = `/v1/custom-rules/${created.json.id as string}`;
    const patch = (payload: unknown) => call(port, 'PATCH', path, { headers: bearer(secret), body: JSON.stringify(payload) });

    expect((await patch({ status: 'SUGGESTED' })).status).toBe(400);
    expect((await patch({ id: 'other' })).status).toBe(400);
    expect((await patch({})).status).toBe(400);
    expect((await patch({ body: '   ' })).status).toBe(400);

    const missing = await call(port, 'PATCH', `/v1/custom-rules/${randomUUID()}`, { headers: bearer(secret), body: JSON.stringify({ body: 'x' }) });
    expect(missing.status).toBe(404);
    expect(missing.json.type).toContain('not_found');
  });

  it('API-54 creates an ACTIVE rule by default, returns 201 and stores the file 0600', async () => {
    const port = await serve();
    const secret = newSecret();
    const res = await post(port, secret, { body: 'Prefer early returns' });
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ type: 'CUSTOM_INSTRUCTION', body: 'Prefer early returns', status: 'ACTIVE', scopes: {}, namespaceId: null, parentId: null, childCount: 0, openGreptileGenerated: false });
    expect(typeof res.json.id).toBe('string');

    expect((await post(port, secret, { body: 'Draft', status: 'SUGGESTED' })).json.status).toBe('SUGGESTED');
    expect((await post(port, secret, { body: 'Off', status: 'INACTIVE' })).json.status).toBe('INACTIVE');
    expect((await post(port, secret, { body: 'Ignored', status: 'IGNORED' })).status).toBe(400);

    expect(statSync(join(state.dataDir, 'custom-rules.json')).mode & 0o777).toBe(0o600);
  });

  it('API-54 rejects empty, whitespace-only and over-limit bodies, counting UTF-8 bytes', async () => {
    const port = await serve();
    const secret = newSecret();

    expect((await post(port, secret, { body: '' })).status).toBe(400);
    expect((await post(port, secret, { body: ' \n\t ' })).status).toBe(400);

    expect((await post(port, secret, { body: 'x'.repeat(102_400) })).status).toBe(201);
    expect((await post(port, secret, { body: 'x'.repeat(102_401) })).status).toBe(400);
    // 60,000 characters of two bytes each is 120,000 bytes, over the limit.
    expect((await post(port, secret, { body: 'é'.repeat(60_000) })).status).toBe(400);
    // The transport limit does not preempt the schema: an oversized body answers 400, not 413.
    expect((await post(port, secret, { body: 'x'.repeat(200_000) })).status).toBe(400);
  });

  it('API-54 rejects creating rule number 5,001 for an organization with 5,000 top-level rules', async () => {
    seedRules(Array.from({ length: 5_000 }, (_, index) => ruleRecord(index)));
    const port = await serve();
    const res = await post(port, newSecret(), { body: 'One too many' });
    expect(res.status).toBe(400);
    expect(String(res.json.detail)).toContain('5,000');
  });
});

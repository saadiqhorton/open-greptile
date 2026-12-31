import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey } from './keys.ts';
import { handleApiV1 } from './router.ts';
import { activeRulesFor, maxUserTopLevelRules, ruleRoutes } from './rules.ts';
import { listStoredRules, saveRule, type StoredRule } from './rules-store.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const servers: Server[] = [];

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-rule-parity-'));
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
  return createApiKey({ name: 'rule parity test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

function create(port: number, secret: string, body: unknown) {
  return call(port, 'POST', '/v1/custom-rules', { headers: bearer(secret), body: JSON.stringify(body) });
}

function patch(port: number, secret: string, id: string, body: unknown) {
  return call(port, 'PATCH', `/v1/custom-rules/${id}`, { headers: bearer(secret), body: JSON.stringify(body) });
}

function get(port: number, secret: string, path: string) {
  return call(port, 'GET', path, { headers: bearer(secret) });
}

function seed(overrides: Partial<StoredRule> & { id: string }): void {
  const now = new Date().toISOString();
  saveRule({
    type: 'CUSTOM_INSTRUCTION',
    body: 'Prefer early returns.',
    status: 'ACTIVE',
    scopes: {},
    namespaceId: null,
    parentId: null,
    openGreptileGenerated: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

function writeRules(rules: unknown[]): void {
  writeFileSync(join(state.dataDir, 'custom-rules.json'), JSON.stringify({ version: 1, rules }));
}

function record(overrides: Partial<StoredRule> = {}): StoredRule {
  const stamp = new Date(Date.UTC(2025, 0, 1)).toISOString();
  return {
    id: randomUUID(),
    type: 'CUSTOM_INSTRUCTION',
    body: 'Bulk rule',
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

describe('RULE-18 custom rule body and count limits', () => {
  it('RULE-18 rejects a whitespace-only body on create', async () => {
    const port = await serve();
    const res = await create(port, newSecret(), { body: '   ' });
    expect(res.status).toBe(400);
  });

  it('RULE-18 counts only person-written top-level rules toward the 5,000 limit', async () => {
    const port = await serve();
    const secret = newSecret();
    writeRules([
      ...Array.from({ length: maxUserTopLevelRules - 1 }, () => record()),
      record({ openGreptileGenerated: true }),
    ]);
    const allowed = await create(port, secret, { body: 'The last person-written rule' });
    expect(allowed.status).toBe(201);
    const refused = await create(port, secret, { body: 'One rule too many' });
    expect(refused.status).toBe(400);
    expect(refused.json.detail).toContain('5,000');
  });
});

describe('RULE-20 namespaceId on custom rules', () => {
  it('RULE-20 create without namespaceId stores an organization-wide rule', async () => {
    const port = await serve();
    const res = await create(port, newSecret(), { body: 'Organization rule' });
    expect(res.status).toBe(201);
    expect(res.json.namespaceId).toBeNull();
  });

  it('RULE-20 create with namespaceId stores it and PATCH null makes the rule organization-wide', async () => {
    const port = await serve();
    const secret = newSecret();
    const created = await create(port, secret, { body: 'Team rule', namespaceId: 'team-a' });
    expect(created.status).toBe(201);
    expect(created.json.namespaceId).toBe('team-a');
    const updated = await patch(port, secret, created.json.id as string, { namespaceId: null });
    expect(updated.status).toBe(200);
    expect(updated.json.namespaceId).toBeNull();
  });

  it('RULE-20 list filters custom rules by namespaceId', async () => {
    const port = await serve();
    const secret = newSecret();
    seed({ id: randomUUID(), body: 'Team rule', namespaceId: 'team-a' });
    seed({ id: randomUUID(), body: 'Organization rule', namespaceId: null });
    const res = await get(port, secret, '/v1/custom-rules?namespaceId=team-a');
    expect(res.status).toBe(200);
    expect((res.json.items as Array<{ body: string }>).map((item) => item.body)).toEqual(['Team rule']);
  });
});

describe('RULE-21 PATTERN rules and child rules', () => {
  it('RULE-21 child rule links to a PATTERN parent whose childCount counts it', async () => {
    const port = await serve();
    const secret = newSecret();
    const parent = await create(port, secret, { body: 'Pattern rule', type: 'PATTERN' });
    expect(parent.status).toBe(201);
    const child = await create(port, secret, { body: 'Child rule', parentId: parent.json.id as string });
    expect(child.status).toBe(201);
    expect(child.json.parentId).toBe(parent.json.id);
    const detail = await get(port, secret, `/v1/custom-rules/${parent.json.id as string}`);
    expect(detail.json.childCount).toBe(1);
  });

  it('RULE-21 parentId must be a UUID', async () => {
    const port = await serve();
    const res = await create(port, newSecret(), { body: 'Child rule', parentId: 'not-a-uuid' });
    expect(res.status).toBe(400);
  });

  it('RULE-21 parentId must name an existing top-level PATTERN rule', async () => {
    const port = await serve();
    const secret = newSecret();
    const plainId = randomUUID();
    seed({ id: plainId, body: 'Plain rule' });
    expect((await create(port, secret, { body: 'Child rule', parentId: plainId })).status).toBe(400);
    expect((await create(port, secret, { body: 'Child rule', parentId: randomUUID() })).status).toBe(400);
  });

  it('RULE-21 a PATTERN rule cannot be a child rule', async () => {
    const port = await serve();
    const secret = newSecret();
    const parentId = randomUUID();
    seed({ id: parentId, type: 'PATTERN', body: 'Pattern rule' });
    const res = await create(port, secret, { body: 'Nested pattern', type: 'PATTERN', parentId });
    expect(res.status).toBe(400);
  });
});

describe('RULE-22 rule status and review use', () => {
  it('RULE-22 SUGGESTED and INACTIVE rules are used only after PATCH sets ACTIVE', async () => {
    const port = await serve();
    const secret = newSecret();
    const suggested = await create(port, secret, { body: 'Suggested rule', status: 'SUGGESTED' });
    const inactive = await create(port, secret, { body: 'Inactive rule', status: 'INACTIVE' });
    expect(activeRulesFor('acme', 'web').map((rule) => rule.id)).toEqual([]);
    await patch(port, secret, suggested.json.id as string, { status: 'ACTIVE' });
    expect(activeRulesFor('acme', 'web').map((rule) => rule.id)).toEqual([suggested.json.id]);
    await patch(port, secret, inactive.json.id as string, { status: 'ACTIVE' });
    expect(activeRulesFor('acme', 'web').map((rule) => rule.id).sort()).toEqual([suggested.json.id, inactive.json.id].sort());
  });

  it('RULE-22 IGNORED is set by PATCH and leaves the rule out of reviews', async () => {
    const port = await serve();
    const secret = newSecret();
    const active = await create(port, secret, { body: 'Active rule' });
    expect(activeRulesFor('acme', 'web').map((rule) => rule.id)).toEqual([active.json.id]);
    const ignored = await patch(port, secret, active.json.id as string, { status: 'IGNORED' });
    expect(ignored.status).toBe(200);
    expect(activeRulesFor('acme', 'web')).toEqual([]);
  });

  it('RULE-22 IGNORED is refused on create', async () => {
    const port = await serve();
    expect((await create(port, newSecret(), { body: 'Ignored rule', status: 'IGNORED' })).status).toBe(400);
  });
});

describe('RULE-23 rule type', () => {
  it('RULE-23 PATTERN type is accepted on create and CUSTOM_INSTRUCTION is the default', async () => {
    const port = await serve();
    const secret = newSecret();
    expect((await create(port, secret, { body: 'Plain rule' })).json.type).toBe('CUSTOM_INSTRUCTION');
    expect((await create(port, secret, { body: 'Pattern rule', type: 'PATTERN' })).json.type).toBe('PATTERN');
  });

  it('RULE-23 PATCH changes the type of a rule with no children', async () => {
    const port = await serve();
    const secret = newSecret();
    const created = await create(port, secret, { body: 'Plain rule', type: 'PATTERN' });
    const updated = await patch(port, secret, created.json.id as string, { type: 'CUSTOM_INSTRUCTION' });
    expect(updated.status).toBe(200);
    expect(updated.json.type).toBe('CUSTOM_INSTRUCTION');
  });

  it('RULE-23 a PATTERN rule with child rules cannot become CUSTOM_INSTRUCTION', async () => {
    const port = await serve();
    const secret = newSecret();
    const parent = await create(port, secret, { body: 'Pattern rule', type: 'PATTERN' });
    await create(port, secret, { body: 'Child rule', parentId: parent.json.id as string });
    const res = await patch(port, secret, parent.json.id as string, { type: 'CUSTOM_INSTRUCTION' });
    expect(res.status).toBe(400);
  });

  it('RULE-23 a child rule cannot become a PATTERN rule', async () => {
    const port = await serve();
    const secret = newSecret();
    const parent = await create(port, secret, { body: 'Pattern rule', type: 'PATTERN' });
    const child = await create(port, secret, { body: 'Child rule', parentId: parent.json.id as string });
    const res = await patch(port, secret, child.json.id as string, { type: 'PATTERN' });
    expect(res.status).toBe(400);
  });
});

describe('RULE-25 scopes grammar', () => {
  it('RULE-25 scopes accept the empty object and one AND or OR group', async () => {
    const port = await serve();
    const secret = newSecret();
    const valid = [
      {},
      { AND: [{ field: 'repository', operator: 'MATCHES', value: 'acme/*' }] },
      { OR: [{ field: 'filepath', operator: 'MATCHES', value: 'src/**' }] },
    ];
    for (const scopes of valid) {
      expect((await create(port, secret, { body: 'Scoped rule', scopes })).status).toBe(201);
    }
  });

  it('RULE-25 scopes reject a field other than repository or filepath and an operator other than MATCHES', async () => {
    const port = await serve();
    const secret = newSecret();
    const badField = { AND: [{ field: 'branch', operator: 'MATCHES', value: 'main' }] };
    const badOperator = { AND: [{ field: 'repository', operator: 'EQUALS', value: 'acme/web' }] };
    expect((await create(port, secret, { body: 'Scoped rule', scopes: badField })).status).toBe(400);
    expect((await create(port, secret, { body: 'Scoped rule', scopes: badOperator })).status).toBe(400);
  });

  it('RULE-25 AND requires every condition and OR requires any condition', () => {
    seed({ id: 'open-rule', scopes: {} });
    seed({ id: 'and-rule', scopes: { AND: [{ field: 'repository', operator: 'MATCHES', value: 'acme/web' }, { field: 'filepath', operator: 'MATCHES', value: 'src/**' }] } });
    seed({ id: 'or-rule', scopes: { OR: [{ field: 'repository', operator: 'MATCHES', value: 'acme/web' }, { field: 'filepath', operator: 'MATCHES', value: 'src/**' }] } });
    const applies = (owner: string, repo: string, filepath: string) => activeRulesFor(owner, repo, filepath).map((rule) => rule.id).sort();
    expect(applies('acme', 'web', 'src/a.ts')).toEqual(['and-rule', 'open-rule', 'or-rule']);
    expect(applies('acme', 'web', 'docs/a.md')).toEqual(['open-rule', 'or-rule']);
    expect(applies('acme', 'api', 'src/a.ts')).toEqual(['open-rule', 'or-rule']);
    expect(applies('acme', 'api', 'docs/a.md')).toEqual(['open-rule']);
  });
});

describe('LEARN-15 openGreptileGenerated flag', () => {
  it('LEARN-15 a rule written through the API is stored with openGreptileGenerated false', async () => {
    const port = await serve();
    const res = await create(port, newSecret(), { body: 'Person rule' });
    expect(res.json.openGreptileGenerated).toBe(false);
    expect(listStoredRules()[0]?.openGreptileGenerated).toBe(false);
  });

  it('LEARN-15 a stored learned rule reads back true and is filtered by openGreptileGenerated', async () => {
    const port = await serve();
    const secret = newSecret();
    const learnedId = randomUUID();
    seed({ id: learnedId, body: 'Learned rule', openGreptileGenerated: true });
    seed({ id: randomUUID(), body: 'Person rule' });
    const detail = await get(port, secret, `/v1/custom-rules/${learnedId}`);
    expect(detail.json.openGreptileGenerated).toBe(true);
    const learned = await get(port, secret, '/v1/custom-rules?openGreptileGenerated=true');
    expect((learned.json.items as Array<{ body: string }>).map((item) => item.body)).toEqual(['Learned rule']);
    const person = await get(port, secret, '/v1/custom-rules?openGreptileGenerated=false');
    expect((person.json.items as Array<{ body: string }>).map((item) => item.body)).toEqual(['Person rule']);
  });

  it('LEARN-15 a record without the flag is read as person-written', async () => {
    const port = await serve();
    const legacyId = randomUUID();
    const now = new Date().toISOString();
    writeRules([{ id: legacyId, type: 'CUSTOM_INSTRUCTION', body: 'Legacy rule', status: 'ACTIVE', scopes: {}, namespaceId: null, parentId: null, createdAt: now, updatedAt: now }]);
    const detail = await get(port, newSecret(), `/v1/custom-rules/${legacyId}`);
    expect(detail.json.openGreptileGenerated).toBe(false);
  });
});

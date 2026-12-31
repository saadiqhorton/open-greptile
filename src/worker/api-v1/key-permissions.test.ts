import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeStore, organizationReviewSettings, saveOrganizationReviewSettings, saveSettings, settingsFor } from '../store.ts';
import { createApiKey, type ApiKeyRole } from './keys.ts';
import { handleApiV1 } from './router.ts';
import { reviewSettingsRoutes } from './review-settings.ts';
import { ruleRoutes } from './rules.ts';
import { repositoryIdFor, type V1Repository } from './routes.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const repositories: V1Repository[] = [{ owner: 'acme', repo: 'web' }];
const repoId = repositoryIdFor(repositories[0]);
const servers: Server[] = [];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-key-permissions-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  saveOrganizationReviewSettings(undefined);
  saveSettings({ owner: 'acme', repo: 'web' });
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
  const routes = [...reviewSettingsRoutes({ repositories: async () => repositories }), ...ruleRoutes()];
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
  return createApiKey({ name: `${role.toLowerCase()} key`, expiresInDays: null, creator: 'test', role }).secret;
}

function bearer(secret: string) {
  return { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
}

const ruleBody = '{"body":"Prefer small functions."}';

describe('API key roles', () => {
  it('API-19 a viewer key is refused a custom rule write with 403 permission_required naming custom-rules:manage', async () => {
    const port = await serve();
    const response = await call(port, 'POST', '/v1/custom-rules', { headers: bearer(keyWith('VIEWER')), body: ruleBody });
    expect(response.status).toBe(403);
    expect(response.json).toMatchObject({ type: 'permission_required', status: 403, permission: 'custom-rules:manage' });
  });

  it('API-19 a member key is refused review settings with 403 naming organization:admin', async () => {
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(keyWith('MEMBER')), body: '{"strictness":1}' });
    expect(response.status).toBe(403);
    expect(response.json).toMatchObject({ type: 'permission_required', status: 403, permission: 'organization:admin' });
  });

  it('API-19 a member key can create a custom rule', async () => {
    const port = await serve();
    const response = await call(port, 'POST', '/v1/custom-rules', { headers: bearer(keyWith('MEMBER')), body: ruleBody });
    expect(response.status).toBe(201);
  });

  it('API-19 an admin key passes the custom rule permission check and creates the rule', async () => {
    const port = await serve();
    const response = await call(port, 'POST', '/v1/custom-rules', { headers: bearer(keyWith('ADMIN')), body: ruleBody });
    expect(response.status).toBe(201);
  });

  it('API-47 a member key cannot PATCH review settings and the organization settings stay unchanged', async () => {
    saveOrganizationReviewSettings({ strictness: 2 });
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', {
      headers: bearer(keyWith('MEMBER')),
      body: '{"autoReview":["open"],"reviewDrafts":true}',
    });
    expect(response.status).toBe(403);
    expect(response.json).toMatchObject({ permission: 'organization:admin' });
    expect(organizationReviewSettings()).toEqual({ strictness: 2 });
  });

  it('API-47 an admin key merges autoReview and reviewDrafts at organization level', async () => {
    saveOrganizationReviewSettings({ strictness: 2 });
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', {
      headers: bearer(keyWith('ADMIN')),
      body: '{"autoReview":["open"],"reviewDrafts":true}',
    });
    expect(response.status).toBe(200);
    expect(organizationReviewSettings()).toEqual({ strictness: 2, autoReview: ['open'], reviewDrafts: true });
  });

  it('API-47 an admin key merges autoReview and reviewDrafts at repository level', async () => {
    const port = await serve();
    const response = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, {
      headers: bearer(keyWith('ADMIN')),
      body: '{"autoReview":["open"],"reviewDrafts":true}',
    });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ level: 'REPOSITORY' });
    expect(settingsFor('acme', 'web').review).toEqual({ autoReview: ['open'], reviewDrafts: true });
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeStore, organizationReviewSettings, saveOrganizationReviewSettings, saveSettings, settingsFor } from '../store.ts';
import { createApiKey } from './keys.ts';
import { handleApiV1 } from './router.ts';
import { reviewSettingsRoutes } from './review-settings.ts';
import { repositoryIdFor, type V1Repository } from './routes.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const repositories: V1Repository[] = [{ owner: 'acme', repo: 'web' }];
const repoId = repositoryIdFor(repositories[0]);
const servers: Server[] = [];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-review-settings-'));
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
  const routes = reviewSettingsRoutes({ repositories: async () => repositories });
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

function bearer(secret: string) {
  return { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
}

function newSecret() {
  return createApiKey({ name: 'review settings test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

describe('review settings API', () => {
  it('API-46 GET reads organization review settings at organization level', async () => {
    saveOrganizationReviewSettings({ strictness: 2 });
    const port = await serve();
    const response = await call(port, 'GET', '/v1/review-settings', { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ level: 'ORGANIZATION', settings: { strictness: 2 } });
  });

  it('API-46 GET with repositoryId returns the repository settings over organization defaults', async () => {
    saveOrganizationReviewSettings({ strictness: 2, reviewDrafts: true });
    saveSettings({ owner: 'acme', repo: 'web', review: { strictness: 3 } });
    const port = await serve();
    const response = await call(port, 'GET', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    expect(response.json).toEqual({
      level: 'REPOSITORY',
      repositoryId: repoId,
      fullName: 'acme/web',
      reviewDrafts: true,
      settings: { strictness: 3, reviewDrafts: true, autoReview: ['open', 'push', 'rebase'] },
    });
  });

  it('API-46 repository read reports reviewDrafts false when no layer enables drafts', async () => {
    const port = await serve();
    const response = await call(port, 'GET', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    expect(response.json.reviewDrafts).toBe(false);
  });

  it('API-46 repository read includes autoReview and reviewDrafts from the repository layer', async () => {
    saveSettings({ owner: 'acme', repo: 'web', review: { autoReview: ['open'] } });
    const port = await serve();
    const response = await call(port, 'GET', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, { headers: bearer(newSecret()) });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ level: 'REPOSITORY', reviewDrafts: false, settings: { autoReview: ['open'] } });
  });

  it('API-46 cannot read team-level settings directly, so a teamId selector is refused as unknown_field', async () => {
    const port = await serve();
    const response = await call(port, 'GET', `/v1/review-settings?teamId=team-1`, { headers: bearer(newSecret()) });
    expect(response.status).toBe(400);
    expect(response.json.type).toBe('unknown_field');
  });

  it('API-46 GET returns 404 for a repositoryId that matches no repository', async () => {
    const port = await serve();
    const response = await call(port, 'GET', '/v1/review-settings?repositoryId=missing', { headers: bearer(newSecret()) });
    expect(response.status).toBe(404);
    expect(response.json.type).toBe('not_found');
  });

  it('API-46 GET requires an API key', async () => {
    const port = await serve();
    const response = await call(port, 'GET', '/v1/review-settings');
    expect(response.status).toBe(401);
    expect(response.json.type).toBe('unauthorized');
  });

  it('API-47 PATCH merges into organization settings and null clears a field', async () => {
    saveOrganizationReviewSettings({ strictness: 2, instructions: 'Be brief.' });
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', {
      headers: bearer(newSecret()),
      body: '{"strictness":1,"instructions":null}',
    });
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ level: 'ORGANIZATION', settings: { strictness: 1 } });
    expect(organizationReviewSettings()).toEqual({ strictness: 1 });
  });

  it('TRIG-26 a PATCH of triggerOnDrafts is stored and reported as reviewDrafts', async () => {
    saveOrganizationReviewSettings({ reviewDrafts: false });
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"triggerOnDrafts":true}' });
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ level: 'ORGANIZATION', settings: { reviewDrafts: true } });
    expect(organizationReviewSettings()).toEqual({ reviewDrafts: true });
  });

  it('TRIG-26 clearing triggerOnDrafts also removes a previously stored alias', async () => {
    saveOrganizationReviewSettings({ triggerOnDrafts: true, strictness: 2 });
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"triggerOnDrafts":null}' });
    expect(response.status).toBe(200);
    expect(organizationReviewSettings()).toEqual({ strictness: 2 });
  });

  it('API-47 PATCH at repository level writes only that repository layer', async () => {
    saveOrganizationReviewSettings({ strictness: 2 });
    const port = await serve();
    const response = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, {
      headers: bearer(newSecret()),
      body: '{"reviewDrafts":true}',
    });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ level: 'REPOSITORY', reviewDrafts: true, settings: { strictness: 2, reviewDrafts: true } });
    expect(organizationReviewSettings()).toEqual({ strictness: 2 });
    expect(settingsFor('acme', 'web').review).toEqual({ reviewDrafts: true });
  });

  it('API-47 PATCH merges nested objects recursively', async () => {
    const port = await serve();
    await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"filters":{"labels":["bug"]}}' });
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"filters":{"authors":["bot"]}}' });
    expect(response.status).toBe(200);
    expect(organizationReviewSettings()).toEqual({ filters: { labels: ['bug'], authors: ['bot'] } });
  });

  it('API-47 PATCH rejects unknown top-level and nested keys and stores nothing', async () => {
    const port = await serve();
    const topLevel = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"bogus":1}' });
    expect(topLevel.status).toBe(400);
    expect(topLevel.json.type).toBe('unknown_field');
    expect(topLevel.json.detail).toContain('bogus');

    const nested = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"filters":{"bogus":1}}' });
    expect(nested.status).toBe(400);
    expect(nested.json.type).toBe('unknown_field');
    expect(nested.json.detail).toContain('filters.bogus');

    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('API-47 PATCH rejects invalid values with bad_request and stores nothing', async () => {
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"strictness":9}' });
    expect(response.status).toBe(400);
    expect(response.json.type).toBe('bad_request');
    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('TIER-13 clearing a repository defaultTier with an Auto cap inherits the organization AUTO tier', async () => {
    saveOrganizationReviewSettings({ effort: 'AUTO' });
    saveSettings({ owner: 'acme', repo: 'web', review: { effort: 'BASE' } });
    const port = await serve();
    const response = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, {
      headers: bearer(newSecret()),
      body: '{"defaultTier":null,"autoMaxTier":"PLUS"}',
    });
    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ level: 'REPOSITORY', settings: { defaultTier: 'AUTO', autoMaxTier: 'PLUS' } });
    expect(settingsFor('acme', 'web').review).toEqual({ autoMaxTier: 'PLUS' });
  });

  it('TIER-13 an Auto cap is refused while the repository keeps a fixed tier', async () => {
    saveOrganizationReviewSettings({ effort: 'AUTO' });
    saveSettings({ owner: 'acme', repo: 'web', review: { effort: 'BASE' } });
    const port = await serve();
    const response = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, {
      headers: bearer(newSecret()),
      body: '{"autoMaxTier":"PLUS"}',
    });
    expect(response.status).toBe(400);
    expect(response.json.detail).toContain('defaultTier is BASE');
  });

  it('API-47 PATCH rejects an empty patch', async () => {
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{}' });
    expect(response.status).toBe(400);
    expect(response.json.type).toBe('bad_request');
  });

  it('API-47 PATCH returns 404 for a repositoryId that matches no repository', async () => {
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings?repositoryId=missing', {
      headers: bearer(newSecret()),
      body: '{"reviewDrafts":true}',
    });
    expect(response.status).toBe(404);
    expect(response.json.type).toBe('not_found');
  });

  it('API-47 PATCH requires an API key', async () => {
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { body: '{"strictness":1}', headers: { 'content-type': 'application/json' } });
    expect(response.status).toBe(401);
  });
});

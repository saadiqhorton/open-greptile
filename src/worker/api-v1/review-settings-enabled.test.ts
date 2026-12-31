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
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-review-enabled-'));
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
  return createApiKey({ name: 'review enabled test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
}

describe('review settings enabled switch', () => {
  it('SET-3 PATCH rejects enabled: null at organization level and stores nothing', async () => {
    saveOrganizationReviewSettings({ enabled: false });
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"enabled":null}' });
    expect(response.status).toBe(400);
    expect(response.json.type).toBe('bad_request');
    expect(organizationReviewSettings()).toEqual({ enabled: false });
  });

  it('SET-3 PATCH rejects enabled: null at repository level and keeps the repository layer', async () => {
    saveSettings({ owner: 'acme', repo: 'web', review: { enabled: false } });
    const port = await serve();
    const response = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, { headers: bearer(newSecret()), body: '{"enabled":null}' });
    expect(response.status).toBe(400);
    expect(response.json.type).toBe('bad_request');
    expect(settingsFor('acme', 'web').review).toEqual({ enabled: false });
  });

  it('TRIG-30 PATCH refuses to turn a disabled repository on and keeps it disabled', async () => {
    saveSettings({ owner: 'acme', repo: 'web', review: { enabled: false } });
    const port = await serve();
    const response = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, { headers: bearer(newSecret()), body: '{"enabled":true}' });
    expect(response.status).toBe(400);
    expect(response.json.type).toBe('bad_request');
    expect(settingsFor('acme', 'web').review).toEqual({ enabled: false });
  });

  it('TRIG-30 PATCH refuses to turn on a repository disabled only by organization defaults', async () => {
    saveOrganizationReviewSettings({ enabled: false });
    const port = await serve();
    const response = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, { headers: bearer(newSecret()), body: '{"enabled":true}' });
    expect(response.status).toBe(400);
    expect(settingsFor('acme', 'web').review).toBeUndefined();
    expect(organizationReviewSettings()).toEqual({ enabled: false });
  });

  it('TRIG-30 PATCH still turns organization defaults on when the organization is disabled', async () => {
    saveOrganizationReviewSettings({ enabled: false });
    const port = await serve();
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(newSecret()), body: '{"enabled":true}' });
    expect(response.status).toBe(200);
    expect(organizationReviewSettings()).toEqual({ enabled: true });
  });

  it('TRIG-30 PATCH allows disabling an enabled repository and enabling a repository that is already on', async () => {
    const port = await serve();
    const disabled = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${encodeURIComponent(repoId)}`, { headers: bearer(newSecret()), body: '{"enabled":false}' });
    expect(disabled.status).toBe(200);
    expect(settingsFor('acme', 'web').review).toEqual({ enabled: false });

    saveSettings({ owner: 'acme', repo: 'web', review: { enabled: true } });
    const enabled = await call(port, 'PATCH', `/v1/review-settings?repositoryId=${repoId}`, { headers: bearer(newSecret()), body: '{"enabled":true}' });
    expect(enabled.status).toBe(200);
    expect(settingsFor('acme', 'web').review).toEqual({ enabled: true });
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { initializeStore } from '../store.ts';
import { createApiKey } from './keys.ts';
import { handleApiV1, type ApiRoute } from './router.ts';
import { reviewSettingsRoutes } from './review-settings.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const servers: Server[] = [];

// No bodyLimit: this route takes the general /v1 limit.
const generalBody = z.strictObject({ pad: z.string() });
const general: ApiRoute = {
  method: 'POST',
  path: '/v1/general',
  body: generalBody,
  handler: async ({ body }) => ({ status: 200, body: { length: generalBody.parse(body).pad.length } }),
};

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-body-limits-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
});

async function serve(routes: ApiRoute[]) {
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

function bearer() {
  const secret = createApiKey({ name: 'body limit test', expiresInDays: 30, creator: 'owner@example.test' }).secret;
  return { authorization: `Bearer ${secret}`, 'content-type': 'application/json' };
}

describe('v1 body size limits (API-18)', () => {
  it('API-18 accepts a 200 KB body on a route without its own limit, which is above the old 128,000-byte cap', async () => {
    const port = await serve([general]);
    const body = JSON.stringify({ pad: 'x'.repeat(200_000) });
    const response = await call(port, 'POST', '/v1/general', { headers: bearer(), body });
    expect(response.status).toBe(200);
    expect(response.json).toEqual({ length: 200_000 });
  });

  it('API-18 returns 413 payload_too_large for a PATCH /v1/review-settings body over 2,000,000 bytes', async () => {
    const port = await serve(reviewSettingsRoutes({ repositories: async () => [] }));
    const body = JSON.stringify({ instructions: 'x'.repeat(2_000_000) });
    expect(Buffer.byteLength(body)).toBeGreaterThan(2_000_000);
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(), body });
    expect(response.status).toBe(413);
    expect(response.json.type).toBe('payload_too_large');
  });

  it('API-18 returns 413 payload_too_large for a general body over 50,000,000 bytes', async () => {
    const port = await serve([general]);
    const body = JSON.stringify({ pad: 'x'.repeat(50_000_000) });
    const response = await call(port, 'POST', '/v1/general', { headers: bearer(), body });
    expect(response.status).toBe(413);
    expect(response.json.type).toBe('payload_too_large');
  });

  it('API-18 does not apply the 2 MB review-settings limit to bodies under it', async () => {
    const port = await serve(reviewSettingsRoutes({ repositories: async () => [] }));
    const body = JSON.stringify({ instructions: 'x'.repeat(1_900_000) });
    expect(Buffer.byteLength(body)).toBeLessThan(2_000_000);
    const response = await call(port, 'PATCH', '/v1/review-settings', { headers: bearer(), body });
    expect(response.status).not.toBe(413);
  });
});

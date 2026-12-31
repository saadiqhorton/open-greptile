import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApiKey } from './keys.ts';
import { consumeRateLimit, rateLimitAllowance, resetRateLimits } from './rate-limit.ts';
import { handleApiV1, type ApiRoute } from './router.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const servers: Server[] = [];

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-api-v1-rate-'));
  resetRateLimits();
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  rmSync(state.dataDir, { recursive: true, force: true });
});

const ping: ApiRoute = {
  method: 'GET',
  path: '/v1/ping',
  handler: async () => ({ status: 200, body: { ok: true } }),
};

async function serve(routes: ApiRoute[]) {
  const server = createServer((req, res) => {
    void handleApiV1(req, res, routes);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

function get(port: number, headers: Record<string, string> = {}) {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number; headers: IncomingHttpHeaders }>();
  const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/v1/ping', headers, agent: false }, (res) => {
    res.resume();
    res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
  });
  req.on('error', reject);
  req.end();
  return promise;
}

describe('v1 rate-limit headers', () => {
  it('API-73 counts requests per key in a one-second window and reports the allowance, what is left and the window end', () => {
    const now = Date.parse('2026-12-30T10:00:00.250Z');
    const first = consumeRateLimit('key-a', now);
    expect(first['x-ratelimit-limit']).toBe(String(rateLimitAllowance));
    expect(first['x-ratelimit-remaining']).toBe(String(rateLimitAllowance - 1));
    // The window ends at the next whole second, in Unix seconds.
    expect(first['x-ratelimit-reset']).toBe(String(Math.ceil(Date.parse('2026-12-30T10:00:01.000Z') / 1000)));
    const second = consumeRateLimit('key-a', now + 100);
    expect(second['x-ratelimit-remaining']).toBe(String(rateLimitAllowance - 2));
  });

  it('API-73 starts a fresh window for the next second and keeps each key on its own count', () => {
    const now = Date.parse('2026-12-30T10:00:00.250Z');
    for (let i = 0; i < rateLimitAllowance; i += 1) consumeRateLimit('key-a', now);
    expect(consumeRateLimit('key-a', now)['x-ratelimit-remaining']).toBe('0');
    expect(consumeRateLimit('key-b', now)['x-ratelimit-remaining']).toBe(String(rateLimitAllowance - 1));
    expect(consumeRateLimit('key-a', now + 1_000)['x-ratelimit-remaining']).toBe(String(rateLimitAllowance - 1));
  });

  it('API-73 sends the rate-limit headers on an authenticated v1 response', async () => {
    const secret = createApiKey({ name: 'rate key', expiresInDays: 30, creator: 'owner@example.test' }).secret;
    const port = await serve([ping]);
    const response = await get(port, { authorization: `Bearer ${secret}` });
    expect(response.status).toBe(200);
    expect(response.headers['x-ratelimit-limit']).toBe(String(rateLimitAllowance));
    expect(Number(response.headers['x-ratelimit-remaining'])).toBeGreaterThanOrEqual(0);
    expect(Number(response.headers['x-ratelimit-reset'])).toBeGreaterThan(Date.now() / 1000 - 1);
  });
});

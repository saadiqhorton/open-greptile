/**
 * Starts the real worker in demo mode (no GitHub, Convex or model) and drives the
 * dashboard key routes and the public /v1 API over HTTP: a key created in the dashboard
 * authenticates, list and lookup behave per the v1 contract, and revocation turns it into a 401.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function call(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<Reply>((resolveReply, reject) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path, method: options.method ?? 'GET',
      headers: { host: `127.0.0.1:${port}`, ...options.headers, ...(options.body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(options.body)) } : {}) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolveReply({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}

const spawnedWorkers = new Set<ChildProcess>();

async function startWorker(dataDir: string) {
  let port = 0;
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/main.ts', '--demo'], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir, DASHBOARD_PORT: '0',
      CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawnedWorkers.add(child);
  child.once('exit', () => spawnedWorkers.delete(child));
  let output = '';
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker did not start:\n${output}`)), 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const listening = output.match(/Review dashboard listening on http:\/\/127\.0\.0\.1:(\d+)/);
      if (listening) {
        port = Number(listening[1]);
        clearTimeout(timer);
        resolveReady();
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`worker exited ${code}:\n${output}`));
    });
  });
  return { port, child };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

describe('public API v1 with dashboard-issued keys', () => {
  let worker: { port: number; child: ChildProcess } | undefined;
  let dataDir = '';
  let origin = '';

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'og-v1-'));
    worker = await startWorker(dataDir);
    origin = `http://127.0.0.1:${worker.port}`;
  });

  afterAll(() => {
    for (const child of spawnedWorkers) child.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function createKey(name: string, expiresInDays: number | null) {
    const reply = await call(worker!.port, '/api/api-keys', {
      method: 'POST', headers: { origin }, body: JSON.stringify({ name, expiresInDays }),
    });
    expect(reply.status).toBe(201);
    return JSON.parse(reply.body) as { key: { id: string; name: string; role: string; expiresAt: number | null; revokedAt: number | null }; secret: string };
  }

  it('refuses /v1 requests without a bearer key with 401 and WWW-Authenticate', async () => {
    const reply = await call(worker!.port, '/v1/whoami');
    expect(reply.status).toBe(401);
    expect(reply.headers['www-authenticate']).toContain('Bearer');
    expect(reply.headers['content-type']).toContain('application/problem+json');
    expect(JSON.parse(reply.body)).toMatchObject({ status: 401, type: 'unauthorized' });
  });

  it('refuses a malformed or unknown bearer key with 401', async () => {
    const malformed = await call(worker!.port, '/v1/whoami', { headers: { authorization: 'Bearer nope' } });
    expect(malformed.status).toBe(401);
    const unknown = await call(worker!.port, '/v1/whoami', { headers: { authorization: 'Bearer og_' + 'A'.repeat(43) } });
    expect(unknown.status).toBe(401);
  });

  it('stores only a hash of the secret in DATA_DIR', async () => {
    const { secret } = await createKey('hash-check', null);
    for (const file of filesUnder(dataDir)) {
      expect(readFileSync(file, 'utf8')).not.toContain(secret);
    }
  });

  it('lists keys created through the dashboard route', async () => {
    const reply = await call(worker!.port, '/api/api-keys', { headers: { origin } });
    expect(reply.status).toBe(200);
    const names = (JSON.parse(reply.body) as { keys: Array<{ name: string }> }).keys.map((key) => key.name);
    expect(names).toContain('hash-check');
  });

  it('rejects a key-creation body with an unsupported expiry', async () => {
    const reply = await call(worker!.port, '/api/api-keys', { method: 'POST', headers: { origin }, body: JSON.stringify({ name: 'bad', expiresInDays: 7 }) });
    expect(reply.status).toBe(400);
  });

  it('answers whoami, lists repositories and looks one up by id with a dashboard key', async () => {
    const { key, secret } = await createKey('ci', 30);
    expect(secret.startsWith('og_')).toBe(true);
    expect(key.role).toBe('ADMIN');
    const auth = { authorization: `Bearer ${secret}` };

    const whoami = await call(worker!.port, '/v1/whoami', { headers: auth });
    expect(whoami.status).toBe(200);
    const me = JSON.parse(whoami.body);
    expect(me.email).toBeNull();
    expect(me.name).toBe('dashboard');
    expect(me.organizations).toEqual([expect.objectContaining({ name: 'northstar', role: 'ADMIN' })]);

    const list = await call(worker!.port, '/v1/repositories', { headers: auth });
    expect(list.status).toBe(200);
    const body = JSON.parse(list.body) as { items: Array<{ id: string; name: string; fullName: string }>; nextCursor: string | null };
    const names = body.items.map((item) => item.name.toLowerCase());
    expect(names).toEqual([...names].sort());
    expect(body.nextCursor).toBeNull();

    const one = await call(worker!.port, `/v1/repositories/${body.items[0]!.id}`, { headers: auth });
    expect(one.status).toBe(200);
    expect(JSON.parse(one.body)).toMatchObject({ id: body.items[0]!.id, fullName: body.items[0]!.fullName });

    const missing = await call(worker!.port, '/v1/repositories/does-not-exist', { headers: auth });
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body)).toMatchObject({ status: 404, type: 'not_found' });
  });

  it('paginates repositories with pageSize and cursor and rejects bad pageSize and cursor values', async () => {
    const { secret } = await createKey('paging', null);
    const auth = { authorization: `Bearer ${secret}` };
    const first = await call(worker!.port, '/v1/repositories?pageSize=1', { headers: auth });
    expect(first.status).toBe(200);
    const page = JSON.parse(first.body) as { items: unknown[]; nextCursor: string | null };
    expect(page.items).toHaveLength(1);
    expect(typeof page.nextCursor).toBe('string');
    expect(page.nextCursor!.length).toBeLessThanOrEqual(64);

    const second = await call(worker!.port, `/v1/repositories?pageSize=1&cursor=${encodeURIComponent(page.nextCursor!)}`, { headers: auth });
    expect(second.status).toBe(200);
    expect(JSON.parse(second.body).items).toHaveLength(1);

    const zero = await call(worker!.port, '/v1/repositories?pageSize=0', { headers: auth });
    expect(zero.status).toBe(400);
    expect(JSON.parse(zero.body).type).toBe('bad_request');

    const forged = await call(worker!.port, '/v1/repositories?cursor=forged', { headers: auth });
    expect(forged.status).toBe(400);
    expect(JSON.parse(forged.body).type).toBe('invalid_cursor');

    const capped = await call(worker!.port, '/v1/repositories?pageSize=5000', { headers: auth });
    expect(capped.status).toBe(200);
  });

  it('filters by whole repository name case-insensitively and by remoteUrl', async () => {
    const { secret } = await createKey('filters', null);
    const auth = { authorization: `Bearer ${secret}` };
    const byName = await call(worker!.port, '/v1/repositories?name=BILLING', { headers: auth });
    const named = JSON.parse(byName.body).items as Array<{ name: string }>;
    expect(named.length).toBeGreaterThan(0);
    expect(named.every((item) => item.name === 'billing')).toBe(true);

    const partial = await call(worker!.port, '/v1/repositories?name=bill', { headers: auth });
    expect(JSON.parse(partial.body).items).toEqual([]);

    const byRemote = await call(worker!.port, `/v1/repositories?remoteUrl=${encodeURIComponent('github.com/northstar/billing')}`, { headers: auth });
    expect(byRemote.status).toBe(200);
    const remote = JSON.parse(byRemote.body).items as Array<{ name: string; owner: string }>;
    expect(remote).toHaveLength(1);
    expect(remote[0]).toMatchObject({ name: 'billing', owner: 'northstar' });

    const badRemote = await call(worker!.port, `/v1/repositories?remoteUrl=${encodeURIComponent('not a url')}`, { headers: auth });
    expect(badRemote.status).toBe(400);
  });

  it('rejects unknown query keys with 400 unknown_field', async () => {
    const { secret } = await createKey('unknown', null);
    const reply = await call(worker!.port, '/v1/repositories?sort=desc', { headers: { authorization: `Bearer ${secret}` } });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body).type).toBe('unknown_field');
  });

  it('returns 404 for unknown v1 endpoints', async () => {
    const { secret } = await createKey('routes', null);
    const reply = await call(worker!.port, '/v1/nothing-here', { headers: { authorization: `Bearer ${secret}` } });
    expect(reply.status).toBe(404);
    expect(JSON.parse(reply.body).type).toBe('unknown_endpoint');
  });

  it('revokes a dashboard key so that v1 answers 401', async () => {
    const { key, secret } = await createKey('revocable', 90);
    const auth = { authorization: `Bearer ${secret}` };
    expect((await call(worker!.port, '/v1/whoami', { headers: auth })).status).toBe(200);

    const revoked = await call(worker!.port, `/api/api-keys/${key.id}`, { method: 'DELETE', headers: { origin } });
    expect(revoked.status).toBe(204);

    const after = await call(worker!.port, '/v1/whoami', { headers: auth });
    expect(after.status).toBe(401);
    expect(after.headers['www-authenticate']).toContain('Bearer');
  });

  it('returns 404 when revoking an unknown key', async () => {
    const reply = await call(worker!.port, '/api/api-keys/unknown-key-id', { method: 'DELETE', headers: { origin } });
    expect(reply.status).toBe(404);
  });
});

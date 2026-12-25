/**
 * Starts the real worker in demo mode and drives the memory, repo-data and
 * retention routes over HTTP as a signed-in dashboard user: the routes behind
 * the dashboard gate see the same worker store a review would write.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from './auth.ts';

const password = 'correct horse battery';

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
type WorkerHandle = { port: number; child: ChildProcess; dataDir: string };

function freePort() {
  return new Promise<number>((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolvePort(port));
    });
  });
}

function call(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<Reply>((resolveReply, reject) => {
  const req = httpRequest({
    host: '127.0.0.1', port, path, method: options.method ?? 'GET',
    headers: { host: `127.0.0.1:${port}`, ...options.headers, ...(options.body ? { 'content-length': String(Buffer.byteLength(options.body)) } : {}) },
  }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => resolveReply({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end(options.body);
  });
}

async function startWorker(env: Record<string, string>): Promise<WorkerHandle> {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'og-memory-'));
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/main.ts', '--demo'], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir, DASHBOARD_PORT: String(port),
      // Provider probes run at import; point them at nothing so startup is instant.
      CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let settleReady: { resolve: () => void; reject: (error: Error) => void } = { resolve: () => {}, reject: () => {} };
  const readyPromise = new Promise<void>((resolve, reject) => { settleReady = { resolve, reject }; });
  const ready = { resolve: () => settleReady.resolve(), reject: (error: Error) => settleReady.reject(error) };
  // A child process boundary has no completion signal to await, so the startup deadline is a real bound.
  const timer = setTimeout(() => ready.reject(new Error(`worker did not start:\n${output}`)), 20_000);
  const onData = (chunk: Buffer) => {
    output += chunk.toString();
    if (output.includes('Review dashboard listening')) {
      clearTimeout(timer);
      ready.resolve();
    }
  };
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  child.once('exit', (code) => ready.reject(new Error(`worker exited ${code}:\n${output}`)));
  await readyPromise;
  return { port, child, dataDir };
}

async function stopWorker(worker: WorkerHandle | undefined) {
  if (!worker) return;
  if (worker.child.exitCode === null) {
    const exited = new Promise<void>((resolve) => worker.child.once('exit', () => resolve()));
    worker.child.kill('SIGKILL');
    await exited;
  }
  rmSync(worker.dataDir, { recursive: true, force: true });
}

describe('memory, repo-data and retention routes', () => {
  let worker: WorkerHandle | undefined;
  let cookie = '';
  let origin = '';

  const json = (port: number, path: string, method: string, body: unknown) => call(port, path, {
    method, headers: { 'content-type': 'application/json', origin, cookie }, body: JSON.stringify(body),
  });

  beforeAll(async () => {
    worker = await startWorker({
      DASHBOARD_USERNAME: 'owner',
      DASHBOARD_PASSWORD_HASH: await hashPassword(password, { logN: 14, r: 8, p: 1 }),
      DASHBOARD_SESSION_SECRET: 'x'.repeat(64),
      // The retention fallback `jobs.ts` honours when the dashboard has not written a window.
      REVIEW_RETENTION_DAYS: '7',
    });
    origin = `http://127.0.0.1:${worker.port}`;
    const signIn = await call(worker.port, '/login', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
      body: new URLSearchParams({ username: 'owner', password, next: '/' }).toString(),
    });
    expect(signIn.status).toBe(303);
    cookie = String(signIn.headers['set-cookie']).split(';')[0];
  }, 30_000);
  afterAll(() => stopWorker(worker));

  it('returns empty arrays for a repository with no memory yet', async () => {
    const reply = await call(worker!.port, '/api/memory?owner=northstar&repo=billing', { headers: { cookie } });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toEqual({ preferences: [], findings: [] });
  });

  it('upserts an edited preference and lists it back', async () => {
    const saved = await json(worker!.port, '/api/memory', 'PATCH', {
      owner: 'northstar', repo: 'billing', key: 'area.src', statement: 'Prefer small pure helpers in src.',
    });
    expect(saved.status).toBe(200);
    const row = JSON.parse(saved.body) as Record<string, unknown>;
    expect(row).toMatchObject({ key: 'area.src', statement: 'Prefer small pure helpers in src.', evidence: 0, updatedAt: expect.any(Number) });

    const listed = await call(worker!.port, '/api/memory?owner=northstar&repo=billing', { headers: { cookie } });
    expect(listed.status).toBe(200);
    const body = JSON.parse(listed.body) as { preferences: Array<{ key: string; statement: string }>; findings: unknown[] };
    expect(body.preferences.map(({ key, statement }) => ({ key, statement }))).toEqual([
      { key: 'area.src', statement: 'Prefer small pure helpers in src.' },
    ]);
    expect(body.findings).toEqual([]);
  });

  it('keeps a later edit of the same key as one row', async () => {
    const edited = await json(worker!.port, '/api/memory', 'PATCH', {
      owner: 'northstar', repo: 'billing', key: 'area.src', statement: 'Prefer small focused helpers in src.',
    });
    expect(edited.status).toBe(200);
    expect(JSON.parse(edited.body).statement).toBe('Prefer small focused helpers in src.');
    const listed = await call(worker!.port, '/api/memory?owner=northstar&repo=billing', { headers: { cookie } });
    const { preferences } = JSON.parse(listed.body) as { preferences: Array<{ key: string; statement: string }> };
    expect(preferences).toEqual([expect.objectContaining({ key: 'area.src', statement: 'Prefer small focused helpers in src.' })]);
  });

  it('deletes a preference', async () => {
    const removed = await json(worker!.port, '/api/memory', 'DELETE', { owner: 'northstar', repo: 'billing', key: 'area.src' });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.body)).toEqual({ ok: true });
    const listed = await call(worker!.port, '/api/memory?owner=northstar&repo=billing', { headers: { cookie } });
    expect(JSON.parse(listed.body).preferences).toEqual([]);
  });

  it('edits and deletes a preference key with a non-ASCII path', async () => {
    // `derivePreferences` builds `area:<first path segment>`, so a path like `café/index.ts`
    // legitimately yields a non-ASCII key.
    const saved = await json(worker!.port, '/api/memory', 'PATCH', {
      owner: 'northstar', repo: 'billing', key: 'area:café', statement: 'Keep reviewing café changes closely',
    });
    expect(saved.status).toBe(200);
    expect(JSON.parse(saved.body)).toMatchObject({ key: 'area:café', statement: 'Keep reviewing café changes closely' });

    const listed = await call(worker!.port, '/api/memory?owner=northstar&repo=billing', { headers: { cookie } });
    expect(JSON.parse(listed.body).preferences).toEqual([expect.objectContaining({ key: 'area:café' })]);

    const removed = await json(worker!.port, '/api/memory', 'DELETE', { owner: 'northstar', repo: 'billing', key: 'area:café' });
    expect(removed.status).toBe(200);
    expect(JSON.parse(removed.body)).toEqual({ ok: true });
    const cleared = await call(worker!.port, '/api/memory?owner=northstar&repo=billing', { headers: { cookie } });
    expect(JSON.parse(cleared.body).preferences).toEqual([]);
  });

  it('404s memory routes for an unknown repository', async () => {
    const read = await call(worker!.port, '/api/memory?owner=ghost&repo=nothing', { headers: { cookie } });
    expect(read.status).toBe(404);
    expect(JSON.parse(read.body)).toEqual({ error: 'repository_not_found' });
    const write = await json(worker!.port, '/api/memory', 'PATCH', { owner: 'ghost', repo: 'nothing', key: 'k', statement: 's' });
    expect(write.status).toBe(404);
    expect(JSON.parse(write.body)).toEqual({ error: 'repository_not_found' });
    const remove = await json(worker!.port, '/api/memory', 'DELETE', { owner: 'ghost', repo: 'nothing', key: 'k' });
    expect(remove.status).toBe(404);
    expect(JSON.parse(remove.body)).toEqual({ error: 'repository_not_found' });
  });

  it('reports the REVIEW_RETENTION_DAYS fallback before the dashboard writes a window', async () => {
    // Nothing has been saved yet, so the effective value is the environment fallback
    // `jobs.ts` uses, not the built-in default.
    const read = await call(worker!.port, '/api/retention', { headers: { cookie } });
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toEqual({ days: 7 });

    // Once written, the stored setting wins over the fallback.
    const saved = await json(worker!.port, '/api/retention', 'PATCH', { days: 21 });
    expect(saved.status).toBe(200);
    expect(JSON.parse(saved.body)).toEqual({ days: 21 });
    const stored = await call(worker!.port, '/api/retention', { headers: { cookie } });
    expect(JSON.parse(stored.body)).toEqual({ days: 21 });
  });

  it('persists the retention window and reports it back', async () => {
    const saved = await json(worker!.port, '/api/retention', 'PATCH', { days: 0 });
    expect(saved.status).toBe(200);
    expect(JSON.parse(saved.body)).toEqual({ days: 0 });
    const read = await call(worker!.port, '/api/retention', { headers: { cookie } });
    expect(read.status).toBe(200);
    expect(JSON.parse(read.body)).toEqual({ days: 0 });

    const days = await json(worker!.port, '/api/retention', 'PATCH', { days: 14 });
    expect(JSON.parse(days.body)).toEqual({ days: 14 });
    expect(JSON.parse((await call(worker!.port, '/api/retention', { headers: { cookie } })).body)).toEqual({ days: 14 });
  });

  it('falls back to a usable number for a junk retention value', async () => {
    const junk = await json(worker!.port, '/api/retention', 'PATCH', { days: 'soon' });
    expect(junk.status).toBe(200);
    const { days } = JSON.parse(junk.body) as { days: number };
    expect(Number.isInteger(days)).toBe(true);
    expect(days).toBeGreaterThan(0);
    expect(JSON.parse((await call(worker!.port, '/api/retention', { headers: { cookie } })).body)).toEqual({ days });
  });

  it('deletes a repository\'s worker data and reports numeric counts', async () => {
    const removed = await json(worker!.port, '/api/repo-data', 'DELETE', { owner: 'northstar', repo: 'billing' });
    expect(removed.status).toBe(200);
    const counts = JSON.parse(removed.body) as Record<string, unknown>;
    expect(Object.keys(counts).sort()).toEqual(['feedback', 'knowledge', 'overviews', 'preferences', 'reviews', 'states']);
    for (const value of Object.values(counts)) expect(typeof value).toBe('number');
    const after = await call(worker!.port, '/api/memory?owner=northstar&repo=billing', { headers: { cookie } });
    expect(JSON.parse(after.body)).toEqual({ preferences: [], findings: [] });
  });

  it('deletes both repository indexes along with its rows', async () => {
    // Both indexes hold source text — embedded chunks and the FTS5 copy — so they must go
    // with the rest of the data.
    const indexDir = join(worker!.dataDir, 'index');
    mkdirSync(indexDir, { recursive: true });
    const semanticFile = join(indexDir, 'northstar.billing.semantic.sqlite');
    const keywordFile = join(indexDir, 'northstar.billing.sqlite');
    // A WAL/shm/journal left by an unclean shutdown can carry committed rows the main file
    // never received, so every sidecar has to disappear too.
    const billingFiles = [
      semanticFile,
      `${semanticFile}-wal`,
      `${semanticFile}-shm`,
      `${semanticFile}-journal`,
      keywordFile,
      `${keywordFile}-wal`,
      `${keywordFile}-shm`,
      `${keywordFile}-journal`,
    ];
    for (const file of billingFiles) writeFileSync(file, 'placeholder');
    // Another repository's indexes are untouched by the deletion.
    const otherSemantic = join(indexDir, 'northstar.web-console.semantic.sqlite');
    const otherKeyword = join(indexDir, 'northstar.web-console.sqlite');
    writeFileSync(otherSemantic, 'placeholder');
    writeFileSync(otherKeyword, 'placeholder');

    const removed = await json(worker!.port, '/api/repo-data', 'DELETE', { owner: 'northstar', repo: 'billing' });
    expect(removed.status).toBe(200);
    for (const file of billingFiles) expect(existsSync(file)).toBe(false);
    expect(existsSync(otherSemantic)).toBe(true);
    expect(existsSync(otherKeyword)).toBe(true);
  });

  it('404s a repo-data deletion for an unknown repository', async () => {
    const reply = await json(worker!.port, '/api/repo-data', 'DELETE', { owner: 'ghost', repo: 'nothing' });
    expect(reply.status).toBe(404);
    expect(JSON.parse(reply.body)).toEqual({ error: 'repository_not_found' });
  });
});

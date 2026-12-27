/**
 * Starts the real worker in demo mode and drives the review settings API over HTTP.
 * Repository and organization review defaults are saved, survive a restart, invalid
 * values are refused without saving anything, and null clears a saved value.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from './auth.ts';

const password = 'correct horse battery';
const sessionSecret = 'x'.repeat(64);
const webhookSecret = 'webhook-test-secret';

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };
type Settings = {
  repositories: Array<{ owner: string; repo: string; mode?: string; review?: unknown }>;
  organizationReview?: unknown;
};
interface Worker {
  port: number;
  child: ChildProcess;
  dataDir: string;
}

const billingReview = {
  strictness: 2,
  instructions: 'Prefer early returns to nested conditionals.',
  commentTypes: ['logic'],
  rules: [{ id: 'money', rule: 'Never use floating point arithmetic for money.', scope: ['src/**'], severity: 'high' }],
};
const organizationReview = { nitpickLevel: 'off' };

function call(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  const { promise, resolve, reject } = Promise.withResolvers<Reply>();
  const req = httpRequest({
    host: '127.0.0.1', port, path, method: options.method ?? 'GET',
    headers: { host: `127.0.0.1:${port}`, ...options.headers, ...(options.body ? { 'content-length': String(Buffer.byteLength(options.body)) } : {}) },
  }, (res) => {
    const chunks: Buffer[] = [];
    res.on('data', (chunk: Buffer) => chunks.push(chunk));
    res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end(options.body);
  return promise;
}

// Every worker this file starts. The file-level afterAll stops whatever is still up.
const spawnedWorkers = new Set<ChildProcess>();

async function startWorker(reuseDataDir?: string): Promise<Worker> {
  let port = 0;
  const dataDir = reuseDataDir ?? mkdtempSync(join(tmpdir(), 'og-review-settings-'));
  const passwordHash = await hashPassword(password, { logN: 14, r: 8, p: 1 });
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/main.ts', '--demo'], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir, DASHBOARD_PORT: '0',
      // Provider probes run at import; point them at nothing so startup is instant.
      CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
      // Enough GitHub App config for the webhook route to exist (the key is never read here).
      GITHUB_APP_ID: '1', GITHUB_INSTALLATION_ID: '1', GITHUB_PRIVATE_KEY_FILE: '/nonexistent/key.pem', GITHUB_WEBHOOK_SECRET: webhookSecret,
      DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD_HASH: passwordHash, DASHBOARD_SESSION_SECRET: sessionSecret,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  spawnedWorkers.add(child);
  child.once('exit', () => spawnedWorkers.delete(child));
  let output = '';
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => reject(new Error(`worker did not start:\n${output}`)), 20_000);
  const onData = (chunk: Buffer) => {
    output += chunk.toString();
    const listening = output.match(/Review dashboard listening on http:\/\/127\.0\.0\.1:(\d+)/);
    if (listening) {
      port = Number(listening[1]);
      clearTimeout(timer);
      resolve();
    }
  };
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  child.once('exit', (code) => {
    clearTimeout(timer);
    reject(new Error(`worker exited ${code}:\n${output}`));
  });
  await promise;
  return { port, child, dataDir };
}

async function stopWorker(worker: Worker | undefined, keepData = false) {
  if (!worker) return;
  if (worker.child.exitCode === null && worker.child.signalCode === null) {
    const { promise: exited, resolve } = Promise.withResolvers<void>();
    worker.child.once('exit', () => resolve());
    worker.child.kill('SIGKILL');
    await exited;
  }
  if (!keepData) rmSync(worker.dataDir, { recursive: true, force: true });
}

afterAll(() => {
  for (const child of spawnedWorkers) child.kill('SIGKILL');
});

async function signIn(port: number) {
  const reply = await call(port, '/login', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${port}` },
    body: new URLSearchParams({ username: 'owner', password, next: '/' }).toString(),
  });
  expect(reply.status).toBe(303);
  return String(reply.headers['set-cookie']).split(';')[0];
}

async function readSettings(port: number, cookie: string) {
  const reply = await call(port, '/api/settings', { headers: { cookie } });
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body) as Settings;
}

function writeSettings(port: number, cookie: string, payload: unknown, origin = `http://127.0.0.1:${port}`) {
  return call(port, '/api/settings', {
    method: 'PATCH',
    headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function repository(settings: Settings, repo: string) {
  return settings.repositories.find((entry) => entry.owner === 'northstar' && entry.repo === repo);
}

describe('review settings API', () => {
  let worker: Worker | undefined;
  let cookie = '';

  beforeAll(async () => {
    worker = await startWorker();
    cookie = await signIn(worker.port);
  }, 30_000);
  afterAll(() => stopWorker(worker));

  it('saves repository review settings and reports them with the repositories', async () => {
    const saved = await writeSettings(worker!.port, cookie, { owner: 'northstar', repo: 'billing', review: billingReview });
    expect(saved.status).toBe(200);
    const settings = await readSettings(worker!.port, cookie);
    expect(repository(settings, 'billing')?.review).toEqual(billingReview);
    expect(repository(settings, 'web-console')?.review).toBeUndefined();
  });

  it('saves organization review defaults through the * * target', async () => {
    const saved = await writeSettings(worker!.port, cookie, { owner: '*', repo: '*', review: organizationReview });
    expect(saved.status).toBe(200);
    const settings = await readSettings(worker!.port, cookie);
    expect(settings.organizationReview).toEqual(organizationReview);
    expect(repository(settings, 'billing')?.review).toEqual(billingReview);
  });

  it('keeps repository and organization review settings after a worker restart', async () => {
    const dataDir = worker!.dataDir;
    await stopWorker(worker, true);
    worker = await startWorker(dataDir);
    cookie = await signIn(worker.port);
    const settings = await readSettings(worker.port, cookie);
    expect(repository(settings, 'billing')?.review).toEqual(billingReview);
    expect(settings.organizationReview).toEqual(organizationReview);
  }, 30_000);

  it('refuses invalid review values without saving anything', async () => {
    const port = worker!.port;
    const before = await readSettings(port, cookie);

    // The mode in the same body must not be saved either, because the whole body is rejected.
    const invalidRepo = await writeSettings(port, cookie, { owner: 'northstar', repo: 'billing', mode: 'automatic', review: { strictness: 9 } });
    expect(invalidRepo.status).toBe(400);
    expect(JSON.parse(invalidRepo.body)).toMatchObject({ error: 'invalid_request' });

    const invalidOrganization = await writeSettings(port, cookie, { owner: '*', repo: '*', review: { nitpickLevel: 'extreme' } });
    expect(invalidOrganization.status).toBe(400);

    const notAnObject = await writeSettings(port, cookie, { owner: 'northstar', repo: 'web-console', review: 'strict' });
    expect(notAnObject.status).toBe(400);

    const organizationWithoutReview = await writeSettings(port, cookie, { owner: '*', repo: '*', mode: 'automatic' });
    expect(organizationWithoutReview.status).toBe(400);

    const after = await readSettings(port, cookie);
    expect(after).toEqual(before);
    expect(repository(after, 'billing')?.review).toEqual(billingReview);
    expect(repository(after, 'billing')?.mode).toBeUndefined();
    expect(after.organizationReview).toEqual(organizationReview);
  });

  it('applies the same Origin rule to review writes', async () => {
    const port = worker!.port;
    const crossOrigin = await writeSettings(port, cookie, { owner: 'northstar', repo: 'billing', review: null }, 'https://evil.example');
    expect(crossOrigin.status).toBe(403);
    expect(repository(await readSettings(port, cookie), 'billing')?.review).toEqual(billingReview);
  });

  it('clears a saved value when review is null', async () => {
    const port = worker!.port;
    const clearedRepository = await writeSettings(port, cookie, { owner: 'northstar', repo: 'billing', review: null });
    expect(clearedRepository.status).toBe(200);
    const clearedOrganization = await writeSettings(port, cookie, { owner: '*', repo: '*', review: null });
    expect(clearedOrganization.status).toBe(200);
    const settings = await readSettings(port, cookie);
    expect(repository(settings, 'billing')?.review).toBeUndefined();
    expect(settings.organizationReview).toBeUndefined();
  });
});

/**
 * Starts the real worker (demo mode, so no GitHub, Convex or model is needed) and
 * checks the sign-in gate over HTTP: the dashboard and its API are refused without a
 * session, /github/webhook still answers through its HMAC check, and a signed-in
 * request passes.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from './auth.ts';

const webhookSecret = 'webhook-test-secret';
const password = 'correct horse battery';

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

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

async function startWorker(env: Record<string, string>) {
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'og-auth-'));
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/main.ts', '--demo'], {
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir, DASHBOARD_PORT: String(port),
      // Provider probes run at import; point them at nothing so startup is instant.
      CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
      // Enough GitHub App config for the webhook route to exist (the key is never read for a ping).
      GITHUB_APP_ID: '1', GITHUB_INSTALLATION_ID: '1', GITHUB_PRIVATE_KEY_FILE: '/nonexistent/key.pem', GITHUB_WEBHOOK_SECRET: webhookSecret,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker did not start:\n${output}`)), 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('Review dashboard listening')) {
        clearTimeout(timer);
        resolveReady();
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('exit', (code) => reject(new Error(`worker exited ${code}:\n${output}`)));
  });
  return { port, child, dataDir, output: () => output };
}

async function stopWorker(worker: { child: ChildProcess; dataDir: string } | undefined) {
  if (!worker) return;
  if (worker.child.exitCode === null) {
    const exited = new Promise((resolveExit) => worker.child.once('exit', resolveExit));
    worker.child.kill('SIGKILL');
    await exited;
  }
  rmSync(worker.dataDir, { recursive: true, force: true });
}

function signedWebhook(port: number, body: string, signature?: string) {
  return call(port, '/github/webhook', {
    method: 'POST',
    headers: {
      'content-type': 'application/json', 'x-github-event': 'ping',
      'x-hub-signature-256': signature ?? 'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex'),
    },
    body,
  });
}

describe('dashboard sign-in gate', () => {
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  let origin = '';

  beforeAll(async () => {
    worker = await startWorker({
      DASHBOARD_USERNAME: 'owner',
      DASHBOARD_PASSWORD_HASH: await hashPassword(password, { logN: 14, r: 8, p: 1 }),
      DASHBOARD_SESSION_SECRET: 'x'.repeat(64),
    });
    origin = `http://127.0.0.1:${worker.port}`;
  }, 30_000);
  afterAll(() => stopWorker(worker));

  const signIn = (form: Record<string, string>, headers: Record<string, string> = { origin }) => call(worker!.port, '/login', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(form).toString(),
  });

  it('redirects an unauthenticated dashboard page to the sign-in page', async () => {
    const reply = await call(worker!.port, '/?review=abc');
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe('/login?next=%2F%3Freview%3Dabc');
    const assetFallback = await call(worker!.port, '/assets/index-nothere.js');
    expect(assetFallback.status).toBe(303);
  });

  it('refuses unauthenticated API reads and writes', async () => {
    const read = await call(worker!.port, '/api/history');
    expect(read.status).toBe(401);
    expect(JSON.parse(read.body)).toEqual({ error: 'unauthenticated' });
    const write = await call(worker!.port, '/api/settings', {
      method: 'PATCH', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ owner: 'acme', repo: 'api', mode: 'automatic' }),
    });
    expect(write.status).toBe(401);
  });

  it('serves the sign-in page without a session', async () => {
    const reply = await call(worker!.port, '/login?next=%2F%3Freview%3Dabc');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toContain('text/html');
    expect(reply.headers['content-security-policy']).toContain("form-action 'self'");
    expect(reply.body).toContain('<form class="sign-in-form" method="post" action="/login"');
    expect(reply.body).toContain('value="/?review=abc"');
  });

  it('keeps /github/webhook reachable without sign-in, behind its signature check', async () => {
    const body = JSON.stringify({ zen: 'Keep it logically awesome.' });
    const forged = await signedWebhook(worker!.port, body, 'sha256=' + '0'.repeat(64));
    expect(forged.status).toBe(401);
    expect(JSON.parse(forged.body)).toEqual({ error: 'invalid_webhook' });
    const genuine = await signedWebhook(worker!.port, body);
    expect(genuine.status).toBe(204);
  });

  it('keeps the badge public', async () => {
    const reply = await call(worker!.port, '/badge/acme/api/999.svg');
    expect(reply.status).not.toBe(401);
    expect(reply.status).not.toBe(303);
  });

  it('rejects a wrong password, a short password and a cross-origin sign-in', async () => {
    const wrong = await signIn({ username: 'owner', password: 'wrong password', next: '/' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect(wrong.body).toContain('The username or password is wrong.');
    expect(wrong.body).not.toContain('wrong password');
    const short = await signIn({ username: 'owner', password: 'short', next: '/' });
    expect(short.status).toBe(401);
    expect(short.headers['set-cookie']).toBeUndefined();
    const wrongUser = await signIn({ username: 'someone', password, next: '/' });
    expect(wrongUser.status).toBe(401);
    const crossSite = await signIn({ username: 'owner', password, next: '/' }, { origin: 'https://evil.example' });
    expect(crossSite.status).toBe(403);
  });

  it('lets a signed-in request through, and refuses it again after sign-out', async () => {
    const reply = await signIn({ username: 'owner', password, next: '/?review=abc' }, { origin: 'null', 'sec-fetch-site': 'same-origin' });
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe('/?review=abc');
    const setCookie = String(reply.headers['set-cookie']);
    expect(setCookie).toMatch(/^og_session=v1\./);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0];

    const history = await call(worker!.port, '/api/history', { headers: { cookie } });
    expect(history.status).toBe(200);
    expect(JSON.parse(history.body).worker.signedIn).toBe('owner');

    const tampered = await call(worker!.port, '/api/history', { headers: { cookie: cookie.slice(0, -3) + 'abc' } });
    expect(tampered.status).toBe(401);

    const signOut = await call(worker!.port, '/logout', { method: 'POST', headers: { cookie, origin } });
    expect(signOut.status).toBe(303);
    expect(String(signOut.headers['set-cookie'])).toContain('Max-Age=0');
    const after = await call(worker!.port, '/api/history', { headers: { cookie } });
    expect(after.status).toBe(401);
  });
});

describe('dashboard without sign-in', () => {
  it('is unchanged on loopback when nothing is configured', async () => {
    const worker = await startWorker({});
    try {
      const reply = await call(worker.port, '/api/history');
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body).worker.signedIn).toBeUndefined();
    } finally {
      await stopWorker(worker);
    }
  }, 30_000);

  it('fails closed when exposed through DASHBOARD_ALLOWED_HOSTS, and the webhook still works', async () => {
    const worker = await startWorker({ DASHBOARD_ALLOWED_HOSTS: 'dash.example.com', DASHBOARD_HTTPS_PROXY: 'true' });
    try {
      const api = await call(worker.port, '/api/history', { headers: { host: 'dash.example.com' } });
      expect(api.status).toBe(503);
      expect(JSON.parse(api.body)).toEqual({ error: 'dashboard_auth_not_configured' });
      const page = await call(worker.port, '/', { headers: { host: 'dash.example.com' } });
      expect(page.status).toBe(503);
      expect(page.body).toContain('sign-in is not configured');
      const loopback = await call(worker.port, '/api/history');
      expect(loopback.status).toBe(503);
      expect(worker.output()).toContain('the dashboard is closed');
      const body = JSON.stringify({ zen: 'ok' });
      expect((await signedWebhook(worker.port, body)).status).toBe(204);
    } finally {
      await stopWorker(worker);
    }
  }, 30_000);
});

/**
 * Starts the real worker (demo mode, so no GitHub, Convex or model is needed) and
 * checks the sign-in gate over HTTP: the dashboard and its API are refused without a
 * session, /github/webhook still answers through its HMAC check, and a signed-in
 * request passes.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

// Every worker this file starts. A test that times out can leave its worker running; the
// file-level afterAll below stops whatever is still up, so the next run starts on a quiet machine.
const spawnedWorkers = new Set<ChildProcess>();

async function startWorker(env: Record<string, string>, reuseDataDir?: string, waitFor: string[] = []) {
  const port = await freePort();
  const dataDir = reuseDataDir ?? mkdtempSync(join(tmpdir(), 'og-auth-'));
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
  spawnedWorkers.add(child);
  child.once('exit', () => spawnedWorkers.delete(child));
  let output = '';
  await new Promise<void>((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error(`worker did not start:\n${output}`)), 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (['Review dashboard listening', ...waitFor].every((marker) => output.includes(marker))) {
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

async function stopWorker(worker: { child: ChildProcess; dataDir: string } | undefined, keepData = false) {
  if (!worker) return;
  if (worker.child.exitCode === null) {
    const exited = new Promise((resolveExit) => worker.child.once('exit', resolveExit));
    worker.child.kill('SIGKILL');
    await exited;
  }
  if (!keepData) rmSync(worker.dataDir, { recursive: true, force: true });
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

afterAll(() => {
  for (const child of spawnedWorkers) child.kill('SIGKILL');
});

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
    expect((await call(worker!.port, '/api/reviews/demo-0/live')).status).toBe(401);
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

    const live = await call(worker!.port, '/api/reviews/demo-0/live', { headers: { cookie } });
    expect(live.status).toBe(200);
    const liveSnapshot = JSON.parse(live.body) as Record<string, unknown>;
    expect(liveSnapshot).toMatchObject({ stage: 'fetch', phase: 'waiting', content: '', repairAttempt: 0, active: false, truncated: false, updatedAt: expect.any(Number), lastActivityAt: expect.any(Number), startedAt: expect.any(Number), stageStartedAt: expect.any(Number) });
    expect(Object.hasOwn(liveSnapshot, 'reasoning')).toBe(false);
    const missingLive = await call(worker!.port, '/api/reviews/no-such-live/live', { headers: { cookie } });
    expect(missingLive.status).toBe(404);
    expect(JSON.parse(missingLive.body)).toEqual({ error: 'job_not_found' });

    const tampered = await call(worker!.port, '/api/history', { headers: { cookie: cookie.slice(0, -3) + 'abc' } });
    expect(tampered.status).toBe(401);

    const signOut = await call(worker!.port, '/logout', { method: 'POST', headers: { cookie, origin } });
    expect(signOut.status).toBe(303);
    expect(String(signOut.headers['set-cookie'])).toContain('Max-Age=0');
    const after = await call(worker!.port, '/api/history', { headers: { cookie } });
    expect(after.status).toBe(401);
  });
});


function post(port: number, path: string, fields: Record<string, string>, headers: Record<string, string> = {}) {
  return call(port, path, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `http://127.0.0.1:${port}`, ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

function setupCodeFrom(output: string) {
  const match = /Dashboard setup code: ([A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4})/.exec(output);
  if (!match) throw new Error(`no setup code in the log:\n${output}`);
  return match[1];
}

const cookieOf = (reply: Reply) => String(reply.headers['set-cookie']).split(';')[0];

describe('first-run signup in the browser', () => {
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  let code = '';
  let cookie = '';
  const account = { username: 'owner', password: 'first password 1' };

  beforeAll(async () => {
    // DASHBOARD_AUTH=password makes the demo behave like a live worker: no account means setup.
    worker = await startWorker({ DASHBOARD_AUTH: 'password' }, undefined, ['Dashboard setup code']);
    code = setupCodeFrom(worker.output());
  }, 30_000);
  afterAll(() => stopWorker(worker));

  it('sends every dashboard visit to the setup page while no account exists', async () => {
    const page = await call(worker!.port, '/?page=settings');
    expect(page.status).toBe(303);
    expect(page.headers.location).toBe('/setup?next=%2F%3Fpage%3Dsettings');
    expect((await call(worker!.port, '/api/history')).status).toBe(401);
    expect((await call(worker!.port, '/login')).headers.location).toBe('/setup');
  });

  it('shows the setup form with the password rule, but never the code', async () => {
    const page = await call(worker!.port, '/setup');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Create your account');
    expect(page.body).toContain('At least 8 characters.');
    expect(page.body).toContain('name="code"');
    expect(page.body).not.toContain(code);
    expect(page.body).not.toContain(code.replaceAll('-', ''));
  });

  it('refuses setup without the code or with a wrong one', async () => {
    const missing = await post(worker!.port, '/setup', { ...account, confirm: account.password });
    expect(missing.status).toBe(401);
    const wrong = await post(worker!.port, '/setup', { code: 'AAAA-BBBB-CCCC', ...account, confirm: account.password });
    expect(wrong.status).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();
    expect(existsSync(join(worker!.dataDir, 'dashboard-account.json'))).toBe(false);
  });

  it('enforces the 8-character minimum and the confirmation on setup without using up the code', async () => {
    const short = await post(worker!.port, '/setup', { code, username: 'owner', password: 'seven77', confirm: 'seven77' });
    expect(short.status).toBe(400);
    expect(short.body).toContain('at least 8 characters');
    expect(short.body).not.toContain(code);
    const mismatch = await post(worker!.port, '/setup', { code, username: 'owner', password: 'long enough 1', confirm: 'long enough 2' });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body).toContain('do not match');
    expect(existsSync(join(worker!.dataDir, 'dashboard-account.json'))).toBe(false);
  });

  it('creates the account, stores it 0600 without the password, and signs the user in', async () => {
    const reply = await post(worker!.port, '/setup', { code, ...account, confirm: account.password, next: '/?page=settings' });
    expect(reply.status).toBe(303);
    expect(reply.headers.location).toBe('/?page=settings');
    cookie = cookieOf(reply);
    expect(cookie).toMatch(/^og_session=v1\./);
    const file = join(worker!.dataDir, 'dashboard-account.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    expect(stored.username).toBe('owner');
    expect(stored.passwordHash).toMatch(/^scrypt:17:8:1:/);
    expect(readFileSync(file, 'utf8')).not.toContain(account.password);
    const history = await call(worker!.port, '/api/history', { headers: { cookie } });
    expect(history.status).toBe(200);
    expect(JSON.parse(history.body).worker.signedIn).toBe('owner');

    const live = await call(worker!.port, '/api/reviews/demo-0/live', { headers: { cookie } });
    expect(live.status).toBe(200);
    const liveSnapshot = JSON.parse(live.body) as Record<string, unknown>;
    expect(liveSnapshot).toMatchObject({ stage: 'fetch', phase: 'waiting', content: '', repairAttempt: 0, active: false, truncated: false, updatedAt: expect.any(Number), lastActivityAt: expect.any(Number), startedAt: expect.any(Number), stageStartedAt: expect.any(Number) });
    expect(Object.hasOwn(liveSnapshot, 'reasoning')).toBe(false);
    const missingLive = await call(worker!.port, '/api/reviews/no-such-live/live', { headers: { cookie } });
    expect(missingLive.status).toBe(404);
    expect(JSON.parse(missingLive.body)).toEqual({ error: 'job_not_found' });
    const dashboard = await call(worker!.port, '/?page=settings', { headers: { cookie } });
    expect([200, 503]).toContain(dashboard.status); // 503 only when dist/ was never built
    expect(dashboard.status).not.toBe(303);
    if (dashboard.status === 200) expect(dashboard.headers['cache-control']).toBe('no-store');
    const missingAsset = await call(worker!.port, '/assets/index-nothere.js', { headers: { cookie } });
    expect(missingAsset.status).toBe(404);
    if (existsSync('dist/index.html')) {
      const asset = /src="(\/assets\/index-[^"]+\.js)"/.exec(readFileSync('dist/index.html', 'utf8'))?.[1];
      if (asset) {
        const builtAsset = await call(worker!.port, asset, { headers: { cookie } });
        expect(builtAsset.status).toBe(200);
        expect(builtAsset.headers['cache-control']).toContain('immutable');
      }
    }
  });

  it('uses the code once and refuses setup once an account exists', async () => {
    const again = await post(worker!.port, '/setup', { code, username: 'intruder', password: 'intruder pass', confirm: 'intruder pass' });
    expect(again.status).toBe(409);
    expect(again.headers['set-cookie']).toBeUndefined();
    expect(JSON.parse(readFileSync(join(worker!.dataDir, 'dashboard-account.json'), 'utf8')).username).toBe('owner');
    expect((await call(worker!.port, '/setup')).headers.location).toBe('/login');
  });

  it('keeps /github/webhook public', async () => {
    expect((await signedWebhook(worker!.port, JSON.stringify({ zen: 'ok' }))).status).toBe(204);
    expect((await signedWebhook(worker!.port, '{}', 'sha256=' + '0'.repeat(64))).status).toBe(401);
  });

  it('changes the password: checks the current one, the minimum, and signs every old session out', async () => {
    const otherSession = cookieOf(await post(worker!.port, '/login', { ...account, next: '/' }));
    expect((await call(worker!.port, '/api/history', { headers: { cookie: otherSession } })).status).toBe(200);
    expect((await call(worker!.port, '/account/password')).status).toBe(303);
    const form = await call(worker!.port, '/account/password', { headers: { cookie } });
    expect(form.status).toBe(200);
    expect(form.body).toContain('At least 8 characters.');

    const wrongCurrent = await post(worker!.port, '/account/password', { current: 'not the password', password: 'second password 2', confirm: 'second password 2' }, { cookie });
    expect(wrongCurrent.status).toBe(401);
    const short = await post(worker!.port, '/account/password', { current: account.password, password: 'short77', confirm: 'short77' }, { cookie });
    expect(short.status).toBe(400);
    expect(short.body).toContain('at least 8 characters');
    const unsigned = await post(worker!.port, '/account/password', { current: account.password, password: 'second password 2', confirm: 'second password 2' });
    expect(unsigned.status).toBe(401);

    const secretBefore = JSON.parse(readFileSync(join(worker!.dataDir, 'dashboard-account.json'), 'utf8')).sessionSecret;
    const changed = await post(worker!.port, '/account/password', { current: account.password, password: 'second password 2', confirm: 'second password 2' }, { cookie });
    expect(changed.status).toBe(303);
    expect(changed.headers.location).toBe('/account/password?changed=1');
    const fresh = cookieOf(changed);
    expect(JSON.parse(readFileSync(join(worker!.dataDir, 'dashboard-account.json'), 'utf8')).sessionSecret).not.toBe(secretBefore);

    expect((await call(worker!.port, '/api/history', { headers: { cookie } })).status).toBe(401);
    expect((await call(worker!.port, '/api/history', { headers: { cookie: otherSession } })).status).toBe(401);
    expect((await call(worker!.port, '/api/history', { headers: { cookie: fresh } })).status).toBe(200);
    expect((await call(worker!.port, '/account/password?changed=1', { headers: { cookie: fresh } })).body).toContain('Password changed.');
    expect((await post(worker!.port, '/login', { ...account, next: '/' })).status).toBe(401);
    expect((await post(worker!.port, '/login', { username: 'owner', password: 'second password 2', next: '/' })).status).toBe(303);
  }, 20_000);

  it('keeps the account after a restart and prints no new setup code', async () => {
    await stopWorker(worker, true);
    worker = await startWorker({ DASHBOARD_AUTH: 'password' }, worker!.dataDir, ['Dashboard sign-in is required']);
    expect(worker.output()).not.toContain('Dashboard setup code');
    expect((await call(worker.port, '/setup')).headers.location).toBe('/login');
    expect((await post(worker.port, '/login', { username: 'owner', password: 'second password 2', next: '/' })).status).toBe(303);
  }, 30_000);
});

describe('setup code limit', () => {
  it('pauses setup after ten wrong codes, even for the right one', async () => {
    const worker = await startWorker({ DASHBOARD_AUTH: 'password' }, undefined, ['Dashboard setup code']);
    try {
      const code = setupCodeFrom(worker.output());
      for (let attempt = 0; attempt < 10; attempt++) {
        expect((await post(worker.port, '/setup', { code: 'WRNG-WRNG-WRNG', username: 'owner', password: 'long enough 1', confirm: 'long enough 1' })).status).toBe(401);
      }
      const limited = await post(worker.port, '/setup', { code, username: 'owner', password: 'long enough 1', confirm: 'long enough 1' });
      expect(limited.status).toBe(429);
      expect(limited.headers['retry-after']).toBeDefined();
      expect(existsSync(join(worker.dataDir, 'dashboard-account.json'))).toBe(false);
    } finally {
      await stopWorker(worker);
    }
  }, 30_000);
});

describe('dashboard without an account', () => {
  it('keeps the demo unchanged on loopback', async () => {
    const worker = await startWorker({});
    try {
      const reply = await call(worker.port, '/api/history');
      expect(reply.status).toBe(200);
      expect(JSON.parse(reply.body).worker.signedIn).toBeUndefined();
      expect(worker.output()).not.toContain('Dashboard setup code');
    } finally {
      await stopWorker(worker);
    }
  }, 30_000);

  it('asks for setup when exposed through DASHBOARD_ALLOWED_HOSTS, and the webhook still works', async () => {
    const worker = await startWorker({ DASHBOARD_ALLOWED_HOSTS: 'dash.example.com', DASHBOARD_HTTPS_PROXY: 'true' }, undefined, ['Dashboard setup code']);
    try {
      const api = await call(worker.port, '/api/history', { headers: { host: 'dash.example.com' } });
      expect(api.status).toBe(401);
      const page = await call(worker.port, '/', { headers: { host: 'dash.example.com' } });
      expect(page.headers.location).toBe('/setup');
      expect(worker.output()).toContain('Dashboard setup code');
      expect((await signedWebhook(worker.port, JSON.stringify({ zen: 'ok' }))).status).toBe(204);
    } finally {
      await stopWorker(worker);
    }
  }, 30_000);

  it('fails closed with a damaged account file', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'og-auth-'));
    writeFileSync(join(dataDir, 'dashboard-account.json'), '{"version":1}');
    const worker = await startWorker({ DASHBOARD_AUTH: 'password' }, dataDir, ['the dashboard is closed']);
    try {
      expect((await call(worker.port, '/api/history')).status).toBe(503);
      expect((await call(worker.port, '/setup')).status).toBe(404);
      expect(worker.output()).toContain('the dashboard is closed');
      expect((await signedWebhook(worker.port, JSON.stringify({ zen: 'ok' }))).status).toBe(204);
    } finally {
      await stopWorker(worker);
    }
  }, 30_000);
});

/**
 * The Setup page end to end: a live (non-demo) worker with a fresh DATA_DIR, signed
 * in through first-run setup, then configured entirely through /api/setup and the
 * GitHub redirect routes, against setup-mock.ts instead of GitHub, Convex and Ollama.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSetupMock, type SetupMock } from './testing/setup-mock.ts';

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function freePort() {
  return new Promise<number>((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => done(port));
    });
  });
}

let port = 0;
let cookie = '';
const origin = () => `http://127.0.0.1:${port}`;

function call(path: string, options: { method?: string; headers?: Record<string, string>; body?: string; json?: unknown } = {}) {
  const payload = options.json === undefined ? options.body : JSON.stringify(options.json);
  return new Promise<Reply>((done, fail) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path, method: options.method ?? (payload === undefined ? 'GET' : 'POST'),
      headers: {
        host: `127.0.0.1:${port}`,
        ...(options.json === undefined ? {} : { 'content-type': 'application/json', origin: origin() }),
        ...(cookie ? { cookie } : {}),
        ...options.headers,
        ...(payload ? { 'content-length': String(Buffer.byteLength(payload)) } : {}),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', fail);
    req.end(payload);
  });
}

describe('Setup page, end to end against mocked GitHub and Convex', () => {
  let mock: SetupMock;
  let child: ChildProcess | undefined;
  let dataDir = '';
  let output = '';
  const secretsSeen = () => [mock.teamToken, mock.deployKey, mock.webhookSecret, 'sk-test-openai-key-0123456789', 'PRIVATE KEY'];

  beforeAll(async () => {
    mock = await startSetupMock();
    port = await freePort();
    dataDir = mkdtempSync(join(tmpdir(), 'og-setup-'));
    child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/main.ts'], {
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir, DASHBOARD_PORT: String(port),
        CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
        GITHUB_API_URL: mock.origin, GITHUB_URL: mock.origin, CONVEX_MANAGEMENT_API_URL: mock.managementUrl, CONVEX_PUSH: 'off',
        // An .env override, to prove the page refuses to change it.
        ANTHROPIC_MODEL: 'claude-from-env',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((ready, fail) => {
      const timer = setTimeout(() => fail(new Error(`worker did not start:\n${output}`)), 20_000);
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        if (output.includes('Review dashboard listening') && output.includes('Dashboard setup code: ')) {
          clearTimeout(timer);
          ready();
        }
      };
      child!.stdout!.on('data', onData);
      child!.stderr!.on('data', onData);
      child!.once('exit', (code) => fail(new Error(`worker exited ${code}:\n${output}`)));
    });
    const code = /Dashboard setup code: (\S+)/.exec(output)![1];
    const form = new URLSearchParams({ code, username: 'owner', password: 'owner password 1', confirm: 'owner password 1', next: '/?page=setup' }).toString();
    const created = await call('/setup', { method: 'POST', body: form, headers: { 'content-type': 'application/x-www-form-urlencoded', origin: origin() } });
    expect(created.status).toBe(303);
    cookie = String(created.headers['set-cookie']).split(';')[0];
  }, 30_000);

  afterAll(async () => {
    if (child && child.exitCode === null) {
      const exited = new Promise((done) => child!.once('exit', done));
      child.kill('SIGKILL');
      await exited;
    }
    await mock?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('keeps the setup API behind sign-in and same-origin writes', async () => {
    const saved = cookie;
    cookie = '';
    expect((await call('/api/setup')).status).toBe(401);
    expect((await call('/api/setup/worker-token', { json: {} })).status).toBe(401);
    cookie = saved;
    expect((await call('/api/setup/worker-token', { json: {}, headers: { origin: 'https://evil.example' } })).status).toBe(403);
  });

  it('starts unconfigured, with the owner prefills', async () => {
    const status = JSON.parse((await call('/api/setup')).body);
    expect(status.demo).toBe(false);
    expect(status.prefill).toEqual({
      ollamaUrl: 'http://192.168.1.100:11434', ollamaModel: 'deepseek-v4.1-flash:cloud', webhookUrl: 'https://open-greptile.dezignerdrugz.com/github/webhook',
    });
    expect(status.github.appId.value).toBeNull();
    expect(status.workerToken.set).toBe(false);
    expect(JSON.parse((await call('/api/history')).body).worker.configured).toBe(false);
  });

  it('saves a model provider, keeps API keys write-only and refuses to override .env', async () => {
    const openai = await call('/api/setup/model', { method: 'PUT', json: { provider: 'openai', apiKey: 'sk-test-openai-key-0123456789', model: 'gpt-5-mini' } });
    expect(openai.status).toBe(200);
    expect(openai.body).not.toContain('sk-test-openai-key');
    expect(JSON.parse(openai.body).model.openaiKey).toEqual({ source: 'setup', set: true });
    const anthropic = await call('/api/setup/model', { method: 'PUT', json: { provider: 'anthropic', apiKey: 'sk-ant-test-0123456789', model: 'other' } });
    expect(anthropic.status).toBe(409);
    expect(JSON.parse(anthropic.body).message).toContain('ANTHROPIC_MODEL is set in the environment');
    const ollama = await call('/api/setup/model', { method: 'PUT', json: { provider: 'ollama', ollamaUrl: mock.origin, model: 'fixture-model' } });
    expect(ollama.status).toBe(200);
    expect(JSON.parse(ollama.body).model.provider.value).toBe('ollama');
  });

  it('tests the model with a tiny review', async () => {
    const reply = await call('/api/setup/model/test', { json: {} });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body).result).toMatchObject({ ok: true, name: 'model provider' });
  });

  it('builds the GitHub App manifest with the review permissions, events and webhook', async () => {
    const reply = await call('/api/setup/github/start', { json: { webhookUrl: 'https://open-greptile.dezignerdrugz.com/github/webhook' } });
    expect(reply.status).toBe(200);
    const { action, manifest } = JSON.parse(reply.body) as { action: string; manifest: string };
    expect(action).toMatch(new RegExp(`^${mock.origin}/settings/apps/new\\?state=[\\w-]{20,}$`));
    const parsed = JSON.parse(manifest);
    expect(parsed).toMatchObject({
      hook_attributes: { url: 'https://open-greptile.dezignerdrugz.com/github/webhook', active: true },
      redirect_url: `${origin()}/setup/github/created`, setup_url: `${origin()}/setup/github/installed`,
      public: false, default_events: ['pull_request', 'pull_request_review_comment'],
      default_permissions: { contents: 'read', pull_requests: 'write', checks: 'write', metadata: 'read' },
    });
    expect(parsed.name).toMatch(/^open-greptile-[0-9a-f]{6}$/);
    expect((await call('/api/setup/github/start', { json: { webhookUrl: 'http://example.com/hook' } })).status).toBe(400);
  });

  it('refuses a GitHub redirect without the state it issued', async () => {
    const before = mock.calls.length;
    const reply = await call('/setup/github/created?code=good-code&state=forged', { headers: { cookie: '' } });
    expect(reply.status).toBe(400);
    expect(mock.calls.slice(before).some((entry) => entry.includes('/app-manifests/'))).toBe(false);
  });

  it('exchanges the code from GitHub and stores the App credentials 0600, without the session cookie', async () => {
    const { action } = JSON.parse((await call('/api/setup/github/start', { json: {} })).body) as { action: string };
    const state = new URL(action).searchParams.get('state')!;
    const saved = cookie;
    cookie = '';
    const reply = await call(`/setup/github/created?code=good-code&state=${encodeURIComponent(state)}`);
    cookie = saved;
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('GitHub App created');
    expect(reply.body).toContain('http-equiv="refresh"');
    expect(reply.body).not.toContain('PRIVATE KEY');
    const keyFile = join(dataDir, 'github-app.pem');
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(keyFile, 'utf8')).toBe(mock.pem.endsWith('\n') ? mock.pem : mock.pem + '\n');
    expect(statSync(join(dataDir, 'worker-settings.json')).mode & 0o777).toBe(0o600);
    const status = JSON.parse((await call('/api/setup')).body);
    expect(status.github).toMatchObject({
      appId: { value: String(mock.appId), source: 'setup' }, slug: { value: mock.slug }, botLogin: { value: `${mock.slug}[bot]` },
      webhookSecret: { set: true, source: 'setup' }, privateKey: { set: true },
    });
    // Single use.
    const again = await call(`/setup/github/created?code=good-code&state=${encodeURIComponent(state)}`);
    expect(again.status).toBe(400);
  });

  it('links to the install page and captures the installation after GitHub redirects back', async () => {
    const { url } = JSON.parse((await call('/api/setup/github/install', { json: {} })).body) as { url: string };
    expect(url).toMatch(new RegExp(`^${mock.origin}/apps/${mock.slug}/installations/new\\?state=`));
    const state = new URL(url).searchParams.get('state')!;
    const saved = cookie;
    cookie = '';
    const foreign = await call(`/setup/github/installed?installation_id=99&setup_action=install&state=${state}`);
    expect(foreign.status).toBe(502);
    const reply = await call(`/setup/github/installed?installation_id=${mock.installationId}&setup_action=install&state=${state}`);
    cookie = saved;
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('Installed on owner');
    expect(JSON.parse((await call('/api/setup')).body).github.installationId.value).toBe(String(mock.installationId));
    const detected = JSON.parse((await call('/api/setup/github/detect', { json: {} })).body);
    expect(detected.saved).toEqual({ id: mock.installationId, account: 'owner' });
  });

  it('sets up Convex from one team access token and sends it the worker token and installation', async () => {
    const reply = await call('/api/setup/convex', { json: { credential: mock.teamToken } });
    expect(reply.status).toBe(200);
    const result = JSON.parse(reply.body);
    expect(result.ok).toBe(true);
    expect(result.steps).toContain('Set WORKER_TOKEN and GITHUB_INSTALLATION_ID on Convex.');
    expect(result.steps.some((step: string) => step.includes('CONVEX_PUSH=off'))).toBe(true);
    expect(mock.convexEnv.get('WORKER_TOKEN')).toMatch(/^[0-9a-f]{64}$/);
    expect(mock.convexEnv.get('GITHUB_INSTALLATION_ID')).toBe(String(mock.installationId));
    expect(result.status.convex).toMatchObject({ siteUrl: { value: mock.origin }, deployKey: { set: true, source: 'setup' } });
    expect(result.status.workerToken).toEqual({ source: 'setup', set: true });
    // The team token is used once and never stored; the minted deploy key is stored 0600.
    const stored = readFileSync(join(dataDir, 'worker-settings.json'), 'utf8');
    expect(stored).not.toContain(mock.teamToken);
    expect(stored).toContain(mock.deployKey);
    expect(JSON.parse((await call('/api/history')).body).worker.configured).toBe(true);
  });

  it('reports a wrong Convex key in plain language', async () => {
    const reply = await call('/api/setup/convex', { json: { credential: 'not-a-real-team-token' } });
    expect(reply.status).toBe(502);
    expect(JSON.parse(reply.body).message).toContain('Convex refused the access token');
  });

  it('passes the Ready check, which runs the doctor checks', async () => {
    const reply = await call('/api/setup/ready', { json: {} });
    expect(reply.status).toBe(200);
    const result = JSON.parse(reply.body) as { ready: boolean; results: Array<{ name: string; ok: boolean; detail: string; step: string }> };
    // CI runs the unit tests before `npm run build`; without dist/ the build check rightly fails.
    const built = existsSync('dist/index.html');
    const failures = result.results.filter((item) => !item.ok);
    expect(failures.map((item) => item.name)).toEqual(built ? [] : ['dashboard build']);
    expect(result.ready).toBe(built);
    expect(result.results.map((item) => item.name)).toEqual(expect.arrayContaining([
      'config', 'github private key', 'github app', 'bot login', 'webhook secret', 'convex site', 'worker token', 'model provider',
    ]));
  }, 60_000);

  it('started the review loop once configured, and never sent a secret to the browser', async () => {
    expect(output).toContain('Worker is configured; the review loop is running.');
    const status = (await call('/api/setup')).body;
    for (const secret of secretsSeen()) expect(status).not.toContain(secret);
    expect(status).not.toContain(mock.convexEnv.get('WORKER_TOKEN')!);
    expect((await call('/github-app.pem')).body).not.toContain('PRIVATE KEY');
  });

  it('shows a newly generated worker token exactly once', async () => {
    const reply = JSON.parse((await call('/api/setup/worker-token', { json: {} })).body);
    expect(reply.token).toMatch(/^[0-9a-f]{64}$/);
    expect((await call('/api/setup')).body).not.toContain(reply.token);
  });

  it('keeps the GitHub webhook public and checks it with the secret GitHub created', async () => {
    const saved = cookie;
    cookie = '';
    const forged = await call('/github/webhook', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-github-event': 'ping', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } });
    cookie = saved;
    expect(forged.status).toBe(401);
  });
});

/**
 * Starts a real, non-demo worker on a free port with a fresh DATA_DIR, creates the
 * dashboard account through first-run setup, and returns its session cookie.
 * Optionally starts it with an .env file the way `npm start` does
 * (--env-file), to reproduce an owner's existing configuration.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

export interface LiveWorker {
  port: number;
  origin: string;
  dataDir: string;
  cookie: string;
  output: () => string;
  /** `json` sends JSON with this origin; `body` sends raw bytes with the caller's own headers (a signed webhook). */
  call: (path: string, options?: { method?: string; json?: unknown; body?: string; headers?: Record<string, string>; cookie?: string | null }) => Promise<Reply>;
  stop: () => Promise<void>;
}

export const ownerPassword = 'owner password 1';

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

export async function startLiveWorker(options: { env?: Record<string, string>; envFile?: string; root?: string; settings?: Record<string, string> } = {}): Promise<LiveWorker> {
  const root = options.root ?? resolve(import.meta.dirname, '../../..');
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'og-live-'));
  // An existing Setup page settings file, as an earlier version of the worker left it.
  if (options.settings) writeFileSync(join(dataDir, 'worker-settings.json'), JSON.stringify({ version: 1, values: options.settings }), { mode: 0o600 });
  const args = ['--experimental-strip-types'];
  if (options.envFile !== undefined) {
    const path = join(dataDir, 'owner.env');
    writeFileSync(path, options.envFile);
    args.push(`--env-file=${path}`);
  }
  const child = spawn(process.execPath, [...args, 'src/worker/main.ts'], {
    cwd: root,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir, DASHBOARD_PORT: String(port),
      CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude', CONVEX_PUSH: 'off',
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  await new Promise<void>((ready, fail) => {
    const timer = setTimeout(() => fail(new Error(`worker did not start:\n${output}`)), 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes('Review dashboard listening') && output.includes('Dashboard setup code: ')) {
        clearTimeout(timer);
        ready();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', (code) => { clearTimeout(timer); fail(new Error(`worker exited ${code}:\n${output}`)); });
  });
  const origin = `http://127.0.0.1:${port}`;
  let cookie = '';
  const call: LiveWorker['call'] = (path, request = {}) => {
    const payload = request.json === undefined ? request.body : JSON.stringify(request.json);
    const sessionCookie = request.cookie === null ? '' : request.cookie ?? cookie;
    return new Promise<Reply>((done, fail) => {
      const req = httpRequest({
        host: '127.0.0.1', port, path, method: request.method ?? (payload === undefined ? 'GET' : 'POST'),
        headers: {
          host: `127.0.0.1:${port}`,
          ...(request.json === undefined ? {} : { 'content-type': 'application/json', origin, 'content-length': String(Buffer.byteLength(payload!)) }),
          ...(sessionCookie ? { cookie: sessionCookie } : {}),
          ...request.headers,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', fail);
      req.end(payload);
    });
  };
  const code = /Dashboard setup code: (\S+)/.exec(output)![1];
  const form = new URLSearchParams({ code, username: 'owner', password: ownerPassword, confirm: ownerPassword, next: '/?page=setup' }).toString();
  const created = await new Promise<Reply>((done, fail) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path: '/setup', method: 'POST',
      headers: { host: `127.0.0.1:${port}`, origin, 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(form)) },
    }, (res) => {
      res.resume();
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: '' }));
    });
    req.on('error', fail);
    req.end(form);
  });
  if (created.status !== 303) throw new Error(`account setup answered ${created.status}:\n${output}`);
  cookie = String(created.headers['set-cookie']).split(';')[0];
  return {
    port, origin, dataDir, cookie, output: () => output, call,
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((done) => child.once('exit', done));
        child.kill('SIGKILL');
        await exited;
      }
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

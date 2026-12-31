import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// These run the real CLI in a subprocess. The branch and usage cases exit before any
// provider call. The coverage cases point the CLI at a fake Ollama server on loopback.
const root = new URL('../..', import.meta.url).pathname;
let repository: string;
let dataDir: string;
const servers: Server[] = [];

function cliEnv(extra: Record<string, string> = {}) {
  return {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir,
    CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude', ...extra,
  };
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: cliEnv(),
  });
}

// Async, because the fake provider lives in this process and cannot answer while spawnSync blocks.
function runCliAsync(args: string[], extra: Record<string, string>) {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number | null; stdout: string; stderr: string }>();
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', ...args], {
    cwd: root,
    env: cliEnv(extra),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  child.on('error', reject);
  child.on('close', (status) => resolve({ status, stdout, stderr }));
  return promise;
}

function git(...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: repository, encoding: 'utf8' }).trim();
}

function commitFiles(files: Record<string, string>, message: string) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repository, path)), { recursive: true });
    writeFileSync(join(repository, path), content);
  }
  git('add', '.');
  git('commit', '--quiet', '-m', message);
  return git('rev-parse', 'HEAD');
}

// Same shape as the output-contract fake: a loopback Ollama /api/chat that answers one fixed review.
async function fakeOllama(reply: object) {
  let requests = 0;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* drain the request body */ }
    requests++;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ message: { content: JSON.stringify(reply) } }));
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bad server address');
  return { url: `http://127.0.0.1:${address.port}`, requests: () => requests };
}

const baseRates = 'export function calculateFinalRate() {\n  return 120;\n}\n';
const headRates = "export function calculateFinalRate() {\n  return '120';\n}\n";
const cleanReview = { summary: 'Changed the rate return type.', findings: [], diagram: null, draftTests: null };

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'og-cli-repo-'));
  dataDir = mkdtempSync(join(tmpdir(), 'og-cli-data-'));
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  git('commit', '--quiet', '--allow-empty', '-m', 'head');
});

afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
  rmSync(repository, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('review CLI branch and exit contract', () => {
  it('prints usage and exits 0 for --help', () => {
    const result = runCli(['--help']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Usage: npm run review');
  });

  it('exits 2 with usage on stdout when --base is missing', () => {
    const result = runCli(['--repo', repository]);
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('--base <ref>');
    expect(result.stderr).toBe('');
  });

  it('rejects a detached HEAD without an explicit --head with exit 2 and a clear message', () => {
    execFileSync('git', ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach'], { cwd: repository });
    const result = runCli(['--base', 'HEAD~1', '--repo', repository]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('HEAD is detached. Pass --head <branch>');
    expect(result.stdout).toBe('');
  });

  it('reports a caught failure with exit 1, a generic message, and nothing on stdout for an unknown base ref', () => {
    const result = runCli(['--base', 'no-such-ref', '--repo', repository]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Review failed.');
    expect(result.stdout).toBe('');
  });
});

describe('review CLI --head must name a local branch (CLI-19)', () => {
  it('rejects a commit SHA with exit 2 and a clear message', () => {
    const sha = git('rev-parse', 'HEAD~1');
    const result = runCli(['--base', 'HEAD~1', '--head', sha, '--repo', repository]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--head must name a local branch');
    expect(result.stderr).toContain(sha);
    expect(result.stdout).toBe('');
  });

  it('rejects a remote-tracking ref with exit 2 even though it resolves to a commit', () => {
    git('update-ref', 'refs/remotes/origin/feature', 'HEAD');
    const result = runCli(['--base', 'HEAD~1', '--head', 'origin/feature', '--repo', repository]);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--head must name a local branch');
    expect(result.stdout).toBe('');
  });
});

describe('review CLI exit codes with a fake provider (CLI-23)', () => {
  it('exits 1 with an incomplete message when a changed file is skipped', async () => {
    commitFiles({ 'lib/rates.ts': baseRates }, 'baseline');
    const base = git('rev-parse', 'HEAD');
    commitFiles({ 'lib/rates.ts': headRates, 'deploy/server.key': 'KEY_MARKER\n' }, 'change output and add key');
    const model = await fakeOllama(cleanReview);

    const result = await runCliAsync(['--base', base, '--repo', repository], {
      MODEL_PROVIDER: 'ollama', OLLAMA_URL: model.url,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Review incomplete: some changed files were not fully reviewed.');
    // Prose is wrapped to the output width, so compare with the line breaks collapsed.
    expect(result.stdout.replace(/\s+/g, ' ')).toContain('1 changed file(s) have incomplete review coverage.');
    expect(result.stdout).not.toContain('KEY_MARKER');
    expect(model.requests()).toBeGreaterThanOrEqual(1);
  });

  it('exits 0 with no incomplete message when every changed file is reviewed, using the current branch by default', async () => {
    git('checkout', '--quiet', '-b', 'feature/rates');
    commitFiles({ 'lib/rates.ts': baseRates }, 'baseline');
    const base = git('rev-parse', 'HEAD');
    commitFiles({ 'lib/rates.ts': headRates }, 'change output type');
    const model = await fakeOllama(cleanReview);

    const result = await runCliAsync(['--base', base, '--repo', repository], {
      MODEL_PROVIDER: 'ollama', OLLAMA_URL: model.url,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Changed the rate return type.');
    expect(model.requests()).toBeGreaterThanOrEqual(1);
  });
});

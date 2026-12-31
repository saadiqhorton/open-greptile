import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// These run the real CLI in a subprocess against a temp git repository. The model and any
// GitHub API are loopback fakes that record every request body.
const root = new URL('../../..', import.meta.url).pathname;
let repository: string;
let dataDir: string;
const servers: Server[] = [];

function cliEnv(extra: Record<string, string> = {}) {
  return {
    PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir,
    CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude', ...extra,
  };
}

function runCli(args: string[], extra: Record<string, string> = {}) {
  const { promise, resolve, reject } = Promise.withResolvers<{ status: number | null; stdout: string; stderr: string }>();
  const child = spawn(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', ...args], {
    cwd: root,
    env: cliEnv(extra),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { stdout += chunk; });
  child.stderr.on('data', (chunk: string) => { stderr += chunk; });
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

// A loopback server that records every request body and answers with the given JSON.
async function recordingServer(reply: object) {
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    bodies.push(text);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ message: { content: JSON.stringify(reply) } }));
  });
  servers.push(server);
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bad server address');
  return { url: `http://127.0.0.1:${address.port}`, bodies };
}

const baseRates = 'export function calculateFinalRate() {\n  return 120;\n}\n';
const headRates = "export function calculateFinalRate() {\n  return '120';\n}\n";
const cleanReview = { summary: 'Changed the rate return type.', findings: [], diagram: null, draftTests: null };

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'og-cli-local-'));
  dataDir = mkdtempSync(join(tmpdir(), 'og-cli-local-data-'));
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  rmSync(repository, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('review CLI local range and run-only instructions (CLI-17, CLI-56)', () => {
  it('CLI-17 reviews the local git range and prints to stdout without any GitHub write', async () => {
    commitFiles({ 'lib/rates.ts': baseRates }, 'baseline');
    const base = git('rev-parse', 'HEAD');
    commitFiles({ 'lib/rates.ts': headRates }, 'change output type');
    const model = await recordingServer(cleanReview);
    const github = await recordingServer({});

    const result = await runCli(['--base', base, '--repo', repository], {
      MODEL_PROVIDER: 'ollama', OLLAMA_URL: model.url, GITHUB_API_URL: github.url,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('Changed the rate return type.');
    expect(model.bodies.length).toBeGreaterThanOrEqual(1);
    expect(github.bodies).toHaveLength(0);
  });

  it('CLI-56 --instructions adds the text to the model request for that run only', async () => {
    commitFiles({ 'lib/rates.ts': baseRates }, 'baseline');
    const base = git('rev-parse', 'HEAD');
    commitFiles({ 'lib/rates.ts': headRates }, 'change output type');
    const model = await recordingServer(cleanReview);
    const env = { MODEL_PROVIDER: 'ollama', OLLAMA_URL: model.url };
    const note = 'Flag every hardcoded rate in rates';

    const withNote = await runCli(['--base', base, '--repo', repository, '--instructions', note], env);
    expect(withNote.status).toBe(0);
    expect(model.bodies.length).toBeGreaterThanOrEqual(1);
    expect(model.bodies.every((body) => body.includes(note))).toBe(true);

    const seen = model.bodies.length;
    const withoutNote = await runCli(['--base', base, '--repo', repository], env);
    expect(withoutNote.status).toBe(0);
    expect(model.bodies.length).toBeGreaterThan(seen);
    expect(model.bodies.slice(seen).some((body) => body.includes(note))).toBe(false);
  });

  it('CLI-56 rejects blank --instructions with exit 2 before any review', () => {
    commitFiles({ 'lib/rates.ts': baseRates }, 'baseline');
    const base = git('rev-parse', 'HEAD');
    const result = spawnSync(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', '--base', base, '--repo', repository, '--instructions', '   '], {
      cwd: root, encoding: 'utf8', env: cliEnv(),
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--instructions must be non-blank');
  });
});

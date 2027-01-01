import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs the real review command against a temp Git repository and a fake Ollama server (CLI-63, CLI-138).
const root = new URL('../../..', import.meta.url).pathname;
const execFileAsync = promisify(execFile);

let repository: string;
let dataDir: string;
let server: Server | undefined;

function git(...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: repository, encoding: 'utf8' }).trim();
}

function write(path: string, content: string) {
  mkdirSync(dirname(join(repository, path)), { recursive: true });
  writeFileSync(join(repository, path), content);
}

const reply = {
  summary: 'Changed the rate return type.',
  findings: [],
  diagram: null,
  draftTests: null,
};

async function startFakeOllama(): Promise<string> {
  server = createServer(async (request, result) => {
    for await (const _ of request) void _;
    result.setHeader('content-type', 'application/json');
    result.end(JSON.stringify({ message: { content: JSON.stringify(reply) } }));
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bad server address');
  return `http://127.0.0.1:${address.port}`;
}

async function runCli(args: string[], ollamaUrl: string): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      '--experimental-strip-types', 'src/worker/cli.ts', 'review', '--repo', repository, '--json', ...args,
    ], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir,
        OLLAMA_URL: ollamaUrl, CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
      },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout: string; stderr: string };
    return { code: failed.code ?? -1, stdout: failed.stdout, stderr: failed.stderr };
  }
}

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'og-base-repo-'));
  dataDir = mkdtempSync(join(tmpdir(), 'og-base-data-'));
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  write('lib/rates.ts', 'export function calculateFinalRate() {\n  return 120;\n}\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'base');
  git('checkout', '--quiet', '-b', 'feature/rates');
  write('lib/rates.ts', "export function calculateFinalRate() {\n  return '120';\n}\n");
  git('add', '.');
  git('commit', '--quiet', '-m', 'change output type');
});

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
  rmSync(repository, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('review base flags (CLI-63, CLI-138)', () => {
  it('CLI-63 review -b takes a branch name as the base', async () => {
    const ollamaUrl = await startFakeOllama();
    const result = await runCli(['-b', 'main', '--head', 'feature/rates'], ollamaUrl);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'COMPLETED' });
  });

  it('CLI-63 review --target-branch takes a branch name as the base', async () => {
    const ollamaUrl = await startFakeOllama();
    const result = await runCli(['--target-branch', 'main', '--head', 'feature/rates'], ollamaUrl);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'COMPLETED' });
  });

  it('CLI-63 review --base still takes a branch name as the base', async () => {
    const ollamaUrl = await startFakeOllama();
    const result = await runCli(['--base', 'main', '--head', 'feature/rates'], ollamaUrl);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'COMPLETED' });
  });

  it('CLI-138 --target-branch accepts a commit SHA as the base', async () => {
    const ollamaUrl = await startFakeOllama();
    const baseSha = git('rev-parse', 'main');
    const result = await runCli(['--target-branch', baseSha, '--head', 'feature/rates'], ollamaUrl);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ status: 'COMPLETED' });
  });

  it('CLI-63 --base and -b naming different refs is a usage error', async () => {
    const result = await runCli(['--base', 'main', '-b', 'feature/rates', '--head', 'feature/rates'], '');
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('name different refs');
  });

  it('CLI-63 a missing base is still a usage error', async () => {
    const result = await runCli(['--head', 'feature/rates'], '');
    expect(result.code).toBe(2);
  });
});

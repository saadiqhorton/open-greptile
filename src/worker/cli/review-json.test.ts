import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs the real review command with --json against a temp Git repository and a fake Ollama
// server that answers the model call. The subprocess is spawned asynchronously so this
// process's fake server can answer while the CLI runs.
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

const summary = 'Changed the rate return type.';

const reply = {
  summary,
  findings: [{
    path: 'lib/rates.ts', line: 2, side: 'RIGHT', severity: 'P1', title: 'Return numeric cents',
    body: 'Billing callers expect an integer.', evidence: "return '120';", category: 'logic', nitpick: false,
    suggestion: null, suggestionIsReplacement: null,
  }],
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

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'og-json-repo-'));
  dataDir = mkdtempSync(join(tmpdir(), 'og-json-data-'));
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

describe('review --json (CLI-85)', () => {
  it('CLI-85 review --json prints the REST Review object on stdout and keeps progress off it', async () => {
    const ollamaUrl = await startFakeOllama();

    const { stdout, stderr } = await execFileAsync(process.execPath, [
      '--experimental-strip-types', 'src/worker/cli.ts', 'review',
      '--base', 'main', '--head', 'feature/rates', '--repo', repository, '--json',
    ], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir,
        OLLAMA_URL: ollamaUrl, CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
      },
    });

    const review = JSON.parse(stdout);
    expect(review).toMatchObject({
      status: 'COMPLETED',
      tier: 'BASE',
      result: {
        body: summary,
        customRules: [],
        citations: [],
        findings: [{ filePath: 'lib/rates.ts', lineStart: 2, severity: 'P1', title: 'Return numeric cents' }],
      },
    });
    expect(stderr).not.toContain('"status": "COMPLETED"');
  });
});

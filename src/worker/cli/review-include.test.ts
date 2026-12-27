import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { heldBackSensitivePaths } from './review-sensitive.ts';

// These run the real review command in a subprocess against a temp Git repository. They stop
// before any provider answers: the assertions are on the arguments and the stderr warning only.
const root = new URL('../../..', import.meta.url).pathname;
let repository: string;
let dataDir: string;

function git(...args: string[]) {
  return execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: repository, encoding: 'utf8' }).trim();
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', 'review', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', DATA_DIR: dataDir,
      CODEX_BIN: '/nonexistent/codex', CLAUDE_BIN: '/nonexistent/claude',
    },
  });
}

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'og-defaults-repo-'));
  dataDir = mkdtempSync(join(tmpdir(), 'og-defaults-data-'));
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  git('checkout', '--quiet', '-b', 'feature/x');
  git('commit', '--quiet', '--allow-empty', '-m', 'head');
});

afterEach(() => {
  rmSync(repository, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('review CLI sensitive paths (CLI-132, CLI-55)', () => {
  beforeEach(() => {
    git('checkout', '--quiet', 'main');
    git('checkout', '--quiet', '-b', 'feature/secret');
    writeFileSync(join(repository, '.env'), 'TOKEN=example\n');
    git('add', '.env');
    git('commit', '--quiet', '-m', 'add env');
  });

  it('CLI-132 names a changed secret-looking file on stderr as held back from review', () => {
    const result = runCli(['--base', 'main', '--head', 'feature/secret', '--repo', repository]);
    expect(result.stderr).toContain('Held back as sensitive, not sent to review: .env');
  });

  it('CLI-55 --include .env lifts the held-back warning for that named file', () => {
    const result = runCli(['--base', 'main', '--head', 'feature/secret', '--include', '.env', '--repo', repository]);
    expect(result.stderr).not.toContain('Held back as sensitive');
  });

  it('CLI-55 heldBackSensitivePaths keeps a named --include path out of the held-back list', () => {
    expect(heldBackSensitivePaths(['.env', 'src/a.ts'], ['.env'])).toEqual([]);
    expect(heldBackSensitivePaths(['.env', 'src/a.ts'])).toEqual(['.env']);
  });
});

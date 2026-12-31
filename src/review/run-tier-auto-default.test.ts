import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRunTier } from './run-tier.ts';

// CLI-24: without --tier, the review follows the saved settings; when those select Auto, a local run without --post runs at BASE.
let repository = '';
let base = '';
let head = '';

function git(...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: repository, encoding: 'utf8' }).trim();
}

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'og-run-tier-auto-'));
  git('init', '--quiet');
  mkdirSync(join(repository, '.opengreptile'));
  writeFileSync(join(repository, '.opengreptile', 'config.json'), JSON.stringify({ effort: 'AUTO' }));
  writeFileSync(join(repository, 'app.ts'), 'export const size = 1;\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'base');
  base = git('rev-parse', 'HEAD');
  writeFileSync(join(repository, 'app.ts'), 'export const size = 2;\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'head');
  head = git('rev-parse', 'HEAD');
});

afterEach(() => {
  rmSync(repository, { recursive: true, force: true });
});

describe('local run tier when settings select Auto (CLI-24)', () => {
  it('CLI-24 a local run with no --tier and settings Auto runs at BASE', async () => {
    const decision = await resolveRunTier({ repositoryPath: repository, base, head, policyRef: base, request: undefined, dryRun: true, manual: true });
    expect(decision.tier).toBe('BASE');
  });
});

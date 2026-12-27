import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveRunTier } from './run-tier.ts';

let repository = '';
let base = '';
let head = '';

function git(...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd: repository, encoding: 'utf8' }).trim();
}

beforeEach(() => {
  repository = mkdtempSync(join(tmpdir(), 'og-run-tier-'));
  git('init', '--quiet');
  mkdirSync(join(repository, '.opengreptile'));
  writeFileSync(join(repository, '.opengreptile', 'config.json'), JSON.stringify({ effort: 'APEX' }));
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

const resolve = (request: Parameters<typeof resolveRunTier>[0]['request'], dryRun = true) =>
  resolveRunTier({ repositoryPath: repository, base, head, policyRef: base, request, dryRun, manual: true });

describe('shared run tier resolution', () => {
  it('TIER-23 a local run without a tier request uses the configured effort', async () => {
    const decision = await resolve(undefined);
    expect(decision.tier).toBe('APEX');
  });

  it('CLI-64 an explicit CLI tier replaces the configured effort', async () => {
    const decision = await resolve({ tier: 'PLUS', source: 'cli' });
    expect(decision.tier).toBe('PLUS');
  });

  it('TIER-23 a local run requesting AUTO runs at BASE because it never posts', async () => {
    const decision = await resolve({ tier: 'AUTO', source: 'cli' });
    expect(decision.tier).toBe('BASE');
  });
});

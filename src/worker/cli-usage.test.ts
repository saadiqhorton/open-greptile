import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs the real CLI. Both cases fail in argument parsing, before any git or provider call.
const root = new URL('../..', import.meta.url).pathname;
let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'og-cli-usage-'));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

function runReview(args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', OPENGREPTILE_CONFIG_DIR: configDir },
  });
}

describe('review argument errors', () => {
  it('CLI-23 an unknown flag prints usage and exits 2 instead of crashing with exit 1', () => {
    const result = runReview(['--base', 'main', '--no-such-flag']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Usage: npm run review/);
    expect(result.stderr).not.toMatch(/ERR_PARSE_ARGS|node:internal|at parseArgs/);
  });

  it('CLI-23 --base with no value prints usage and exits 2 instead of crashing with exit 1', () => {
    const result = runReview(['--base']);
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/Usage: npm run review/);
    expect(result.stderr).not.toMatch(/ERR_PARSE_ARGS|node:internal|at parseArgs/);
  });
});

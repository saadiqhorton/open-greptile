import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let configDir = '';

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), 'og-cli-tier-'));
});

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true });
});

function runCli(args: string[]) {
  return spawnSync(process.execPath, ['--experimental-strip-types', 'src/worker/cli.ts', ...args], {
    encoding: 'utf8',
    env: { ...process.env, OPENGREPTILE_CONFIG_DIR: configDir },
  });
}

describe('CLI --tier flag', () => {
  it('TIER-24 an unknown --tier value exits 2 and lists the accepted values', () => {
    const result = runCli(['review', '--base', 'main', '--tier', 'ULTRA']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('base|plus|apex|auto');
    expect(result.stderr).toContain('Usage: npm run review');
  });

  it('CLI-26 help lists auto among the --tier values', () => {
    const result = runCli(['--help']);
    expect(result.stdout + result.stderr).toContain('--tier base|plus|apex|auto');
  });

  it('CLI-140 an unknown --tier value is refused in any letter case', () => {
    const result = runCli(['review', '--base', 'main', '--tier', 'Ultra']);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('"Ultra"');
  });
});

// Static checks for bin/start-opengreptile.sh (DEPL-31): the script starts the
// live Compose pair, refuses to run without .env or the GitHub App key path,
// and parses as valid bash. Docker is not run here.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const scriptUrl = new URL('../../bin/start-opengreptile.sh', import.meta.url);
const script = readFileSync(scriptUrl, 'utf8');

describe('bin/start-opengreptile.sh', () => {
  it('DEPL-31 starts the live compose pair with a build', () => {
    expect(script.startsWith('#!/usr/bin/env bash\n')).toBe(true);
    expect(script).toContain('docker compose -f compose.yaml -f compose.live.yaml up -d --build');
    expect(script).toContain('set -euo pipefail');
  });

  it('DEPL-31 stops before starting when .env or the key path is missing', () => {
    expect(script).toContain('if [ ! -f .env ]; then');
    expect(script).toContain('GITHUB_PRIVATE_KEY_FILE');
    expect(script.indexOf('exit 1')).toBeLessThan(script.indexOf('exec docker compose'));
  });

  it('DEPL-31 is executable and passes a bash syntax check', () => {
    expect(statSync(scriptUrl).mode & 0o111).not.toBe(0);
    expect(() => execFileSync('bash', ['-n', decodeURIComponent(scriptUrl.pathname)])).not.toThrow();
  });
});

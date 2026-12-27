import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loginCommand } from './auth.ts';
import type { CliContext } from './context.ts';

const deployment = 'https://opengreptile.example.test';

let configDir: string;
let calls: string[];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'cli-login-stdin-'));
  calls = [];
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

function makeContext(stdin: string): CliContext {
  return {
    env: {},
    configDir,
    stdout: () => {},
    stderr: () => {},
    fetch: (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return Response.json({ id: 'owner', email: null, name: 'owner', organizations: [] });
    }) as typeof fetch,
    isTTY: false,
    readStdin: async () => stdin,
  };
}

describe('login --api-key from stdin', () => {
  it('CLI-47 login --api-key reads the key from stdin and stores it after verification', async () => {
    const context = makeContext('og_piped_key_123\n');
    const code = await loginCommand(['--api-key', '--api-base-url', deployment], context);

    expect(code).toBe(0);
    expect(calls).toEqual([`${deployment}/v1/whoami`]);
    const stored = JSON.parse(readFileSync(join(configDir, 'credentials.json'), 'utf8')) as { apiKey: string; apiBaseUrl: string };
    expect(stored).toEqual({ apiKey: 'og_piped_key_123', apiBaseUrl: deployment });
    expect(statSync(join(configDir, 'credentials.json')).mode & 0o777).toBe(0o600);
  });

  it('CLI-47 login --api-key with empty stdin exits 2 and stores nothing', async () => {
    const context = makeContext('\n');
    const code = await loginCommand(['--api-key', '--api-base-url', deployment], context);

    expect(code).toBe(2);
    expect(calls).toHaveLength(0);
    expect(() => statSync(join(configDir, 'credentials.json'))).toThrow();
  });
});

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { settingsCommand } from './settings.ts';

let configDir: string;
let err: string[];

function context(): CliContext {
  err = [];
  return {
    configDir,
    stdout: () => {},
    stderr: (text: string) => { err.push(text); },
    fetch,
    isTTY: false,
  } as unknown as CliContext;
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'og-settings-url-'));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

describe('CLI-89 settings set base URLs match what sign-in accepts', () => {
  it.each(['apiBaseUrl', 'webBaseUrl'])('%s rejects a plain http non-loopback origin with exit 2 and writes nothing', async (key) => {
    const code = await settingsCommand(['set', key, 'http://opengreptile.example.test'], context());
    expect(code).toBe(2);
    expect(err.join('')).toMatch(/https/);
    expect(existsSync(join(configDir, 'settings.json'))).toBe(false);
  });

  it('CLI-89 apiBaseUrl still accepts http on localhost for a local deployment', async () => {
    const code = await settingsCommand(['set', 'apiBaseUrl', 'http://localhost:3000'], context());
    expect(code).toBe(0);
  });
});

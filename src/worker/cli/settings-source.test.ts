import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { settingsCommand } from './settings.ts';

let configDir: string;
let out: string[];

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'og-settings-source-'));
  out = [];
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

function context(env: NodeJS.ProcessEnv): CliContext {
  return {
    env,
    configDir,
    stdout: (text) => out.push(text),
    stderr: () => {},
    fetch: globalThis.fetch,
    isTTY: false,
  };
}

const envDeployment = 'https://env.opengreptile.example.test';
const savedDeployment = 'https://saved.opengreptile.example.test';

describe('settings --json value source', () => {
  it('CLI-133 settings get --json reports source env when OPENGREPTILE_API_BASE_URL supplies a trusted apiBaseUrl', async () => {
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: savedDeployment }));
    writeFileSync(join(configDir, 'credentials.json'), JSON.stringify({ apiKey: 'og_stored', apiBaseUrl: envDeployment }));

    const code = await settingsCommand(['get', 'apiBaseUrl', '--json'], context({ OPENGREPTILE_API_BASE_URL: `${envDeployment}/` }));

    expect(code).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual({ value: envDeployment, source: 'env' });
  });

  it('CLI-133 settings list --json reports source env for apiBaseUrl and setup for saved keys', async () => {
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ color: true, apiBaseUrl: envDeployment }));

    const code = await settingsCommand(['list', '--json'], context({ OPENGREPTILE_API_BASE_URL: envDeployment }));

    expect(code).toBe(0);
    const all = JSON.parse(out.join(''));
    expect(all.apiBaseUrl).toEqual({ value: envDeployment, source: 'env' });
    expect(all.color).toEqual({ value: true, source: 'setup' });
    expect(all.telemetry).toEqual({ value: null });
  });

  it('does not report an untrusted OPENGREPTILE_API_BASE_URL as effective; it reports the saved value', async () => {
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: savedDeployment }));

    await settingsCommand(['get', 'apiBaseUrl', '--json'], context({ OPENGREPTILE_API_BASE_URL: envDeployment }));

    expect(JSON.parse(out.join(''))).toEqual({ value: savedDeployment, source: 'setup' });
  });

  it('does not report an untrusted OPENGREPTILE_API_BASE_URL when nothing is saved', async () => {
    await settingsCommand(['get', 'apiBaseUrl', '--json'], context({ OPENGREPTILE_API_BASE_URL: envDeployment }));

    expect(JSON.parse(out.join(''))).toEqual({ value: null });
  });

  it('CLI-133 settings get --json falls back to the saved setup source when the environment is unset', async () => {
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: savedDeployment }));

    await settingsCommand(['get', 'apiBaseUrl', '--json'], context({}));

    expect(JSON.parse(out.join(''))).toEqual({ value: savedDeployment, source: 'setup' });
  });

  it('CLI-133 settings get --json ignores an invalid OPENGREPTILE_API_BASE_URL and reports the saved value', async () => {
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: savedDeployment }));

    await settingsCommand(['get', 'apiBaseUrl', '--json'], context({ OPENGREPTILE_API_BASE_URL: 'http://example.com' }));

    expect(JSON.parse(out.join(''))).toEqual({ value: savedDeployment, source: 'setup' });
  });
});

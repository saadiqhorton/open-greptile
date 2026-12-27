import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { readSettings, settingsCommand } from './settings.ts';

let configDir: string;
let out: string[];
let err: string[];

function context(): CliContext {
  return {
    env: {},
    configDir,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch: globalThis.fetch,
    isTTY: false,
  };
}

async function run(...argv: string[]) {
  out = [];
  err = [];
  const code = await settingsCommand(argv, context());
  return { code, stdout: out.join(''), stderr: err.join('') };
}

function savedFile(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8'));
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'og-settings-'));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

describe('settings command', () => {
  it('CLI-89 apiBaseUrl stores a self-hosted http or https origin and has no default', async () => {
    expect((await run('get', 'apiBaseUrl')).stdout).toBe('(unset)\n');
    expect((await run('set', 'apiBaseUrl', 'https://og.example.com/')).code).toBe(0);
    expect(savedFile()).toEqual({ apiBaseUrl: 'https://og.example.com' });
    expect(readSettings(configDir)).toEqual({ apiBaseUrl: 'https://og.example.com' });
    expect((await run('set', 'apiBaseUrl', 'http://127.0.0.1:8080')).code).toBe(0);
  });

  it('CLI-76 settings path prints the settings file location and takes no operands', async () => {
    expect(await run('path')).toMatchObject({ code: 0, stdout: `${join(configDir, 'settings.json')}\n` });
    expect((await run('path', 'extra')).code).toBe(2);
  });

  it('CLI-89 apiBaseUrl rejects non-URL, non-http and path-bearing values with exit 2', async () => {
    for (const bad of ['og.example.com', 'ftp://og.example.com', 'https://og.example.com/api']) {
      const result = await run('set', 'apiBaseUrl', bad);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('invalid value for apiBaseUrl');
    }
    expect(readSettings(configDir)).toEqual({});
  });

  it('CLI-90 webBaseUrl stores a self-hosted dashboard origin and has no default', async () => {
    expect((await run('get', 'webBaseUrl')).stdout).toBe('(unset)\n');
    expect((await run('set', 'webBaseUrl', 'https://dash.example.com')).code).toBe(0);
    expect(readSettings(configDir)).toEqual({ webBaseUrl: 'https://dash.example.com' });
    expect((await run('set', 'webBaseUrl', 'dash.example.com')).code).toBe(2);
  });

  it('CLI-91 color accepts only true or false and is saved as a boolean', async () => {
    expect((await run('set', 'color', 'false')).code).toBe(0);
    expect(savedFile()).toEqual({ color: false });
    expect((await run('get', 'color')).stdout).toBe('false\n');
    expect((await run('set', 'color', 'yes')).code).toBe(2);
    expect(readSettings(configDir)).toEqual({ color: false });
  });

  it('CLI-92 review.context accepts 0 to 60, defaults to 15 and rejects values outside the range', async () => {
    expect((await run('get', 'review.context')).stdout).toBe('15\n');
    expect((await run('set', 'review.context', '0')).code).toBe(0);
    expect((await run('set', 'review.context', '60')).code).toBe(0);
    for (const bad of ['61', '-1', 'abc', '2.5']) {
      expect((await run('set', 'review.context', bad)).code).toBe(2);
    }
    expect(readSettings(configDir)).toEqual({ 'review.context': 60 });
  });

  it('CLI-93 review.width accepts 40 to 240 and rejects values outside the range', async () => {
    expect((await run('set', 'review.width', '40')).code).toBe(0);
    expect((await run('set', 'review.width', '240')).code).toBe(0);
    expect((await run('set', 'review.width', '39')).code).toBe(2);
    expect((await run('set', 'review.width', '241')).code).toBe(2);
    expect(readSettings(configDir)).toEqual({ 'review.width': 240 });
  });

  it('CLI-94 telemetry is an opt-in boolean that is unset until saved', async () => {
    expect((await run('get', 'telemetry')).stdout).toBe('(unset)\n');
    expect((await run('set', 'telemetry', 'true')).code).toBe(0);
    expect(readSettings(configDir)).toEqual({ telemetry: true });
    expect((await run('set', 'telemetry', 'on')).code).toBe(2);
  });

  it('CLI-85 and CLI-87 review.output and review.layout accept only their listed values, layout defaults to comments', async () => {
    expect((await run('get', 'review.layout')).stdout).toBe('comments\n');
    expect((await run('set', 'review.layout', 'diff')).code).toBe(0);
    expect((await run('set', 'review.layout', 'side')).code).toBe(2);
    expect((await run('set', 'review.output', 'json')).code).toBe(0);
    expect((await run('set', 'review.output', 'xml')).code).toBe(2);
    expect(readSettings(configDir)).toEqual({ 'review.layout': 'diff', 'review.output': 'json' });
  });

  it('CLI-133 --json returns { value, source } with source setup for saved keys and no source for defaults', async () => {
    await run('set', 'review.width', '100');
    const saved = await run('get', 'review.width', '--json');
    expect(JSON.parse(saved.stdout)).toEqual({ value: 100, source: 'setup' });
    const defaulted = await run('get', 'review.context', '--json');
    expect(JSON.parse(defaulted.stdout)).toEqual({ value: 15 });
    const unset = await run('get', 'telemetry', '--json');
    expect(JSON.parse(unset.stdout)).toEqual({ value: null });
  });

  it('CLI-133 list --json reports every local key as { value, source }', async () => {
    await run('set', 'color', 'true');
    const listed = JSON.parse((await run('list', '--json')).stdout);
    expect(Object.keys(listed)).toEqual([
      'apiBaseUrl', 'webBaseUrl', 'color', 'telemetry', 'review.context', 'review.width', 'review.layout', 'review.output',
    ]);
    expect(listed.color).toEqual({ value: true, source: 'setup' });
    expect(listed['review.context']).toEqual({ value: 15 });
  });

  it('CLI-133 set and unset with --json print the resulting { value, source }', async () => {
    expect(JSON.parse((await run('set', 'telemetry', 'false', '--json')).stdout)).toEqual({ value: false, source: 'setup' });
    expect(JSON.parse((await run('unset', 'telemetry', '--json')).stdout)).toEqual({ value: null });
  });

  it('CLI-137 unset clears a saved key so its default applies again', async () => {
    await run('set', 'review.context', '40');
    expect((await run('unset', 'review.context')).code).toBe(0);
    expect(readSettings(configDir)).toEqual({});
    expect((await run('get', 'review.context')).stdout).toBe('15\n');
    expect((await run('unset', 'color')).code).toBe(0);
  });

  it('CLI-137 unknown keys, missing operands and unknown options exit 2 without writing', async () => {
    expect((await run('set', 'org.review.enabled', 'true')).code).toBe(2);
    expect((await run('unset')).code).toBe(2);
    expect((await run('get', 'color', '--bogus')).code).toBe(2);
    expect((await run('frobnicate')).code).toBe(2);
    expect(readSettings(configDir)).toEqual({});
  });

  it('CLI-9 settings set apiBaseUrl persists so later runs read the saved deployment', async () => {
    await run('set', 'apiBaseUrl', 'https://self.example.com');
    expect(readSettings(configDir).apiBaseUrl).toBe('https://self.example.com');
  });

  it('CLI-9 a corrupt saved apiBaseUrl fails the command with exit 1 rather than being used', async () => {
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: 'not a url' }));
    const result = await run('list');
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('apiBaseUrl');
    expect(() => readSettings(configDir)).toThrow(/apiBaseUrl/);
  });
});

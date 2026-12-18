import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { accountPath, createAccount, loadAccount, newSessionSecret, replaceAccount, SetupCode } from './account-store.ts';
import { hashPassword } from './auth.ts';

const fast = { logN: 14, r: 8, p: 1 };
let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'og-account-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('account file', () => {
  it('is missing until created, then written 0600 with no password in it', async () => {
    const path = accountPath(dir);
    expect(loadAccount(path)).toEqual({ status: 'missing' });
    const account = { username: 'owner', passwordHash: await hashPassword('correct horse', fast), sessionSecret: newSessionSecret() };
    expect(createAccount(path, account)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, 'utf8')).not.toContain('correct horse');
    expect(loadAccount(path)).toEqual({ status: 'ok', account });
    // No temporary files are left behind.
    expect(readdirSync(dir)).toEqual(['dashboard-account.json']);
  });

  it('refuses to create a second account', async () => {
    const path = accountPath(dir);
    const first = { username: 'owner', passwordHash: await hashPassword('correct horse', fast), sessionSecret: newSessionSecret() };
    expect(createAccount(path, first)).toBe(true);
    expect(createAccount(path, { ...first, username: 'intruder' })).toBe(false);
    expect(loadAccount(path)).toEqual({ status: 'ok', account: first });
  });

  it('replaces the account atomically and keeps 0600', async () => {
    const path = accountPath(dir);
    const first = { username: 'owner', passwordHash: await hashPassword('correct horse', fast), sessionSecret: newSessionSecret() };
    createAccount(path, first);
    const second = { ...first, passwordHash: await hashPassword('battery staple', fast), sessionSecret: newSessionSecret() };
    replaceAccount(path, second);
    expect(loadAccount(path)).toEqual({ status: 'ok', account: second });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it('reports a damaged file instead of trusting it, and tightens loose permissions', async () => {
    const path = accountPath(dir);
    writeFileSync(path, '{not json');
    expect(loadAccount(path).status).toBe('invalid');
    writeFileSync(path, JSON.stringify({ version: 1, username: 'owner', passwordHash: 'plain', sessionSecret: newSessionSecret() }));
    expect(loadAccount(path).status).toBe('invalid');
    writeFileSync(path, JSON.stringify({ version: 1, username: 'owner', passwordHash: await hashPassword('correct horse', fast), sessionSecret: newSessionSecret() }));
    chmodSync(path, 0o644);
    expect(loadAccount(path).status).toBe('ok');
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe('setup code', () => {
  it('matches its own code, ignoring case and dashes', () => {
    const code = new SetupCode(0);
    const shown = code.display();
    expect(shown).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(code.matches(shown, 1)).toBe(true);
    expect(code.matches(shown.toLowerCase().replaceAll('-', ''), 1)).toBe(true);
    expect(code.matches('AAAA-AAAA-AAAA', 1)).toBe(false);
    expect(code.matches('', 1)).toBe(false);
  });

  it('works only once', () => {
    const code = new SetupCode(0);
    const shown = code.display();
    code.consume();
    expect(code.usable(1)).toBe(false);
    expect(code.matches(shown, 1)).toBe(false);
  });

  it('expires after an hour unused', () => {
    const code = new SetupCode(0);
    const shown = code.display();
    expect(code.matches(shown, 60 * 60_000 - 1)).toBe(true);
    expect(code.usable(60 * 60_000)).toBe(false);
    expect(code.matches(shown, 60 * 60_000)).toBe(false);
  });

  it('is different every start', () => {
    expect(new SetupCode().display()).not.toBe(new SetupCode().display());
  });
});

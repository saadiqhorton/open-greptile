import { chmodSync, linkSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes, randomInt } from 'node:crypto';
import { dirname, join } from 'node:path';
import { constantTimeEqual, usernamePattern, validPasswordHash } from './auth.ts';

/**
 * The dashboard account created in the browser, stored on the worker in DATA_DIR.
 * The file holds the username, the scrypt hash and the session secret, never the
 * password, and is written 0600. Environment variables override it (see auth.ts).
 */
export type StoredAccount = { username: string; passwordHash: string; sessionSecret: string };
export type AccountFile =
  | { status: 'missing' }
  | { status: 'invalid'; reason: string }
  | { status: 'ok'; account: StoredAccount };

export const accountFileName = 'dashboard-account.json';

export function accountPath(dataDir: string) {
  return join(dataDir, accountFileName);
}

export function newSessionSecret() {
  return randomBytes(32).toString('base64url');
}

export function loadAccount(path: string): AccountFile {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', reason: `${path} cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).` };
  }
  let value: Partial<StoredAccount> & { version?: number };
  try {
    value = JSON.parse(text);
  } catch {
    return { status: 'invalid', reason: `${path} is not valid JSON. Fix or delete it, then restart to set the account up again.` };
  }
  if (value.version !== 1 || typeof value.username !== 'string' || !usernamePattern.test(value.username) ||
    typeof value.passwordHash !== 'string' || !validPasswordHash(value.passwordHash) ||
    typeof value.sessionSecret !== 'string' || Buffer.from(value.sessionSecret, 'base64url').length < 32) {
    return { status: 'invalid', reason: `${path} is incomplete or damaged. Fix or delete it, then restart to set the account up again.` };
  }
  // Tighten a file someone loosened by hand; it holds the session secret.
  if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
  return { status: 'ok', account: { username: value.username, passwordHash: value.passwordHash, sessionSecret: value.sessionSecret } };
}

function serialize(account: StoredAccount) {
  return JSON.stringify({ version: 1, ...account, updatedAt: new Date().toISOString() }, null, 2) + '\n';
}

function writeTemp(path: string, account: StoredAccount) {
  const temp = join(dirname(path), `.${accountFileName}.${randomBytes(6).toString('hex')}.tmp`);
  writeFileSync(temp, serialize(account), { mode: 0o600, flag: 'wx' });
  return temp;
}

/** Creates the account only if none exists; returns false when one already does. */
export function createAccount(path: string, account: StoredAccount) {
  const temp = writeTemp(path, account);
  try {
    // link() fails with EEXIST when the file is there: two setups cannot both win.
    linkSync(temp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    unlinkSync(temp);
  }
}

/** Replaces the account atomically (change password). */
export function replaceAccount(path: string, account: StoredAccount) {
  renameSync(writeTemp(path, account), path);
}

const codeAlphabet = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

/**
 * The one-time code that proves the person creating the account can read the
 * worker's log. It lives only in this process's memory, is printed to the log
 * and is never sent over the network. One successful setup consumes it; unused,
 * it expires after an hour, and the next start prints a new one.
 */
export class SetupCode {
  readonly #code: string;
  readonly expiresAt: number;
  #used = false;
  constructor(now = Date.now(), lifetimeMs = 60 * 60_000) {
    this.#code = Array.from({ length: 12 }, () => codeAlphabet[randomInt(codeAlphabet.length)]).join('');
    this.expiresAt = now + lifetimeMs;
  }
  /** For the worker log only. */
  display() {
    return this.#code.match(/.{4}/g)!.join('-');
  }
  usable(now = Date.now()) {
    return !this.#used && now < this.expiresAt;
  }
  matches(input: string, now = Date.now()) {
    const normalized = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
    return this.usable(now) && constantTimeEqual(normalized, this.#code);
  }
  consume() {
    this.#used = true;
  }
}

import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { AccountFile } from './account-store.ts';

/**
 * Dashboard sign-in, built into the worker: one account whose password is stored
 * as an scrypt hash, and a stateless session cookie signed with HMAC-SHA256.
 * No library and no extra service; the webhook and the badge never pass here.
 */

export type AuthMode =
  /**
   * Sign-in is required on every dashboard page and API route. `env` accounts come from
   * DASHBOARD_* variables and cannot be changed in the browser; `file` accounts were
   * created in the browser and live in DATA_DIR.
   */
  | { kind: 'password'; source: 'env' | 'file'; username: string; passwordHash: string; secret: Buffer; sessionMs: number }
  /** No account yet: the dashboard shows only the setup page, which needs the one-time code from the log. */
  | { kind: 'setup'; sessionMs: number }
  /** Demo mode on loopback: no account needed, as before. */
  | { kind: 'open' }
  /** `DASHBOARD_AUTH=external`: an authenticating proxy in front of the worker is trusted. */
  | { kind: 'external' }
  /** Exposed, or half-configured, without a working sign-in: every dashboard route is refused. */
  | { kind: 'closed'; reason: string };

// OWASP Password Storage Cheat Sheet minimum for scrypt: N=2^17, r=8, p=1 (about 128 MiB).
const defaultCost = { logN: 17, r: 8, p: 1 };
const keyLength = 32;
const hashPattern = /^scrypt:(\d{1,2}):(\d{1,2}):(\d{1,2}):([\w-]{16,}):([\w-]{40,})$/;
export const usernamePattern = /^[\w.@+-]{1,64}$/;
export const usernameRule = 'Use 1 to 64 letters, digits or . _ @ + -.';

function derive(password: string, salt: Buffer, logN: number, r: number, p: number) {
  const options: ScryptOptions = { N: 2 ** logN, r, p, maxmem: 2 ** logN * r * 256 };
  return new Promise<Buffer>((resolveKey, reject) => {
    scrypt(password.normalize('NFC'), salt, keyLength, options, (error, key) => error ? reject(error) : resolveKey(key));
  });
}

/** Owner requirement: a dashboard password has at least 8 characters. */
export const minPasswordLength = 8;
export const maxPasswordLength = 1024;

export class PasswordPolicyError extends Error {}

/** Counts characters (code points), not UTF-16 units, so "ééééééé" is 7, not 14. */
export function passwordProblem(password: string) {
  const length = [...password.normalize('NFC')].length;
  if (length < minPasswordLength) return `The password must be at least ${minPasswordLength} characters.`;
  if (password.length > maxPasswordLength) return `The password must be at most ${maxPasswordLength} characters.`;
  return undefined;
}

/**
 * `scrypt:<log2 N>:<r>:<p>:<salt>:<key>` with base64url parts. It contains no `$`,
 * so Docker Compose `env_file` interpolation cannot mangle it. This is the only way a
 * password is set, so the length rule is enforced here.
 */
export async function hashPassword(password: string, cost = defaultCost) {
  const problem = passwordProblem(password);
  if (problem) throw new PasswordPolicyError(problem);
  const salt = randomBytes(16);
  const key = await derive(password, salt, cost.logN, cost.r, cost.p);
  return `scrypt:${cost.logN}:${cost.r}:${cost.p}:${salt.toString('base64url')}:${key.toString('base64url')}`;
}

export function validPasswordHash(stored: string) {
  const match = hashPattern.exec(stored);
  if (!match) return false;
  const [logN, r, p] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return logN >= 14 && logN <= 20 && r >= 1 && r <= 16 && p >= 1 && p <= 4 &&
    Buffer.from(match[5], 'base64url').length === keyLength;
}

export async function verifyPassword(password: string, stored: string) {
  // No stored password can be shorter than the minimum, so a short one is refused without paying for scrypt.
  if (!validPasswordHash(stored) || passwordProblem(password)) return false;
  const [, logN, r, p, salt, key] = hashPattern.exec(stored)!;
  const expected = Buffer.from(key, 'base64url');
  const actual = await derive(password, Buffer.from(salt, 'base64url'), Number(logN), Number(r), Number(p));
  return timingSafeEqual(actual, expected);
}

/**
 * Decides the mode from the environment and the account file in DATA_DIR. Anything
 * ambiguous fails closed. Order: `DASHBOARD_AUTH=external`, then the DASHBOARD_*
 * variables (an override for setups that already use them), then demo on loopback
 * (open), then the account file, and with no account the setup page.
 */
export function authFromEnv(
  env: Record<string, string | undefined>,
  options: { demo?: boolean; stored?: AccountFile } = {},
): AuthMode {
  const choice = env.DASHBOARD_AUTH?.trim().toLowerCase() || undefined;
  const username = env.DASHBOARD_USERNAME?.trim() || undefined;
  const passwordHash = env.DASHBOARD_PASSWORD_HASH?.trim() || undefined;
  const secret = env.DASHBOARD_SESSION_SECRET ?? '';
  const exposed = Boolean(env.DASHBOARD_ALLOWED_HOSTS?.trim()) || env.DASHBOARD_HTTPS_PROXY === 'true' || Boolean(env.PUBLIC_URL?.trim());
  const stored = options.stored ?? { status: 'missing' };

  if (choice === 'external') return { kind: 'external' };
  if (choice !== undefined && choice !== 'password') {
    return { kind: 'closed', reason: 'DASHBOARD_AUTH must be "password" or "external".' };
  }
  const hours = env.DASHBOARD_SESSION_HOURS === undefined ? 12 : Number(env.DASHBOARD_SESSION_HOURS);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 720) return { kind: 'closed', reason: 'DASHBOARD_SESSION_HOURS must be a number of hours between 0 and 720.' };
  const sessionMs = Math.round(hours * 3_600_000);

  if (username || passwordHash || secret) {
    if (!username || !usernamePattern.test(username)) return { kind: 'closed', reason: 'DASHBOARD_USERNAME is missing or has characters other than letters, digits and . _ @ + -.' };
    if (!passwordHash || !validPasswordHash(passwordHash)) return { kind: 'closed', reason: 'DASHBOARD_PASSWORD_HASH is missing or not a hash from `npm run dashboard:password`.' };
    if (secret.length < 32) return { kind: 'closed', reason: 'DASHBOARD_SESSION_SECRET must be at least 32 characters (openssl rand -hex 32).' };
    return { kind: 'password', source: 'env', username, passwordHash, secret: Buffer.from(secret), sessionMs };
  }
  // The demo stays credential-free on loopback; exposed, or asked to, it uses accounts like a live worker.
  if (options.demo && choice !== 'password' && !exposed) return { kind: 'open' };
  if (stored.status === 'invalid') return { kind: 'closed', reason: stored.reason };
  if (stored.status === 'ok') {
    const { account } = stored;
    return { kind: 'password', source: 'file', username: account.username, passwordHash: account.passwordHash, secret: Buffer.from(account.sessionSecret, 'base64url'), sessionMs };
  }
  return { kind: 'setup', sessionMs };
}

export type PasswordMode = Extract<AuthMode, { kind: 'password' }>;

/**
 * Binds a session to the account and its current password: changing either
 * the username or the hash signs every existing session out.
 */
function accountTag(mode: PasswordMode) {
  return createHash('sha256').update(mode.username + '\0' + mode.passwordHash).digest('base64url').slice(0, 16);
}

function mac(mode: PasswordMode, body: string) {
  return createHmac('sha256', mode.secret).update('open-greptile-session\0' + body).digest('base64url');
}

/** `v1.<expires ms>.<nonce>.<account tag>.<mac>` */
export function issueSession(mode: PasswordMode, now = Date.now()) {
  const body = `v1.${now + mode.sessionMs}.${randomBytes(16).toString('base64url')}.${accountTag(mode)}`;
  return `${body}.${mac(mode, body)}`;
}

export function readSession(mode: PasswordMode, token: string | undefined, now = Date.now()) {
  if (!token || token.length > 256) return undefined;
  const parts = token.split('.');
  if (parts.length !== 5 || parts[0] !== 'v1') return undefined;
  const body = parts.slice(0, 4).join('.');
  const given = Buffer.from(parts[4]);
  const expected = Buffer.from(mac(mode, body));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
  const expires = Number(parts[1]);
  if (!Number.isSafeInteger(expires) || expires <= now || parts[3] !== accountTag(mode)) return undefined;
  return { nonce: parts[2], expires };
}

/** Sessions signed out before they expire. Kept in memory; a restart forgets it. */
export class RevokedSessions {
  #revoked = new Map<string, number>();
  revoke(nonce: string, expires: number, now = Date.now()) {
    for (const [key, until] of this.#revoked) if (until <= now) this.#revoked.delete(key);
    this.#revoked.set(nonce, expires);
  }
  has(nonce: string) { return this.#revoked.has(nonce); }
}

/**
 * A worker-wide limit on sign-in attempts. Behind a tunnel every request comes
 * from loopback, so a per-address limit would be meaningless; the window is global.
 */
export class LoginLimiter {
  #failures: number[] = [];
  #busy = false;
  readonly maxFailures: number;
  readonly windowMs: number;
  constructor(maxFailures = 10, windowMs = 15 * 60_000) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
  }
  retryAfterMs(now = Date.now()) {
    this.#failures = this.#failures.filter((at) => now - at < this.windowMs);
    return this.#failures.length >= this.maxFailures ? this.windowMs - (now - this.#failures[0]) : 0;
  }
  fail(now = Date.now()) { this.#failures.push(now); }
  succeed() { this.#failures = []; }
  /** One scrypt at a time: each costs about 128 MiB, so parallel attempts must not pile up. */
  tryAcquire() {
    if (this.#busy) return false;
    this.#busy = true;
    return true;
  }
  release() { this.#busy = false; }
}

export function sessionCookieName(secure: boolean) {
  return secure ? '__Host-og_session' : 'og_session';
}

export function readCookie(header: string | undefined, name: string) {
  for (const part of (header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return undefined;
}

export function sessionCookie(name: string, value: string, maxAgeSeconds: number, secure: boolean) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? '; Secure' : ''}`;
}

/** Only a same-origin path survives as the post-sign-in destination. */
export function safeNext(value: string | null | undefined) {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\') || value.length > 2000) return '/';
  if (/[\u0000-\u001f]/.test(value) || value.startsWith('/login') || value.startsWith('/logout')) return '/';
  return value;
}

export function constantTimeEqual(a: string, b: string) {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right) && a === b;
}

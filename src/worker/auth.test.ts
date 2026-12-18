import { describe, expect, it } from 'vitest';
import {
  authFromEnv, hashPassword, issueSession, LoginLimiter, minPasswordLength, PasswordPolicyError, passwordProblem, readCookie,
  readSession, RevokedSessions, safeNext, validPasswordHash, verifyPassword,
} from './auth.ts';

// A cheaper cost than production (2^17) so the suite stays fast; the format is the same.
const fast = { logN: 14, r: 8, p: 1 };
const secret = 'a'.repeat(64);

async function passwordMode(env: Record<string, string> = {}) {
  const mode = authFromEnv({
    DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD_HASH: await hashPassword('correct horse', fast), DASHBOARD_SESSION_SECRET: secret, ...env,
  });
  if (mode.kind !== 'password') throw new Error(`expected password mode, got ${mode.kind}`);
  return mode;
}

describe('password policy', () => {
  it('requires at least 8 characters when a password is set', async () => {
    expect(minPasswordLength).toBe(8);
    await expect(hashPassword('1234567', fast)).rejects.toBeInstanceOf(PasswordPolicyError);
    await expect(hashPassword('', fast)).rejects.toThrow('at least 8 characters');
    // Seven characters that are fourteen UTF-16 units are still seven characters.
    await expect(hashPassword('😀😀😀😀😀😀😀', fast)).rejects.toBeInstanceOf(PasswordPolicyError);
    expect(validPasswordHash(await hashPassword('12345678', fast))).toBe(true);
  });

  it('rejects passwords over the maximum', () => {
    expect(passwordProblem('x'.repeat(1025))).toMatch(/at most/);
    expect(passwordProblem('x'.repeat(8))).toBeUndefined();
  });

  it('refuses the short password generator path in a subprocess too', async () => {
    const { spawnSync } = await import('node:child_process');
    const result = spawnSync(process.execPath, ['--experimental-strip-types', 'src/worker/dashboard-password.ts'], { input: 'short', encoding: 'utf8' });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('at least 8 characters');
  });
});

describe('password hashes', () => {
  it('verifies the right password and nothing else', async () => {
    const stored = await hashPassword('correct horse', fast);
    expect(stored).not.toContain('correct');
    expect(stored).not.toContain('$');
    await expect(verifyPassword('correct horse', stored)).resolves.toBe(true);
    await expect(verifyPassword('correct horsf', stored)).resolves.toBe(false);
    await expect(verifyPassword('short', stored)).resolves.toBe(false);
  });

  it('uses a fresh salt every time', async () => {
    expect(await hashPassword('correct horse', fast)).not.toBe(await hashPassword('correct horse', fast));
  });

  it('rejects malformed and too-cheap hashes', () => {
    expect(validPasswordHash('plaintext-password')).toBe(false);
    expect(validPasswordHash('scrypt:10:8:1:AAAAAAAAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).toBe(false);
  });
});

describe('authFromEnv', () => {
  it('asks for first-run setup when a live worker has no account', () => {
    expect(authFromEnv({}).kind).toBe('setup');
    expect(authFromEnv({}, { stored: { status: 'missing' } }).kind).toBe('setup');
  });

  it('keeps the demo open on loopback, but not when it is exposed or asked for accounts', () => {
    expect(authFromEnv({}, { demo: true })).toEqual({ kind: 'open' });
    expect(authFromEnv({ DASHBOARD_ALLOWED_HOSTS: 'dash.example.com' }, { demo: true }).kind).toBe('setup');
    expect(authFromEnv({ DASHBOARD_HTTPS_PROXY: 'true' }, { demo: true }).kind).toBe('setup');
    expect(authFromEnv({ PUBLIC_URL: 'https://reviews.example.com' }, { demo: true }).kind).toBe('setup');
    expect(authFromEnv({ DASHBOARD_AUTH: 'password' }, { demo: true }).kind).toBe('setup');
  });

  it('uses the account file, and fails closed when it is damaged', async () => {
    const account = { username: 'owner', passwordHash: await hashPassword('correct horse', fast), sessionSecret: 'k'.repeat(43) };
    const mode = authFromEnv({}, { stored: { status: 'ok', account } });
    expect(mode.kind === 'password' && mode.source).toBe('file');
    expect(authFromEnv({}, { stored: { status: 'invalid', reason: 'broken' } })).toEqual({ kind: 'closed', reason: 'broken' });
  });

  it('lets the DASHBOARD_* variables override the account file', async () => {
    const account = { username: 'file-user', passwordHash: await hashPassword('correct horse', fast), sessionSecret: 'k'.repeat(43) };
    const env = { DASHBOARD_USERNAME: 'env-user', DASHBOARD_PASSWORD_HASH: await hashPassword('correct horse', fast), DASHBOARD_SESSION_SECRET: secret };
    const mode = authFromEnv(env, { stored: { status: 'ok', account } });
    expect(mode.kind === 'password' && [mode.source, mode.username]).toEqual(['env', 'env-user']);
  });

  it('fails closed when sign-in is only half configured', async () => {
    expect(authFromEnv({ DASHBOARD_USERNAME: 'owner' }).kind).toBe('closed');
    expect(authFromEnv({ DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD_HASH: 'hunter22', DASHBOARD_SESSION_SECRET: secret }).kind).toBe('closed');
    const hash = await hashPassword('correct horse', fast);
    expect(authFromEnv({ DASHBOARD_USERNAME: 'owner', DASHBOARD_PASSWORD_HASH: hash, DASHBOARD_SESSION_SECRET: 'short' }).kind).toBe('closed');
    expect(authFromEnv({ DASHBOARD_AUTH: 'nonsense' }).kind).toBe('closed');
  });

  it('honours the explicit external opt-out', () => {
    expect(authFromEnv({ DASHBOARD_AUTH: 'external', DASHBOARD_ALLOWED_HOSTS: 'dash.example.com' })).toEqual({ kind: 'external' });
  });

  it('enables sign-in when all three variables are valid', async () => {
    const mode = await passwordMode({ DASHBOARD_SESSION_HOURS: '2' });
    expect(mode.sessionMs).toBe(2 * 3_600_000);
  });
});

describe('sessions', () => {
  it('accepts its own token until it expires', async () => {
    const mode = await passwordMode();
    const now = 1_000_000;
    const token = issueSession(mode, now);
    expect(readSession(mode, token, now + 1000)).toBeDefined();
    expect(readSession(mode, token, now + mode.sessionMs)).toBeUndefined();
  });

  it('rejects a tampered token, another secret and a changed password', async () => {
    const mode = await passwordMode();
    const token = issueSession(mode);
    const parts = token.split('.');
    parts[1] = String(Number(parts[1]) + 3_600_000);
    expect(readSession(mode, parts.join('.'))).toBeUndefined();
    expect(readSession(mode, token.slice(0, -2) + 'xx')).toBeUndefined();
    expect(readSession({ ...mode, secret: Buffer.from('b'.repeat(64)) }, token)).toBeUndefined();
    expect(readSession(await passwordMode(), token)).toBeUndefined();
    expect(readSession(mode, undefined)).toBeUndefined();
    expect(readSession(mode, 'garbage')).toBeUndefined();
  });

  it('remembers signed-out sessions', () => {
    const revoked = new RevokedSessions();
    revoked.revoke('n1', 2000, 1000);
    expect(revoked.has('n1')).toBe(true);
    revoked.revoke('n2', 5000, 3000);
    expect(revoked.has('n1')).toBe(false);
  });
});

describe('helpers', () => {
  it('keeps only same-origin paths as the sign-in destination', () => {
    expect(safeNext('/?review=abc&tab=chat')).toBe('/?review=abc&tab=chat');
    expect(safeNext('//evil.example')).toBe('/');
    expect(safeNext('/\\evil.example')).toBe('/');
    expect(safeNext('https://evil.example')).toBe('/');
    expect(safeNext('/login')).toBe('/');
    expect(safeNext(null)).toBe('/');
  });

  it('reads one cookie by exact name', () => {
    expect(readCookie('a=1; og_session=abc.def; b=2', 'og_session')).toBe('abc.def');
    expect(readCookie('xog_session=1', 'og_session')).toBeUndefined();
  });

  it('pauses sign-in after ten failures in the window', () => {
    const limiter = new LoginLimiter(10, 60_000);
    for (let index = 0; index < 9; index++) limiter.fail(1000);
    expect(limiter.retryAfterMs(1000)).toBe(0);
    limiter.fail(1000);
    expect(limiter.retryAfterMs(2000)).toBe(59_000);
    expect(limiter.retryAfterMs(61_000)).toBe(0);
    expect(limiter.tryAcquire()).toBe(true);
    expect(limiter.tryAcquire()).toBe(false);
    limiter.release();
    expect(limiter.tryAcquire()).toBe(true);
  });
});

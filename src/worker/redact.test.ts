// Diagnostics name the failing stage and the provider's message, and never a
// secret. Everything the worker logs or stores about a failure goes through
// `redact` first.
import { describe, expect, it } from 'vitest';
import { errorDetail, redact } from './redact.ts';

const env = {
  WORKER_TOKEN: 'worker-token-value-that-is-long',
  GITHUB_WEBHOOK_SECRET: 'webhook-secret-value-that-is-long',
  OPENAI_API_KEY: 'sk-openai-value-that-is-long',
  ANTHROPIC_API_KEY: 'sk-ant-value-that-is-long',
};

describe('redaction', () => {
  it('strips every configured secret value', () => {
    const text = redact(
      `token=${env.WORKER_TOKEN} secret=${env.GITHUB_WEBHOOK_SECRET} key=${env.OPENAI_API_KEY}`,
      env,
    );
    expect(text).not.toContain(env.WORKER_TOKEN);
    expect(text).not.toContain(env.GITHUB_WEBHOOK_SECRET);
    expect(text).not.toContain(env.OPENAI_API_KEY);
    expect(text).toContain('[redacted WORKER_TOKEN]');
  });

  it('strips a GitHub token, a git credential and a bearer header it was not given', () => {
    const text = redact(
      'ghs_abcdefghijklmnopqrstuvwxyz012345 x-access-token:eyJhbGciOiJIUzI1NiJ9@github.com Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
      {},
    );
    expect(text).not.toContain('ghs_abcdefghijklmnopqrstuvwxyz012345');
    expect(text).not.toContain('eyJhbGciOiJIUzI1NiJ9@');
    expect(text).not.toContain('Bearer abcdefghijklmnopqrstuvwxyz');
  });

  it('strips a PEM private key', () => {
    const text = redact('before\n-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\nafter', {});
    expect(text).toContain('[redacted private key]');
    expect(text).not.toContain('abc');
  });

  it('leaves a short value alone, so a two-character "secret" does not redact prose', () => {
    expect(redact('the app is installed', { WORKER_TOKEN: 'is' })).toBe('the app is installed');
  });

  it('keeps one line and bounds the length', () => {
    const text = redact('line one\n\nline two\n' + 'x'.repeat(5_000), {}, 120);
    expect(text.startsWith('line one line two ')).toBe(true);
    expect(text.endsWith('…')).toBe(true);
    expect(text.length).toBe(120);
  });

  it('reads the status out of a thrown HTTP error', () => {
    const error = Object.assign(new Error('A JSON web token could not be decoded'), { status: 401 });
    expect(errorDetail(error)).toBe('HTTP 401: A JSON web token could not be decoded');
    expect(errorDetail('plain')).toBe('plain');
    expect(errorDetail({ code: 'ENOENT' })).toBe('{"code":"ENOENT"}');
  });
});

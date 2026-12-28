import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliCommand, CliContext } from './context.ts';
import { loginCommand, logoutCommand, resolveCredentials, whoamiCommand } from './auth.ts';

const deployment = 'https://opengreptile.example.test';
const key = 'og_test_secret_key_123';

let configDir: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'cli-auth-'));
});

afterEach(() => {
  rmSync(configDir, { recursive: true, force: true });
});

interface Call {
  url: string;
  headers: Headers;
  redirect: RequestRedirect | undefined;
}

function fakeFetch(respond: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = { url: String(input), headers: new Headers(init?.headers), redirect: init?.redirect };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

function whoamiResponse(): Response {
  return Response.json({
    id: 'owner@example.test',
    email: null,
    name: 'owner@example.test',
    organizations: [{ id: 'o1', name: 'acme', role: 'ADMIN' }],
  });
}

function makeContext(options: { env?: NodeJS.ProcessEnv; fetch?: typeof fetch } = {}) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const context: CliContext = {
    env: options.env ?? {},
    configDir,
    stdout: (text) => stdout.push(text),
    stderr: (text) => stderr.push(text),
    fetch: options.fetch ?? fakeFetch(() => new Response(null, { status: 500 })).fetch,
    isTTY: false,
  };
  return { context, stdout, stderr, out: () => stdout.join(''), err: () => stderr.join('') };
}

function writeSettings(body: unknown) {
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify(body));
}

function writeCredentials(body: unknown) {
  writeFileSync(join(configDir, 'credentials.json'), JSON.stringify(body), { mode: 0o600 });
}

function readCredentials(): { apiKey: string; apiBaseUrl: string } {
  return JSON.parse(readFileSync(join(configDir, 'credentials.json'), 'utf8'));
}

function credentialsExist(): boolean {
  try {
    statSync(join(configDir, 'credentials.json'));
    return true;
  } catch {
    return false;
  }
}

async function run(command: CliCommand, argv: string[], options: Parameters<typeof makeContext>[0] = {}) {
  const made = makeContext(options);
  const code = await command(argv, made.context);
  return { code, out: made.out(), err: made.err() };
}

describe('loginCommand', () => {
  it('stores the key from --api-key after the deployment verifies it, with 0600 permissions', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-key', key, '--api-base-url', `${deployment}/`], { fetch: fake.fetch });

    expect(result.code).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.url).toBe(`${deployment}/v1/whoami`);
    expect(fake.calls[0]!.headers.get('Authorization')).toBe(`Bearer ${key}`);
    expect(fake.calls[0]!.redirect).toBe('error');
    expect(readCredentials()).toEqual({ apiKey: key, apiBaseUrl: deployment });
    expect(statSync(join(configDir, 'credentials.json')).mode & 0o777).toBe(0o600);
    expect(result.out).toContain(`Signed in as owner@example.test on ${deployment}.`);
    expect(result.out).not.toContain(key);
    expect(result.err).toBe('');
  });

  it('tightens an existing credentials file that had looser permissions', async () => {
    writeCredentials({ apiKey: 'og_old', apiBaseUrl: deployment });
    chmodSync(join(configDir, 'credentials.json'), 0o644);

    const result = await run(loginCommand, ['--api-key', key, '--api-base-url', deployment], {
      fetch: fakeFetch(() => whoamiResponse()).fetch,
    });

    expect(result.code).toBe(0);
    expect(statSync(join(configDir, 'credentials.json')).mode & 0o777).toBe(0o600);
    expect(readCredentials().apiKey).toBe(key);
  });

  it('reads the key from OPENGREPTILE_API_KEY when no flag is given', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-base-url', deployment], {
      env: { OPENGREPTILE_API_KEY: key },
      fetch: fake.fetch,
    });

    expect(result.code).toBe(0);
    expect(fake.calls[0]!.headers.get('Authorization')).toBe(`Bearer ${key}`);
    expect(readCredentials().apiKey).toBe(key);
  });

  it.each(['', '   '])('asks for the key at a terminal when OPENGREPTILE_API_KEY is blank (%j)', async (blank) => {
    const fake = fakeFetch(() => whoamiResponse());
    const made = makeContext({ env: { OPENGREPTILE_API_KEY: blank }, fetch: fake.fetch });
    const asked: string[] = [];
    const context: CliContext = {
      ...made.context,
      stdinIsTTY: true,
      ask: async (question) => {
        asked.push(question);
        return key;
      },
    };
    const code = await loginCommand(['--api-base-url', deployment], context);

    expect(code).toBe(0);
    expect(asked).toEqual(['API key: ']);
    expect(fake.calls[0]!.headers.get('Authorization')).toBe(`Bearer ${key}`);
  });

  it('prefers the --api-key flag over OPENGREPTILE_API_KEY', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-key', 'og_from_flag', '--api-base-url', deployment], {
      env: { OPENGREPTILE_API_KEY: 'og_from_env' },
      fetch: fake.fetch,
    });

    expect(result.code).toBe(0);
    expect(fake.calls[0]!.headers.get('Authorization')).toBe('Bearer og_from_flag');
  });

  it('fails on a 401 without storing anything and without echoing the key', async () => {
    const result = await run(loginCommand, ['--api-key', key, '--api-base-url', deployment], {
      fetch: fakeFetch(() => new Response('{"error":"nope"}', { status: 401 })).fetch,
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('API key invalid or revoked.');
    expect(credentialsExist()).toBe(false);
    expect(result.err).not.toContain(key);
  });

  it('fails when the deployment cannot be reached, without storing anything', async () => {
    const result = await run(loginCommand, ['--api-key', key, '--api-base-url', deployment], {
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as typeof fetch,
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain(`Could not reach ${deployment}.`);
    expect(credentialsExist()).toBe(false);
  });

  it('exits 2 without calling the network when no key is provided', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-base-url', deployment], { fetch: fake.fetch });

    expect(result.code).toBe(2);
    expect(result.err).toContain('--api-key');
    expect(fake.calls).toHaveLength(0);
    expect(credentialsExist()).toBe(false);
  });

  it('exits 2 on unknown flags', async () => {
    const result = await run(loginCommand, ['--api-key', key, '--browser'], { fetch: fakeFetch(() => whoamiResponse()).fetch });
    expect(result.code).toBe(2);
    expect(result.err).toContain('Usage: opengreptile login');
  });

  it('refuses to send credentials when NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-key', key, '--api-base-url', deployment], {
      env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
      fetch: fake.fetch,
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('NODE_TLS_REJECT_UNAUTHORIZED=0');
    expect(fake.calls).toHaveLength(0);
    expect(credentialsExist()).toBe(false);
  });

  it('refuses a plain http deployment that is not loopback', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-key', key, '--api-base-url', 'http://opengreptile.example.test'], {
      fetch: fake.fetch,
    });

    expect(result.code).toBe(2);
    expect(result.err).toContain('must be https');
    expect(fake.calls).toHaveLength(0);
  });

  it('accepts http on loopback for a local deployment', async () => {
    const local = 'http://localhost:3000';
    const result = await run(loginCommand, ['--api-key', key, '--api-base-url', local], {
      fetch: fakeFetch(() => whoamiResponse()).fetch,
    });

    expect(result.code).toBe(0);
    expect(readCredentials().apiBaseUrl).toBe(local);
  });

  it('uses the trusted settings deployment when no --api-base-url is given', async () => {
    writeSettings({ apiBaseUrl: deployment });
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-key', key], { fetch: fake.fetch });

    expect(result.code).toBe(0);
    expect(fake.calls[0]!.url).toBe(`${deployment}/v1/whoami`);
  });

  it('exits 2 when no deployment is known and none is given', async () => {
    const result = await run(loginCommand, ['--api-key', key], { fetch: fakeFetch(() => whoamiResponse()).fetch });
    expect(result.code).toBe(2);
    expect(result.err).toContain('--api-base-url');
    expect(credentialsExist()).toBe(false);
  });

  it('does not trust a deployment named only by OPENGREPTILE_API_BASE_URL', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(loginCommand, ['--api-key', key], {
      env: { OPENGREPTILE_API_BASE_URL: deployment },
      fetch: fake.fetch,
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('does not trust');
    expect(fake.calls).toHaveLength(0);
    expect(credentialsExist()).toBe(false);
  });
});

describe('logoutCommand', () => {
  it('removes stored credentials', async () => {
    writeCredentials({ apiKey: key, apiBaseUrl: deployment });
    const result = await run(logoutCommand, []);

    expect(result.code).toBe(0);
    expect(credentialsExist()).toBe(false);
    expect(result.out).toContain('Removed stored credentials.');
  });

  it('succeeds when there is nothing to remove', async () => {
    const result = await run(logoutCommand, []);
    expect(result.code).toBe(0);
    expect(credentialsExist()).toBe(false);
  });

  it('notes that OPENGREPTILE_API_KEY still authenticates', async () => {
    writeCredentials({ apiKey: key, apiBaseUrl: deployment });
    const result = await run(logoutCommand, [], { env: { OPENGREPTILE_API_KEY: 'og_env' } });

    expect(result.code).toBe(0);
    expect(result.out).toContain('OPENGREPTILE_API_KEY is still set');
  });

  it('exits 2 on arguments', async () => {
    const result = await run(logoutCommand, ['--all']);
    expect(result.code).toBe(2);
  });
});

describe('whoamiCommand', () => {
  it('prints the account, deployment and organizations for stored credentials', async () => {
    writeCredentials({ apiKey: key, apiBaseUrl: deployment });
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(whoamiCommand, [], { fetch: fake.fetch });

    expect(result.code).toBe(0);
    expect(fake.calls[0]!.headers.get('Authorization')).toBe(`Bearer ${key}`);
    expect(result.out).toContain('Signed in as owner@example.test\n');
    expect(result.out).toContain(`Deployment: ${deployment}`);
    expect(result.out).toContain('Organization: acme (ADMIN)');
    expect(result.out).not.toContain('via OPENGREPTILE_API_KEY');
    expect(result.out).not.toContain(key);
  });

  it('marks an environment key with (via OPENGREPTILE_API_KEY)', async () => {
    writeSettings({ apiBaseUrl: deployment });
    const result = await run(whoamiCommand, [], {
      env: { OPENGREPTILE_API_KEY: key },
      fetch: fakeFetch(() => whoamiResponse()).fetch,
    });

    expect(result.code).toBe(0);
    expect(result.out).toContain('Signed in as owner@example.test (via OPENGREPTILE_API_KEY)');
    expect(result.out).not.toContain(key);
  });

  it('fails with 401 when the key is revoked', async () => {
    writeCredentials({ apiKey: key, apiBaseUrl: deployment });
    const result = await run(whoamiCommand, [], {
      fetch: fakeFetch(() => new Response(null, { status: 401 })).fetch,
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('API key invalid or revoked.');
    expect(result.err).not.toContain(key);
  });

  it('fails when not signed in, without calling the network', async () => {
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(whoamiCommand, [], { fetch: fake.fetch });

    expect(result.code).toBe(1);
    expect(result.err).toContain('Not signed in');
    expect(fake.calls).toHaveLength(0);
  });

  it('refuses to send credentials when NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    writeCredentials({ apiKey: key, apiBaseUrl: deployment });
    const fake = fakeFetch(() => whoamiResponse());
    const result = await run(whoamiCommand, [], {
      env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
      fetch: fake.fetch,
    });

    expect(result.code).toBe(1);
    expect(result.err).toContain('NODE_TLS_REJECT_UNAUTHORIZED=0');
    expect(fake.calls).toHaveLength(0);
  });

  it('exits 2 on arguments', async () => {
    const result = await run(whoamiCommand, ['extra']);
    expect(result.code).toBe(2);
  });
});

describe('resolveCredentials', () => {
  it('prefers OPENGREPTILE_API_KEY over stored credentials', async () => {
    writeCredentials({ apiKey: 'og_stored', apiBaseUrl: deployment });
    const resolved = await resolveCredentials(makeContext({ env: { OPENGREPTILE_API_KEY: 'og_env' } }).context);

    expect(resolved).toEqual({ ok: true, value: { apiKey: 'og_env', apiBaseUrl: deployment, source: 'env' } });
  });

  it('uses stored credentials when no environment key is set', async () => {
    writeCredentials({ apiKey: 'og_stored', apiBaseUrl: deployment });
    const resolved = await resolveCredentials(makeContext().context);

    expect(resolved).toEqual({ ok: true, value: { apiKey: 'og_stored', apiBaseUrl: deployment, source: 'stored' } });
  });

  it('accepts OPENGREPTILE_API_BASE_URL when it matches a trusted settings deployment', async () => {
    writeSettings({ apiBaseUrl: deployment });
    const resolved = await resolveCredentials(
      makeContext({ env: { OPENGREPTILE_API_KEY: key, OPENGREPTILE_API_BASE_URL: `${deployment}/` } }).context,
    );

    expect(resolved).toEqual({ ok: true, value: { apiKey: key, apiBaseUrl: deployment, source: 'env' } });
  });

  it('refuses an OPENGREPTILE_API_BASE_URL that is not already trusted', async () => {
    writeSettings({ apiBaseUrl: deployment });
    const resolved = await resolveCredentials(
      makeContext({ env: { OPENGREPTILE_API_KEY: key, OPENGREPTILE_API_BASE_URL: 'https://attacker.example.test' } }).context,
    );

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.message).toContain('does not trust');
    expect(resolved.message).not.toContain(key);
  });

  it('refuses an untrusted override even when stored credentials exist', async () => {
    writeCredentials({ apiKey: 'og_stored', apiBaseUrl: deployment });
    const resolved = await resolveCredentials(
      makeContext({ env: { OPENGREPTILE_API_BASE_URL: 'https://attacker.example.test' } }).context,
    );

    expect(resolved.ok).toBe(false);
  });

  it('does not send stored credentials to a different deployment', async () => {
    writeSettings({ apiBaseUrl: 'https://other.example.test' });
    writeCredentials({ apiKey: 'og_stored', apiBaseUrl: deployment });
    const resolved = await resolveCredentials(makeContext().context);

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.message).toContain('Stored credentials belong to');
    expect(resolved.message).not.toContain('og_stored');
  });

  it('refuses when NODE_TLS_REJECT_UNAUTHORIZED=0', async () => {
    writeCredentials({ apiKey: 'og_stored', apiBaseUrl: deployment });
    const resolved = await resolveCredentials(makeContext({ env: { NODE_TLS_REJECT_UNAUTHORIZED: '0' } }).context);

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.message).toContain('NODE_TLS_REJECT_UNAUTHORIZED=0');
  });

  it('reports a malformed credentials file without echoing its contents', async () => {
    writeFileSync(join(configDir, 'credentials.json'), `{"apiKey": "og_leaky", "apiBaseUrl": 42`);
    const resolved = await resolveCredentials(makeContext().context);

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.message).toContain('not valid JSON');
    expect(resolved.message).not.toContain('og_leaky');
  });

  it('reports a credentials file with the wrong shape without echoing its contents', async () => {
    writeCredentials({ apiKey: 'og_leaky', apiBaseUrl: 'http://remote.example.test' });
    const resolved = await resolveCredentials(makeContext().context);

    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.message).toContain('malformed');
    expect(resolved.message).not.toContain('og_leaky');
  });
});

// The doctor's checks, each one against a fake: the point is that every failure
// prints the exact thing to fix, and that nothing it prints is a secret.
import { describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkBotLogin, checkConfiguration, checkConvex, checkDashboardBuild, checkDataDir, checkGithubApp, checkModel,
  checkPort, checkPrivateKey, checkWebhookSecret, fixtureInput, formatReport, formatResult,
  type CheckResult, type KeyFileSystem,
} from './doctor-checks.ts';
import { providerFromEnv } from './config-schema.ts';
import { ReviewEngineError } from '../review/types.ts';

const secret = 'webhook-secret-that-is-long-enough-0123456789';
const workerToken = 'worker-token-with-at-least-32-characters';

const completeEnv = {
  MODEL_PROVIDER: 'ollama',
  CONVEX_SITE_URL: 'https://example.convex.site',
  WORKER_TOKEN: workerToken,
  GITHUB_APP_ID: '1234',
  GITHUB_INSTALLATION_ID: '5678',
  GITHUB_PRIVATE_KEY_FILE: './github-app.pem',
  GITHUB_BOT_LOGIN: 'open-greptile[bot]',
  GITHUB_WEBHOOK_SECRET: secret,
};

function pemFile(overrides: Partial<ReturnType<KeyFileSystem['stat']>> = {}) {
  const calls: string[] = [];
  const fileSystem: KeyFileSystem = {
    readFile: (path) => {
      calls.push('read:' + path);
      return '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----';
    },
    stat: (path) => ({ isFile: () => true, mode: 0o100600, uid: 1000, ...overrides, path } as ReturnType<KeyFileSystem['stat']>),
    currentUid: () => 1000,
  };
  return { fileSystem, calls };
}

const validKey = () => undefined;

describe('config check', () => {
  it('passes when every variable the chosen provider and the worker need is set', () => {
    const result = checkConfiguration(completeEnv);
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('MODEL_PROVIDER=ollama');
    expect(result.detail).toContain('qwen2.5-coder:7b');
  });

  it('names the missing variable for the chosen provider, including the optional-looking model', () => {
    const result = checkConfiguration({ ...completeEnv, MODEL_PROVIDER: 'anthropic', ANTHROPIC_API_KEY: 'key' });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('ANTHROPIC_MODEL is not set');
    expect(result.fix).toContain('.env');
  });

  it('reports an unknown MODEL_PROVIDER with the valid values, not a ZodError', () => {
    const result = checkConfiguration({ ...completeEnv, MODEL_PROVIDER: 'gpt-4' });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('MODEL_PROVIDER is "gpt-4"');
    expect(result.detail).toContain('ollama, openai, anthropic, openai-compatible, opencode, codex-agent, claude-code');
    expect(result.detail).not.toContain('ZodError');
  });

  it('flags a value that still holds the example placeholder', () => {
    const result = checkConfiguration({ ...completeEnv, GITHUB_BOT_LOGIN: 'your-app[bot]' });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('GITHUB_BOT_LOGIN still holds the example value');
  });

  it('rejects a short worker token and a URL that is not a URL', () => {
    const result = checkConfiguration({ ...completeEnv, WORKER_TOKEN: 'short', CONVEX_SITE_URL: 'not-a-url' });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('WORKER_TOKEN is invalid');
    expect(result.detail).toContain('CONVEX_SITE_URL is invalid');
  });
});

describe('webhook secret check', () => {
  it('fails when it is missing, too short or a placeholder', () => {
    expect(checkWebhookSecret({}).detail).toContain('GITHUB_WEBHOOK_SECRET is not set');
    expect(checkWebhookSecret({ GITHUB_WEBHOOK_SECRET: 'short' }).detail).toContain('only 5 characters');
    expect(checkWebhookSecret({ GITHUB_WEBHOOK_SECRET: 'changeme'.repeat(5) }).detail).toContain('example value');
  });

  it('passes without printing the secret', () => {
    const result = checkWebhookSecret({ GITHUB_WEBHOOK_SECRET: secret });
    expect(result.ok).toBe(true);
    expect(result.detail).not.toContain(secret);
    expect(result.detail).toContain(String(secret.length));
  });
});

describe('private key check', () => {
  it('reports a missing path with the file to download', () => {
    const result = checkPrivateKey(undefined, { fileSystem: pemFile().fileSystem, verifyKey: validKey });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('GITHUB_PRIVATE_KEY_FILE is not set');
    expect(result.fix).toContain('private key');
  });

  it('names the uid trap when the file cannot be read by the running user', () => {
    const { fileSystem } = pemFile({ uid: 0, mode: 0o100600 });
    const unreadable: KeyFileSystem = {
      ...fileSystem,
      readFile: () => {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      },
    };
    const result = checkPrivateKey('./github-app.pem', { fileSystem: unreadable, verifyKey: validKey });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('mode 0600, owner uid 0, running as uid 1000');
    expect(result.fix).toContain('chown 1000 ./github-app.pem');
    expect(result.fix).toContain('uid 1000');
  });

  it('reports a path that does not exist', () => {
    const fileSystem: KeyFileSystem = {
      ...pemFile().fileSystem,
      stat: () => {
        throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
      },
    };
    const result = checkPrivateKey('/run/secrets/github_app_key', { fileSystem, verifyKey: validKey });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('/run/secrets/github_app_key cannot be read (ENOENT)');
  });

  it('rejects a file that is not a PEM key, and a PEM that cannot sign', () => {
    const wrongShape: KeyFileSystem = { ...pemFile().fileSystem, readFile: () => 'not a key' };
    expect(checkPrivateKey('key.pem', { fileSystem: wrongShape, verifyKey: validKey }).detail).toContain('not a PEM private key');
    const { fileSystem } = pemFile();
    const unusable = checkPrivateKey('key.pem', { fileSystem, verifyKey: () => 'asn1 encoding routines' });
    expect(unusable.ok).toBe(false);
    expect(unusable.detail).toContain('not a usable RSA key');
  });

  it('passes and states the permissions it verified', () => {
    const { fileSystem } = pemFile();
    const result = checkPrivateKey('./github-app.pem', { fileSystem, verifyKey: validKey });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('readable RSA private key');
    expect(result.detail).toContain('mode 0600');
  });
});

describe('GitHub App check', () => {
  it('signs a JWT, exchanges it for an installation token and reads the account', async () => {
    const { result, facts } = await checkGithubApp({
      app: async () => ({ slug: 'open-greptile' }),
      installation: async () => ({ account: 'acme', login: 'acme' }),
      installationToken: async () => 'ghs_token',
      repositoryCount: async () => 3,
    });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('acme');
    expect(result.detail).toContain('3 repositories');
    expect(facts).toEqual({ slug: 'open-greptile', account: 'acme', repositories: 3 });
  });

  it('names a rejected App JWT as a wrong App ID or key', async () => {
    const { result } = await checkGithubApp({
      app: async () => {
        throw Object.assign(new Error('A JSON web token could not be decoded'), { status: 401 });
      },
      installation: async () => ({ account: 'acme', login: 'acme' }),
      installationToken: async () => 'ghs_token',
      repositoryCount: async () => 3,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('HTTP 401');
    expect(result.detail).toContain('A JSON web token could not be decoded');
    expect(result.fix).toContain('GITHUB_APP_ID');
  });

  it('distinguishes a wrong installation from a wrong App', async () => {
    const { result } = await checkGithubApp({
      app: async () => ({ slug: 'open-greptile' }),
      installation: async () => {
        throw Object.assign(new Error('Not Found'), { status: 404 });
      },
      installationToken: async () => 'ghs_token',
      repositoryCount: async () => 3,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('the App authenticated as open-greptile, but GITHUB_INSTALLATION_ID was rejected');
    expect(result.fix).toContain('GITHUB_INSTALLATION_ID');
  });

  it('reports a token the API then rejects, and never prints the token', async () => {
    const { result } = await checkGithubApp({
      app: async () => ({ slug: 'open-greptile' }),
      installation: async () => ({ account: 'acme', login: 'acme' }),
      installationToken: async () => 'ghs_secret_installation_token_value',
      repositoryCount: async () => {
        throw Object.assign(new Error('Resource not accessible by integration'), { status: 403 });
      },
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('the API rejected it');
    expect(result.detail).not.toContain('ghs_secret_installation_token_value');
  });
});

describe('bot login check', () => {
  it('compares case-insensitively against the App slug', () => {
    expect(checkBotLogin('Open-Greptile[BOT]', 'open-greptile').ok).toBe(true);
  });

  it('names the exact value to set when it does not match', () => {
    const result = checkBotLogin('open-greptile', 'open-greptile');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('GITHUB_BOT_LOGIN is open-greptile, but the App\'s bot login is open-greptile[bot]');
    expect(result.fix).toContain('GITHUB_BOT_LOGIN=open-greptile[bot]');
  });

  it('reports a login that is not set, and a check that could not run', () => {
    expect(checkBotLogin(undefined, 'my-app').detail).toContain('is not set');
    expect(checkBotLogin('my-app[bot]', undefined).detail).toContain('not checked because the App did not authenticate');
  });
});

describe('Convex and worker token checks', () => {
  const url = 'https://example.convex.site';
  const token = workerToken;

  it('passes when the site answers and the token is accepted', async () => {
    const { reachable, token: accepted } = await checkConvex({ url, token, history: async () => ({ status: 200, body: [] }) });
    expect(reachable.ok).toBe(true);
    expect(accepted.ok).toBe(true);
    expect(accepted.detail).toContain('accepted');
  });

  it('accepts a genuine history row', async () => {
    const row = { id: 'job_1', owner: 'acme', repo: 'app', number: 7, status: 'queued' };
    const { reachable, token: accepted } = await checkConvex({ url, token, history: async () => ({ status: 200, body: [row] }) });
    expect(reachable.ok).toBe(true);
    expect(accepted.ok).toBe(true);
  });

  it.each([
    ['HTML', '<html>login</html>'],
    ['invalid JSON', undefined],
    ['wrong JSON shape', { ok: true }],
  ])('does not accept a 200 response containing %s', async (_label, body) => {
    const { reachable, token: unverified } = await checkConvex({ url, token, history: async () => ({ status: 200, body }) });
    expect(reachable.ok).toBe(false);
    expect(unverified.ok).toBe(false);
    expect(unverified.detail).toContain('not verified');
  });

  it('names the Convex env command for a rejected token, without printing it', async () => {
    const { reachable, token: rejected } = await checkConvex({ url, token, history: async () => ({ status: 401 }) });
    expect(reachable.ok).toBe(true);
    expect(rejected.ok).toBe(false);
    expect(rejected.fix).toContain('npx convex env set WORKER_TOKEN');
    expect(rejected.detail).not.toContain(token);
  });

  it('reports an unreachable deployment with the .convex.site hint', async () => {
    const { reachable, token: skipped } = await checkConvex({
      url,
      token,
      history: async () => {
        throw new Error('getaddrinfo ENOTFOUND example.convex.site');
      },
    });
    expect(reachable.ok).toBe(false);
    expect(reachable.detail).toContain('did not answer');
    expect(reachable.fix).toContain('.convex.site');
    expect(skipped.detail).toContain('not checked');
  });

  it('reports a host that answers but is not a Convex deployment', async () => {
    const { reachable } = await checkConvex({ url, token, history: async () => ({ status: 404 }) });
    expect(reachable.ok).toBe(false);
    expect(reachable.detail).toContain('HTTP 404');
  });
});

describe('model check', () => {
  it('reports a schema-valid answer with the model and timing', async () => {
    const result = await checkModel({ provider: 'ollama', model: 'qwen2.5-coder:7b', run: async () => ({ findings: 1 }) });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('ollama (qwen2.5-coder:7b)');
    expect(result.detail).toContain('schema-valid review (1 finding)');
  });

  it('turns a missing model into the pull command', async () => {
    const result = await checkModel({
      provider: 'ollama',
      model: 'qwen2.5-coder:7b',
      run: async () => {
        throw new ReviewEngineError('provider_unavailable', 'ollama at http://127.0.0.1:11434 did not answer');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('did not answer');
    expect(result.fix).toContain('ollama pull qwen2.5-coder:7b');
  });

  it('surfaces the field the model response failed, and one repair attempt', async () => {
    const result = await checkModel({
      provider: 'openai',
      model: 'gpt-5-mini',
      run: async () => {
        throw new ReviewEngineError(
          'provider_response',
          'the model response is missing or has invalid findings.0.severity (findings.0.severity: Invalid option) (after one repair attempt)',
        );
      },
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('findings.0.severity');
    expect(result.fix).toContain('did not satisfy the review schema');
  });

  it('aborts a model that does not answer inside the budget', async () => {
    const result = await checkModel({
      provider: 'anthropic',
      model: 'claude',
      timeoutMs: 25,
      run: (signal) => new Promise((_done, fail) => {
        signal.addEventListener('abort', () => fail(new Error('aborted')));
      }),
    });
    expect(result.ok).toBe(false);
    // The fake never converts the abort, so the doctor reports the abort itself.
    expect(result.detail).toContain('aborted');
  });

  it('builds a fixture the review contract can answer', () => {
    const input = JSON.parse(fixtureInput()) as { patches: Array<{ path: string; diff: string }> };
    expect(input.patches).toHaveLength(1);
    expect(input.patches[0].diff).toContain('-  return Math.min(requested, 50);');
    expect(input.patches[0].diff).toContain('+  return requested;');
  });
});

describe('data directory, port and build checks', () => {
  it('passes a writable directory and reports the uid fix for a denied one', () => {
    const ok = checkDataDir({ dir: '/app/.data', createExclusive: () => undefined, remove: () => undefined });
    expect(ok.ok).toBe(true);
    const denied = checkDataDir({
      dir: '/app/.data',
      createExclusive: () => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
      remove: () => undefined,
    });
    expect(denied.ok).toBe(false);
    expect(denied.fix).toContain('node user, uid 1000');
  });

  it('preserves existing files and symlink targets, then removes only its probe', () => {
    const dir = mkdtempSync(join(tmpdir(), 'doctor-data-dir-'));
    const sentinel = join(dir, '.doctor-probe');
    const target = join(dir, 'target');
    writeFileSync(sentinel, 'keep me');
    writeFileSync(target, 'target stays');
    const symlinkDir = join(dir, 'symlink-dir');
    const symlinkTarget = join(dir, 'symlink-target');
    mkdirSync(symlinkDir);
    writeFileSync(symlinkTarget, 'symlink target stays');
    symlinkSync(symlinkTarget, join(symlinkDir, '.doctor-probe'));
    let probePath = '';
    try {
      const result = checkDataDir({
        dir,
        createExclusive: (path, content) => {
          probePath = path;
          writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
        },
        remove: (path) => rmSync(path, { force: true }),
      });
      expect(result.ok).toBe(true);
      expect(readFileSync(sentinel, 'utf8')).toBe('keep me');
      expect(readFileSync(target, 'utf8')).toBe('target stays');
      expect(existsSync(probePath)).toBe(false);
      expect(readFileSync(symlinkTarget, 'utf8')).toBe('symlink target stays');
      expect(existsSync(join(symlinkDir, '.doctor-probe'))).toBe(true);
      expect(readdirSync(dir).sort()).toEqual(['.doctor-probe', 'symlink-dir', 'symlink-target', 'target']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports a busy port with the port override', async () => {
    const busy = await checkPort({
      host: '127.0.0.1',
      port: 4311,
      listen: async () => {
        throw Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
      },
      close: async () => undefined,
    });
    expect(busy.ok).toBe(false);
    expect(busy.detail).toContain('127.0.0.1:4311 cannot be bound (EADDRINUSE)');
    expect(busy.fix).toContain('DASHBOARD_PORT');
  });

  it('closes the port it bound', async () => {
    const close = vi.fn(async () => undefined);
    const free = await checkPort({ host: '127.0.0.1', port: 4311, listen: async () => undefined, close });
    expect(free.ok).toBe(true);
    expect(close).toHaveBeenCalledOnce();
  });

  it('requires a built dashboard and names the build command', () => {
    expect(checkDashboardBuild(() => true).ok).toBe(true);
    const missing = checkDashboardBuild(() => false);
    expect(missing.ok).toBe(false);
    expect(missing.detail).toContain('dashboard_build_missing');
    expect(missing.fix).toContain('npm run build');
  });
});

describe('the report', () => {
  const results: CheckResult[] = [
    { name: 'config', ok: true, detail: 'MODEL_PROVIDER=ollama' },
    { name: 'convex site', ok: false, detail: 'did not answer', fix: 'Set CONVEX_SITE_URL.' },
  ];

  it('prints one line per check and the fix under a failure', () => {
    const text = formatResult(results[1]);
    expect(text.split('\n')[0]).toContain('FAIL');
    expect(text.split('\n')[1]).toContain('-> Set CONVEX_SITE_URL.');
  });

  it('summarises pass and fail counts', () => {
    const report = formatReport(results);
    expect(report).toContain('1 passed, 1 failed');
    expect(formatReport([results[0]])).toContain('1 checks passed');
  });
});

describe('the provider mapping the doctor uses', () => {
  it('matches the worker defaults, so the check exercises the real configuration', () => {
    expect(providerFromEnv('ollama', {})).toEqual({ kind: 'ollama', model: 'qwen2.5-coder:7b', baseUrl: undefined });
    expect(providerFromEnv('openai', { OPENAI_API_KEY: 'k' })).toMatchObject({ kind: 'openai', model: 'gpt-5-mini' });
    expect(providerFromEnv('openai', {})).toBeUndefined();
    expect(providerFromEnv('anthropic', { ANTHROPIC_API_KEY: 'k' })).toBeUndefined();
    expect(providerFromEnv('anthropic', { ANTHROPIC_API_KEY: 'k', ANTHROPIC_MODEL: 'claude' })).toMatchObject({ kind: 'anthropic', model: 'claude' });
  });
});

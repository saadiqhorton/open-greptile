import { generateKeyPairSync, verify } from 'node:crypto';
import { mkdtempSync, rmSync, statSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvOverrideError, SettingsStore } from './settings-store.ts';
import {
  appJwt, buildManifest, convertManifestCode, GithubSetupError, installUrl, listInstallations, manifestAction, PendingStates,
  validWebhookUrl, verifyInstallation,
} from './github-setup.ts';
import { ConvexSetupError, provisionWithTeamToken, pushFunctions, readCredential, setDeploymentEnv, siteUrlFor } from './convex-setup.ts';
import * as convexSetup from './convex-setup.ts';
import * as doctor from './doctor-run.ts';
import { createSetup } from './setup-api.ts';
import { startSetupMock, type SetupMock } from './testing/setup-mock.ts';

let dir = '';
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'og-settings-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('SettingsStore', () => {
  it('applies saved values to the environment, 0600, and removes them again', () => {
    const env: Record<string, string | undefined> = {};
    const store = new SettingsStore(env, dir);
    store.save({ OLLAMA_URL: 'http://ollama.local:11434', WORKER_TOKEN: 'x'.repeat(64) });
    expect(env.OLLAMA_URL).toBe('http://ollama.local:11434');
    expect(store.source('WORKER_TOKEN')).toBe('setup');
    expect(statSync(store.path).mode & 0o777).toBe(0o600);
    store.save({ OLLAMA_URL: null });
    expect(env.OLLAMA_URL).toBeUndefined();
    // A second worker on the same folder sees the same configuration.
    const other: Record<string, string | undefined> = {};
    new SettingsStore(other, dir);
    expect(other.WORKER_TOKEN).toBe('x'.repeat(64));
  });

  it('lets the real environment win and refuses to change what it sets', () => {
    const env: Record<string, string | undefined> = { OLLAMA_MODEL: 'from-env' };
    writeFileSync(join(dir, 'worker-settings.json'), JSON.stringify({ version: 1, values: { OLLAMA_MODEL: 'from-file', OLLAMA_URL: 'http://file' } }));
    const store = new SettingsStore(env, dir);
    expect(env.OLLAMA_MODEL).toBe('from-env');
    expect(env.OLLAMA_URL).toBe('http://file');
    expect(store.source('OLLAMA_MODEL')).toBe('env');
    expect(() => store.save({ OLLAMA_MODEL: 'x' })).toThrow(EnvOverrideError);
  });

  it('ignores unknown keys and fails safe on a damaged file', () => {
    writeFileSync(join(dir, 'worker-settings.json'), JSON.stringify({ version: 1, values: { NODE_OPTIONS: '--evil', OLLAMA_URL: 'http://ok' } }));
    const env: Record<string, string | undefined> = {};
    new SettingsStore(env, dir);
    expect(env.NODE_OPTIONS).toBeUndefined();
    expect(env.OLLAMA_URL).toBe('http://ok');
    writeFileSync(join(dir, 'worker-settings.json'), '{broken');
    const broken: Record<string, string | undefined> = {};
    const store = new SettingsStore(broken, dir);
    expect(store.error).toContain('could not be read');
    expect(broken.OLLAMA_URL).toBeUndefined();
    expect(() => store.save({ OLLAMA_URL: 'x' })).toThrow();
  });

  it('stores the App private key 0600 and points GITHUB_PRIVATE_KEY_FILE at it', () => {
    const env: Record<string, string | undefined> = {};
    const store = new SettingsStore(env, dir);
    store.savePrivateKey('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----');
    expect(env.GITHUB_PRIVATE_KEY_FILE).toBe(join(dir, 'github-app.pem'));
    expect(statSync(join(dir, 'github-app.pem')).mode & 0o777).toBe(0o600);
    expect(store.hasPrivateKeyFile()).toBe(true);
  });

  it('tightens a settings file someone loosened', () => {
    writeFileSync(join(dir, 'worker-settings.json'), JSON.stringify({ version: 1, values: {} }));
    chmodSync(join(dir, 'worker-settings.json'), 0o644);
    new SettingsStore({}, dir);
    expect(statSync(join(dir, 'worker-settings.json')).mode & 0o777).toBe(0o600);
  });
});

describe('GitHub manifest flow', () => {
  it('builds a private manifest with exactly the review permissions and events', () => {
    const manifest = buildManifest({ name: 'og', dashboardOrigin: 'https://dash.example', webhookUrl: 'https://hooks.example/github/webhook' });
    expect(manifest.default_permissions).toEqual({ contents: 'read', pull_requests: 'write', checks: 'write', metadata: 'read' });
    expect(manifest.default_events).toEqual(['pull_request', 'pull_request_review_comment']);
    expect(manifest.public).toBe(false);
    expect(manifest.redirect_url).toBe('https://dash.example/setup/github/created');
    expect(manifest.setup_url).toBe('https://dash.example/setup/github/installed');
  });

  it('posts to the personal or organization page with the state', () => {
    expect(manifestAction({}, 'abc')).toBe('https://github.com/settings/apps/new?state=abc');
    expect(manifestAction({}, 'abc', 'my-org')).toBe('https://github.com/organizations/my-org/settings/apps/new?state=abc');
    expect(installUrl({}, 'my-app', 's')).toBe('https://github.com/apps/my-app/installations/new?state=s');
  });

  it('accepts only https webhook addresses ending in /github/webhook', () => {
    expect(validWebhookUrl('https://open-greptile.dezignerdrugz.com/github/webhook')).toBe(true);
    expect(validWebhookUrl('http://open-greptile.dezignerdrugz.com/github/webhook')).toBe(false);
    expect(validWebhookUrl('https://example.com/other')).toBe(false);
    expect(validWebhookUrl('https://user:pass@example.com/github/webhook')).toBe(false);
  });

  it('uses each state once and lets it expire after an hour', () => {
    const states = new PendingStates<string>();
    const first = states.create('a', 0);
    expect(states.take(first, 1)).toBe('a');
    expect(states.take(first, 1)).toBeUndefined();
    const second = states.create('b', 0);
    expect(states.take(second, 60 * 60_000)).toBeUndefined();
    expect(states.take('forged')).toBeUndefined();
  });

  it('signs a verifiable ten-minute App JWT', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const [header, payload, signature] = appJwt(123, pem, 1_000_000).split('.');
    expect(verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toEqual({ iat: 999_940, exp: 1_000_540, iss: '123' });
  });
});

describe('against the mock services', () => {
  let mock: SetupMock;
  beforeAll(async () => { mock = await startSetupMock(); });
  afterAll(() => mock.close());

  it('converts a manifest code into the App credentials, and explains a bad code', async () => {
    const env = { GITHUB_API_URL: mock.origin };
    const app = await convertManifestCode(env, 'good-code');
    expect(app).toMatchObject({ id: mock.appId, slug: mock.slug, webhookSecret: mock.webhookSecret, owner: 'owner' });
    await expect(convertManifestCode(env, 'expired-code')).rejects.toThrow(/GitHub answered 404/);
    await expect(convertManifestCode(env, '../etc')).rejects.toBeInstanceOf(GithubSetupError);
  });

  it('lists and verifies installations with the App JWT', async () => {
    const env = { GITHUB_API_URL: mock.origin };
    expect(await listInstallations(env, mock.appId, mock.pem)).toEqual([{ id: mock.installationId, account: 'owner' }]);
    expect(await verifyInstallation(env, mock.appId, mock.pem, mock.installationId)).toEqual({ id: mock.installationId, account: 'owner' });
    expect(await verifyInstallation(env, mock.appId, mock.pem, 99)).toBeUndefined();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const stranger = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    await expect(listInstallations(env, mock.appId, stranger)).rejects.toThrow(/401/);
  });

  it('provisions Convex from a team token: project, production deployment and a scoped deploy key', async () => {
    const result = await provisionWithTeamToken({ CONVEX_MANAGEMENT_API_URL: mock.managementUrl }, mock.teamToken);
    expect(result).toEqual({ deploymentName: 'happy-otter-123', deploymentUrl: mock.origin, deployKey: mock.deployKey });
    await expect(provisionWithTeamToken({ CONVEX_MANAGEMENT_API_URL: mock.managementUrl }, 'wrong')).rejects.toThrow(/Convex refused the access token/);
  });

  it('sets deployment environment variables with the deploy key', async () => {
    await setDeploymentEnv(mock.origin, mock.deployKey, { WORKER_TOKEN: 't'.repeat(64) });
    expect(mock.convexEnv.get('WORKER_TOKEN')).toBe('t'.repeat(64));
    await expect(setDeploymentEnv(mock.origin, 'prod:x|wrong', { A: 'b' })).rejects.toThrow(/Write environment variables/);
  });
});

describe('Convex keys', () => {
  it('tells deploy keys from team tokens and refuses preview keys', () => {
    expect(readCredential('prod:happy-otter-123|abc')).toEqual({ kind: 'deploy-key', deployKey: 'prod:happy-otter-123|abc', deploymentName: 'happy-otter-123' });
    expect(readCredential('bold-hyena-681|01c2')).toMatchObject({ kind: 'deploy-key', deploymentName: 'bold-hyena-681' });
    expect(readCredential('eyJ2IjoiMSJ9.team-token')).toEqual({ kind: 'team-token', token: 'eyJ2IjoiMSJ9.team-token' });
    expect(() => readCredential('preview:team:proj|abc')).toThrow(ConvexSetupError);
    expect(() => readCredential('has space')).toThrow(ConvexSetupError);
  });

  it('maps a .convex.cloud deployment to its .convex.site worker routes', () => {
    expect(siteUrlFor('https://happy-otter-123.convex.cloud')).toBe('https://happy-otter-123.convex.site');
    expect(siteUrlFor('http://127.0.0.1:3210/')).toBe('http://127.0.0.1:3210');
  });

  it('skips pushing functions when asked to, or when there is no convex/ folder', async () => {
    expect(await pushFunctions({ CONVEX_PUSH: 'off' }, 'prod:x|y')).toEqual({ status: 'skipped', reason: expect.stringContaining('CONVEX_PUSH=off') });
    mkdirSync(join(dir, 'empty'));
    expect(await pushFunctions({}, 'prod:x|y', join(dir, 'empty'))).toEqual({ status: 'skipped', reason: expect.stringContaining('no convex/ folder') });
  });
});

it('repairs a missing worker route with the saved deploy key when Update Convex is submitted', async () => {
  const env: Record<string, string | undefined> = {};
  const settings = new SettingsStore(env, dir);
  const deployKey = 'prod:happy-otter-123|deploy-key-for-tests';
  settings.save({ CONVEX_DEPLOY_KEY: deployKey, CONVEX_DEPLOYMENT_URL: 'https://happy-otter-123.convex.cloud', CONVEX_SITE_URL: 'https://happy-otter-123.convex.site' });
  const push = vi.spyOn(convexSetup, 'pushFunctions').mockResolvedValue({ status: 'pushed' });
  const history = vi.spyOn(doctor, 'workerHistory').mockResolvedValue({ status: 200, body: [] }).mockResolvedValueOnce({ status: 404, body: null });
  const sync = vi.spyOn(convexSetup, 'setDeploymentEnv').mockResolvedValue(undefined);
  const setup = createSetup({ env, settings, demo: false, onChange() {}, async sendPage() {} });
  const server = createServer((req, res) => void setup.api(req, res, new URL(req.url!, 'http://localhost')));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/setup/convex`;
    const update = async () => {
      const reply = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      expect(reply.status).toBe(200);
      return reply.json();
    };
    await expect(update()).resolves.toMatchObject({ ok: true, steps: expect.arrayContaining(['Pushed the worker functions to Convex.']) });
    expect(push).toHaveBeenCalledExactlyOnceWith(env, deployKey);
    expect(history).toHaveBeenCalledTimes(2);
    await expect(update()).resolves.toMatchObject({ ok: true });
    expect(push).toHaveBeenCalledTimes(1);
  } finally {
    await new Promise<void>((closed) => server.close(() => closed()));
    push.mockRestore();
    history.mockRestore();
    sync.mockRestore();
  }
});

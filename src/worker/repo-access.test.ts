import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { manageUrlFor, parseRepositoryPage, repositoryAccess } from './repo-access.ts';
import { startSetupMock, type SetupMock } from './testing/setup-mock.ts';
import { startLiveWorker, type LiveWorker } from './testing/live-worker.ts';

const names = (count: number) => Array.from({ length: count }, (_, index) => `owner/repo-${String(index).padStart(3, '0')}${index % 7 === 0 ? '-private' : ''}`);

describe('repository list parsing', () => {
  it('reads one page of GET /installation/repositories', () => {
    expect(parseRepositoryPage({
      total_count: 3, repository_selection: 'selected',
      repositories: [{ id: 1, full_name: 'owner/a', private: true, html_url: 'https://github.com/owner/a' }, { id: 2, full_name: 'owner/b' }, { name: 'no-id' }],
    })).toEqual({
      total: 3, selection: 'selected',
      repositories: [{ id: 1, fullName: 'owner/a', private: true, url: 'https://github.com/owner/a' }, { id: 2, fullName: 'owner/b', private: false, url: '' }],
    });
    expect(() => parseRepositoryPage({ message: 'Bad credentials' })).toThrow(/shape this worker does not recognise/);
  });

  it('links to the installation page on GitHub, for a user or an organization', () => {
    expect(manageUrlFor({}, 42, 'owner', 'User')).toBe('https://github.com/settings/installations/42');
    expect(manageUrlFor({}, 42, 'acme', 'Organization')).toBe('https://github.com/organizations/acme/settings/installations/42');
    expect(manageUrlFor({}, 42, 'acme', 'Organization', 'https://github.com/organizations/acme/settings/installations/42')).toBe('https://github.com/organizations/acme/settings/installations/42');
    expect(manageUrlFor({}, 42, 'owner', 'User', 'javascript:alert(1)')).toBe('https://github.com/settings/installations/42');
  });
});

describe('repositoryAccess against a stand-in GitHub', () => {
  let mock: SetupMock;
  beforeAll(async () => { mock = await startSetupMock(); });
  afterAll(() => mock.close());

  it('pages through every repository with a fresh installation token, and returns no token', async () => {
    mock.setRepositories(names(230), 'selected');
    const access = await repositoryAccess({ GITHUB_API_URL: mock.origin }, mock.appId, mock.pem, mock.installationId);
    expect(access).toMatchObject({ account: 'owner', accountType: 'User', selection: 'selected', total: 230, manageUrl: 'https://github.com/settings/installations/42' });
    expect(access.repositories).toHaveLength(230);
    expect(access.repositories[0].fullName).toBe('owner/repo-000-private');
    expect(access.repositories.filter((repo) => repo.private)).toHaveLength(33);
    // Three pages of 100, all with the token issued for this call.
    const used = mock.repositoryListTokens.slice(-3);
    expect(new Set(used)).toEqual(new Set([mock.issuedTokens.at(-1)]));
    expect(JSON.stringify(access)).not.toMatch(/ghs_/);
  });

  it('explains an uninstalled App in plain language', async () => {
    await expect(repositoryAccess({ GITHUB_API_URL: mock.origin }, mock.appId, mock.pem, 999)).rejects.toThrow(/could not find installation 999.*uninstalled/);
  });
});

describe('repository access on the Setup page', () => {
  let mock: SetupMock;
  let worker: LiveWorker;
  let keyDir: string;
  const webhookSecret = 'w'.repeat(40);
  beforeAll(async () => {
    mock = await startSetupMock();
    mock.setRepositories(names(32), 'selected');
    keyDir = mkdtempSync(join(tmpdir(), 'og-key-'));
    writeFileSync(join(keyDir, 'app.pem'), mock.pem, { mode: 0o600 });
    const workerToken = 'c'.repeat(64);
    mock.convexEnv.set('WORKER_TOKEN', workerToken);
    worker = await startLiveWorker({
      env: {
        GITHUB_API_URL: mock.origin, GITHUB_APP_ID: String(mock.appId), GITHUB_INSTALLATION_ID: String(mock.installationId),
        GITHUB_PRIVATE_KEY_FILE: join(keyDir, 'app.pem'), GITHUB_WEBHOOK_SECRET: webhookSecret, GITHUB_BOT_LOGIN: `${mock.slug}[bot]`,
        CONVEX_SITE_URL: mock.origin, WORKER_TOKEN: workerToken,
      },
    });
  }, 30_000);
  afterAll(async () => {
    await worker?.stop();
    await mock?.close();
    rmSync(keyDir, { recursive: true, force: true });
  });

  const settingsRepos = async () => (JSON.parse((await worker.call('/api/settings')).body) as { repositories: Array<{ owner: string; repo: string }> }).repositories.length;

  it('lists the repositories, the count and the mode, and never sends a token to the browser', async () => {
    const reply = await worker.call('/api/setup/github/repositories', { json: {} });
    expect(reply.status).toBe(200);
    expect(reply.body).not.toMatch(/ghs_/);
    for (const token of mock.issuedTokens) expect(reply.body).not.toContain(token);
    expect(JSON.parse(reply.body)).toMatchObject({ total: 32, selection: 'selected', manageUrl: 'https://github.com/settings/installations/42' });
    expect((await worker.call('/api/setup/github/repositories', { json: {}, cookie: null })).status).toBe(401);
  });

  it('picks up a change made on GitHub without a restart: on Refresh', async () => {
    expect(await settingsRepos()).toBe(32);
    mock.setRepositories(names(33));
    // The dashboard's list is cached for a minute...
    expect(await settingsRepos()).toBe(32);
    // ...and Refresh on the Setup page asks GitHub again and drops that cache.
    expect(JSON.parse((await worker.call('/api/setup/github/repositories', { json: {} })).body).total).toBe(33);
    expect(await settingsRepos()).toBe(33);
  });

  it('picks up a change made on GitHub without a restart: on GitHub\'s installation_repositories webhook', async () => {
    mock.setRepositories(names(34));
    expect(await settingsRepos()).toBe(33);
    const body = JSON.stringify({ action: 'added', installation: { id: mock.installationId }, repositories_added: [{ full_name: 'owner/repo-033' }] });
    const delivery = await worker.call('/github/webhook', {
      method: 'POST', cookie: null,
      headers: { 'content-type': 'application/json', 'x-github-event': 'installation_repositories', 'x-hub-signature-256': `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`, 'content-length': String(Buffer.byteLength(body)) },
      body,
    });
    expect(delivery.status).toBe(204);
    expect(await settingsRepos()).toBe(34);
  });

  it('uses a fresh installation token for each request, so reviews see new access at once', async () => {
    const before = mock.issuedTokens.length;
    await worker.call('/api/setup/github/repositories', { json: {} });
    await worker.call('/api/setup/github/repositories', { json: {} });
    expect(mock.issuedTokens.length).toBe(before + 2);
    expect(new Set(mock.issuedTokens.slice(-2)).size).toBe(2);
  });
});

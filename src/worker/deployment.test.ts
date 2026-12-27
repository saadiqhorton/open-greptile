/// <reference types="vite/client" />
// The README's deployment checks, run end to end in-process: a signed GitHub
// webhook goes through the worker intake, the real Convex HTTP routes and job
// queue (convex-test), the real worker job loop and review engine on a local
// git fixture, and a fake Ollama provider. Only GitHub itself is faked.
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mcpTest from '@convex-dev/mcp/test';
import { convexTest } from 'convex-test';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import schema from '../../convex/schema';
import type { Job } from './types.ts';

const workerToken = 'deployment-check-worker-token-0123456789';
const coordinatorUrl = 'https://deployment-check.convex.site';
const webhookSecret = 'deployment-check-webhook-secret';
const installationId = 44;

const state = vi.hoisted(() => ({
  dataDir: '',
  providerUrl: '',
  snapshot: undefined as undefined | {
    repositoryPath: string; base: string; head: string;
    // `draft` is absent when the live pull does not report it, which is what an
    // intake-flag test needs to reproduce.
    facts?: { labels: string[]; author?: string; baseBranch?: string; title?: string; description?: string; draft?: boolean };
  },
  fetchError: undefined as undefined | Error,
  publish: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
  check: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
  supersede: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
}));

vi.mock('./config.ts', async () => {
  const { mkdtempSync: makeTemp } = await import('node:fs');
  const { tmpdir: temp } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  state.dataDir = makeTemp(joinPath(temp(), 'deployment-check-data-'));
  return {
    dataDir: state.dataDir,
    mode: 'automatic',
    defaultProvider: 'ollama',
    providers: [],
    getProvider: () => ({ kind: 'ollama', model: 'fixture', baseUrl: state.providerUrl }),
    coordinator: { success: true, data: { url: coordinatorUrl, token: workerToken } },
    github: { success: false },
  };
});

vi.mock('./github.ts', async (original) => {
  const actual = await original<typeof import('./github.ts')>();
  const { vi: mock } = await import('vitest');
  state.publish = mock.fn(async () => 9001);
  state.check = mock.fn(async () => undefined);
  state.supersede = mock.fn(async () => false);
  return {
    ...actual,
    reportReviewCheck: state.check,
    supersedeReviewCheckFor: state.supersede,
    fetchRepository: async (job: Job) => {
      if (state.fetchError) throw state.fetchError;
      if (!state.snapshot || state.snapshot.head !== job.head) throw new Error('unexpected fetch');
      return { ...state.snapshot, policyRef: state.snapshot.base, checks: [], previousDiscussion: { unresolved: [], feedback: [] } };
    },
    publishReview: state.publish,
  };
});

const { processJob, runKey } = await import('./jobs.ts');
const { WorkerError } = await import('./github.ts');
const { request } = await import('./remote.ts');
const { receiveWebhook } = await import('./webhook.ts');
const { loadFailureReason, loadFilterReason, loadReview } = await import('./store.ts');
const { timingStats } = await import('./timings.ts');

const modules = import.meta.glob(['../../convex/**/*.{js,ts}', '!../../convex/**/*.test.ts']);
const realFetch = globalThis.fetch;
const cleanup: string[] = [];
const servers: Server[] = [];
let convex: ReturnType<typeof convexTest>;

afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

beforeEach(() => {
  vi.stubEnv('WORKER_TOKEN', workerToken);
  vi.stubEnv('GITHUB_INSTALLATION_ID', String(installationId));
  convex = convexTest(schema, modules);
  mcpTest.register(convex);
  state.publish.mockClear();
  state.check.mockClear();
  state.supersede.mockClear();
  // The worker's coordinator client (remote.ts) is real; route its requests
  // into the in-process Convex deployment and let everything else through.
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== coordinatorUrl) return realFetch(input, init);
    return convex.fetch(url.pathname, { method: init?.method, headers: init?.headers, body: init?.body });
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  state.snapshot = undefined;
  state.fetchError = undefined;
  for (const server of servers.splice(0)) await new Promise<void>((done) => server.close(() => done()));
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function repository() {
  const directory = mkdtempSync(join(tmpdir(), 'deployment-check-repo-'));
  cleanup.push(directory);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: directory, encoding: 'utf8' }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(join(directory, path, '..'), { recursive: true });
    writeFileSync(join(directory, path), text);
  };
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '--quiet', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet');
  return { directory, write, commit };
}

// A caller-aware fake model: it reports the broken contract only when the
// unchanged caller was actually retrieved into the review context.
async function fakeProvider(respond: (input: { context?: Array<{ path: string }> }) => object) {
  const inputs: Array<{ context?: Array<{ path: string; content?: string }> }> = [];
  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const input = JSON.parse(JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content);
    inputs.push(input);
    outgoing.setHeader('content-type', 'application/json');
    outgoing.end(JSON.stringify({ message: { content: JSON.stringify(respond(input)) } }));
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bad server address');
  state.providerUrl = 'http://127.0.0.1:' + address.port;
  return inputs;
}

function pullRequestEvent(
  head: string,
  updatedAt = '2026-11-28T12:00:00Z',
  extra: { labels?: string[]; draft?: boolean; action?: string } = {},
) {
  return JSON.stringify({
    action: extra.action ?? 'opened',
    number: 17,
    installation: { id: installationId },
    repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
    pull_request: {
      state: 'open', draft: extra.draft ?? false, head: { sha: head }, title: 'Fixture PR',
      labels: (extra.labels ?? []).map((name) => ({ name })), user: { login: 'octocat' },
      base: { ref: 'main' }, body: 'Fixture body', updated_at: updatedAt,
    },
  });
}

async function deliverWebhook(body: string) {
  const bytes = Buffer.from(body);
  return receiveWebhook({
    bytes, event: 'pull_request', secret: webhookSecret, allowedInstallationId: installationId,
    signature: 'sha256=' + createHmac('sha256', webhookSecret).update(bytes).digest('hex'),
  });
}

const claim = () => request<Job | null>('claim');
const history = () => request<Array<Job & { attempts: number; severityCounts?: Record<string, number> }>>('history');

async function contractChange() {
  const repo = repository();
  repo.write('lib/rates.ts', 'export function calculateFinalRate() {\n  return 120;\n}\n');
  repo.write('billing.ts', "import {calculateFinalRate} from './lib/rates';\nexport const cents = calculateFinalRate() + 5;\n");
  const base = repo.commit('baseline');
  repo.write('lib/rates.ts', "export function calculateFinalRate() {\n  return '120';\n}\n");
  const head = repo.commit('return the rate as a string');
  state.snapshot = { repositoryPath: repo.directory, base, head };
  return head;
}

const contractFinding = {
  path: 'lib/rates.ts', line: 2, side: 'RIGHT', severity: 'P1', title: 'Rate is now a string',
  body: 'billing.ts adds 5 to this value, which now concatenates instead of adding.',
  evidence: "return '120';", category: "logic", nitpick: false, suggestion: null, suggestionIsReplacement: null,
};

function callerAwareModel(input: { context?: Array<{ path: string }> }) {
  const callerRetrieved = input.context?.some((entry) => entry.path === 'billing.ts');
  return {
    summary: 'Changed the rate return type.',
    findings: callerRetrieved ? [contractFinding] : [],
    diagram: null,
    draftTests: null,
  };
}

describe('README deployment checks', () => {
  it('pulls an unchanged caller of a changed contract into context and publishes its finding', async () => {
    const head = await contractChange();
    const inputs = await fakeProvider(callerAwareModel);
    expect((await deliverWebhook(pullRequestEvent(head))).status).toBe(204);

    const job = await claim();
    expect(job).toMatchObject({ head, attempts: 1 });
    await processJob(job!);

    expect(inputs).toHaveLength(1);
    const caller = inputs[0].context?.find((entry) => entry.path === 'billing.ts');
    expect(caller?.content).toContain('calculateFinalRate() + 5');
    expect(state.publish).toHaveBeenCalledOnce();
    const [publishedJob, published] = state.publish.mock.calls[0] as [Job, { findings: unknown[] }];
    expect(publishedJob).toMatchObject({ id: job!.id, head });
    expect(published.findings).toEqual([expect.objectContaining({ path: 'lib/rates.ts', line: 2, title: 'Rate is now a string' })]);
    expect(loadReview(runKey(job!))?.findings).toHaveLength(1);
    // The reviewed diff is stored with the review on the worker, and Convex never sees a hunk.
    const storedReview = loadReview(runKey(job!));
    expect(storedReview?.diff?.files).toEqual([
      expect.objectContaining({ path: 'lib/rates.ts', status: 'M', additions: 1, deletions: 1 }),
    ]);
    expect(storedReview?.diff?.files[0].patch).toContain("return '120';");

    const [stored] = await history();
    expect(stored).toMatchObject({ status: 'completed', findingCount: 1, reviewId: 9001 });
    // The completed review recorded its own stages, on this worker (P2-01).
    const timings = timingStats();
    expect(timings.reviews).toBeGreaterThanOrEqual(1);
    expect(timings.stages.total?.p50).toBeGreaterThan(0);
    expect(timings.stages.model?.p50).toBeGreaterThan(0);
    expect(timings.stages.index?.p50).toBeGreaterThanOrEqual(0);
    expect(stored.severityCounts).toEqual({ p0: 0, p1: 1, p2: 0 });
    // Convex holds job metadata only.
    const convexMetadata = JSON.stringify(await convex.run((ctx) => ctx.db.query('reviewJobs').collect()));
    expect(convexMetadata).not.toMatch(/calculateFinalRate|Rate is now a string|billing\.ts/);
    expect(convexMetadata).not.toMatch(/diff --git|@@ -|return '120'/);
  });

  it('publishes nothing for a clean PR', async () => {
    const repo = repository();
    repo.write('lib/config.ts', 'export const maxRetries = 3;\n');
    repo.write('worker.ts', "import {maxRetries} from './lib/config';\nexport const attempts = maxRetries;\n");
    const base = repo.commit('baseline');
    repo.write('lib/config.ts', '// Keep a small retry allowance.\nexport const maxRetries = 3;\n');
    const head = repo.commit('document the retry allowance');
    state.snapshot = { repositoryPath: repo.directory, base, head };
    const inputs = await fakeProvider(() => ({ summary: 'Documented a constant.', findings: [], diagram: null, draftTests: null }));

    await deliverWebhook(pullRequestEvent(head));
    await processJob((await claim())!);

    expect(inputs).toHaveLength(1);
    expect(state.publish).not.toHaveBeenCalled();
    const [stored] = await history();
    expect(stored).toMatchObject({ status: 'completed', findingCount: 0 });
    expect(stored).not.toHaveProperty('reviewId');
  });

  it('does not enqueue or publish twice for a duplicate webhook delivery', async () => {
    const head = await contractChange();
    const inputs = await fakeProvider(callerAwareModel);
    const event = pullRequestEvent(head);

    expect((await deliverWebhook(event)).status).toBe(204);
    expect((await deliverWebhook(event)).status).toBe(204);
    expect(await history()).toHaveLength(1);

    const job = await claim();
    expect(await claim()).toBeNull();
    await processJob(job!);

    // GitHub redelivers the same event after the review is done.
    expect((await deliverWebhook(event)).status).toBe(204);
    expect(await claim()).toBeNull();

    expect(inputs).toHaveLength(1);
    expect(state.publish).toHaveBeenCalledOnce();
    const jobs = await history();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: 'completed', attempts: 1, generation: 1, findingCount: 1, reviewId: 9001 });
  });

  it('reclaims a lease that expires during a worker restart and completes the job once', async () => {
    const head = await contractChange();
    const inputs = await fakeProvider(callerAwareModel);
    vi.useFakeTimers({ toFake: ['Date'] });
    await deliverWebhook(pullRequestEvent(head));

    // The first worker claims the job and dies before it reports anything.
    const crashed = await claim();
    expect(crashed).toMatchObject({ attempts: 1 });
    expect(await claim()).toBeNull();

    // The restarted worker comes back after the 90 s lease has expired.
    vi.setSystemTime(Date.now() + 91_000);
    const recovered = await claim();
    expect(recovered).toMatchObject({ id: crashed!.id, attempts: 2 });
    expect(recovered!.lease).not.toBe(crashed!.lease);

    // A late run under the old lease, while the new lease is live, is fenced
    // off: it neither publishes nor finishes the job.
    await processJob(crashed!);
    expect(state.publish).not.toHaveBeenCalled();
    expect((await history())[0]).toMatchObject({ status: 'running', attempts: 2 });

    await processJob(recovered!);
    // And once the job is complete, a stale finish is still rejected.
    await expect(request('finish', { id: crashed!.id, lease: crashed!.lease, status: 'completed', findingCount: 0 }))
      .rejects.toMatchObject({ code: 'job_changed' });
    expect(await claim()).toBeNull();

    expect(inputs).toHaveLength(2);
    expect(state.publish).toHaveBeenCalledOnce();
    const jobs = await history();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: 'completed', attempts: 2, findingCount: 1, reviewId: 9001 });
  });
});

describe('Phase 2 automation through the real routes', () => {
  it('ignores a draft by default and reviews it when the base branch opts in', async () => {
    // Default: no reviewDrafts, so the preflight finishes the job as filtered.
    const repo = repository();
    repo.write('lib/config.ts', 'export const maxRetries = 3;\n');
    const base = repo.commit('baseline');
    repo.write('lib/config.ts', '// note\nexport const maxRetries = 3;\n');
    const draftHead = repo.commit('comment');
    state.snapshot = {
      repositoryPath: repo.directory, base, head: draftHead,
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body', draft: true },
    };
    const inputs = await fakeProvider(() => ({ summary: 'Documented a constant.', findings: [], diagram: null, draftTests: null }));
    await deliverWebhook(pullRequestEvent(draftHead, '2026-11-28T12:00:00Z', { draft: true }));
    const draftJob = await claim();
    expect(draftJob).toMatchObject({ head: draftHead, draft: true });
    await processJob(draftJob!);
    expect(inputs).toHaveLength(0);
    expect(state.publish).not.toHaveBeenCalled();
    expect((await history()).find((job) => job.id === draftJob!.id)).toMatchObject({ status: 'filtered', draft: true });
    expect(loadFilterReason(draftJob!.id)).toBe('draft');

    // With reviewDrafts on the base branch the same kind of job is reviewed.
    const optedIn = repository();
    optedIn.write('.opengreptile/config.json', JSON.stringify({ reviewDrafts: true }));
    optedIn.write('lib/config.ts', 'export const maxRetries = 3;\n');
    const optedBase = optedIn.commit('baseline');
    optedIn.write('lib/config.ts', '// note\nexport const maxRetries = 3;\n');
    const optedHead = optedIn.commit('comment');
    state.snapshot = {
      repositoryPath: optedIn.directory, base: optedBase, head: optedHead,
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body', draft: true },
    };
    await deliverWebhook(pullRequestEvent(optedHead, '2026-11-28T13:00:00Z', { draft: true }));
    const reviewed = await claim();
    expect(reviewed).toMatchObject({ head: optedHead, draft: true });
    await processJob(reviewed!);
    expect(inputs).toHaveLength(1);
    expect((await history()).find((job) => job.id === reviewed!.id)).toMatchObject({ status: 'completed', draft: true });
  });

  it('reads the draft opt-in at intake, even when the live pull reports no draft field', async () => {
    // The intake records `draft: true` on the job. The preflight used to trust
    // only the live pull, so a pull read that omitted `draft` silently reviewed a
    // draft without the documented opt-in. The intake flag now decides when the
    // live pull is silent, and the base config still has the last word.
    const repo = repository();
    repo.write('lib/config.ts', 'export const maxRetries = 3;\n');
    const base = repo.commit('baseline');
    repo.write('lib/config.ts', '// note\nexport const maxRetries = 3;\n');
    const head = repo.commit('comment');
    // No `draft` key at all: the live pull said nothing.
    state.snapshot = {
      repositoryPath: repo.directory, base, head,
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body' },
    };
    const inputs = await fakeProvider(() => ({ summary: 'Documented a constant.', findings: [], diagram: null, draftTests: null }));
    await deliverWebhook(pullRequestEvent(head, '2026-11-28T14:00:00Z', { draft: true }));
    const job = await claim();
    expect(job).toMatchObject({ head, draft: true });
    await processJob(job!);
    expect(inputs).toHaveLength(0);
    expect((await history()).find((item) => item.id === job!.id)).toMatchObject({ status: 'filtered' });
    expect(loadFilterReason(job!.id)).toBe('draft');

    // The same repository, with the opt-in on its base commit, is reviewed.
    const optedIn = repository();
    optedIn.write('.opengreptile/config.json', JSON.stringify({ reviewDrafts: true }));
    optedIn.write('lib/config.ts', 'export const maxRetries = 3;\n');
    const optedBase = optedIn.commit('baseline');
    optedIn.write('lib/config.ts', '// note\nexport const maxRetries = 3;\n');
    const optedHead = optedIn.commit('comment');
    state.snapshot = {
      repositoryPath: optedIn.directory, base: optedBase, head: optedHead,
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body' },
    };
    await deliverWebhook(pullRequestEvent(optedHead, '2026-11-28T14:05:00Z', { draft: true }));
    const reviewed = await claim();
    await processJob(reviewed!);
    expect(inputs).toHaveLength(1);
    expect((await history()).find((item) => item.id === reviewed!.id)).toMatchObject({ status: 'completed' });
  });

  it('uses an explicit live draft false to promote a webhook draft', async () => {
    const repo = repository();
    repo.write('lib/config.ts', 'export const maxRetries = 3;\n');
    const base = repo.commit('baseline');
    repo.write('lib/config.ts', '// note\nexport const maxRetries = 3;\n');
    const head = repo.commit('comment');
    state.snapshot = {
      repositoryPath: repo.directory, base, head,
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body', draft: false },
    };
    const inputs = await fakeProvider(() => ({ summary: 'Documented a constant.', findings: [], diagram: null, draftTests: null }));
    await deliverWebhook(pullRequestEvent(head, '2026-11-28T14:10:00Z', { draft: true }));
    const job = await claim();
    expect(job).toMatchObject({ head, draft: true });
    await processJob(job!);
    expect(inputs).toHaveLength(1);
    expect((await history()).find((item) => item.id === job!.id)).toMatchObject({ status: 'completed' });
  });

  it('names the failing stage and the GitHub error, and does not retry a rejected installation', async () => {
    const head = await contractChange();
    await fakeProvider(callerAwareModel);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // What a wrong App ID, a rotated key or an uninstalled App produces.
    state.fetchError = new WorkerError(
      'github_auth_failed',
      false,
      'the GitHub App could not get an installation token for GITHUB_INSTALLATION_ID 44 as GITHUB_APP_ID 1: '
        + 'HTTP 401: A JSON web token could not be decoded.',
    );
    await deliverWebhook(pullRequestEvent(head));
    const job = await claim();
    await processJob(job!);

    // One log line, naming the stage and the API's own message.
    const logged = error.mock.calls.flat().join('\n');
    expect(logged).toContain('failed at fetch: github_auth_failed');
    expect(logged).toContain('A JSON web token could not be decoded');
    expect(logged).toContain('It will not be retried');
    error.mockRestore();

    // The coordinator keeps the fixed code; the specific reason stays on the worker.
    expect((await history()).find((item) => item.id === job!.id)).toMatchObject({ status: 'failed', errorCode: 'github_failed' });
    expect(loadFailureReason(job!.id)).toContain('failed at fetch: github_auth_failed');
    expect(loadFailureReason(job!.id)).toContain('A JSON web token could not be decoded');
    // A permanent failure is not queued for a second attempt.
    expect(await claim()).toBeNull();
  });

  it('redacts a transient failure locally, keeps it out of Convex and clears it after recovery', async () => {
    const head = await contractChange();
    const inputs = await fakeProvider(callerAwareModel);
    vi.useFakeTimers({ toFake: ['Date'] });
    const token = 'ghs_abcdefghijklmnopqrstuvwxyz012345';
    state.fetchError = new WorkerError('github_auth_failed', true, `HTTP 503: upstream failed\n${token} ${workerToken}`);
    await deliverWebhook(pullRequestEvent(head));
    const job = await claim();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await processJob(job!);
      expect(error).toHaveBeenCalledOnce();
      for (const message of [error.mock.calls[0].join(' '), loadFailureReason(job!.id)]) {
        expect(message).toContain('HTTP 503: upstream failed');
        expect(message).not.toContain(token);
        expect(message).not.toContain(workerToken);
        expect(message).not.toContain('\n');
      }
    } finally {
      error.mockRestore();
    }
    const metadata = JSON.stringify(await convex.run((ctx) => ctx.db.query('reviewJobs').collect()));
    expect(metadata).not.toContain('upstream failed');
    expect(metadata).not.toContain(token);
    expect(metadata).not.toContain(workerToken);
    expect(inputs).toHaveLength(0);

    state.fetchError = undefined;
    vi.setSystemTime(Date.now() + 6_000);
    const retry = await claim();
    expect(retry).toMatchObject({ id: job!.id, attempts: 2 });
    await processJob(retry!);
    expect(inputs).toHaveLength(1);
    expect((await history())[0].status).toBe('completed');
    expect(loadFailureReason(job!.id)).toBeUndefined();
  });

  it('stops after one schema repair and reports only the fixed failure code to Convex', async () => {
    const head = await contractChange();
    const coordinatorFetch = globalThis.fetch;
    state.providerUrl = 'https://model.invalid';
    const model = vi.fn(() => Response.json({ message: { content: JSON.stringify({
      summary: 'private model output', findings: [{ ...contractFinding, severity: null }], diagram: null, draftTests: null,
    }) } }));
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === state.providerUrl + '/api/chat' ? model() : coordinatorFetch(input, init));
    await deliverWebhook(pullRequestEvent(head));
    const job = await claim();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await processJob(job!);
    } finally {
      error.mockRestore();
    }
    expect(model).toHaveBeenCalledTimes(2);
    expect(state.publish).not.toHaveBeenCalled();
    expect(loadFailureReason(job!.id)).toContain('findings.0.severity');
    expect((await history())[0]).toMatchObject({ status: 'failed', attempts: 1, errorCode: 'provider_invalid_response' });
    const metadata = JSON.stringify(await convex.run((ctx) => ctx.db.query('reviewJobs').collect()));
    expect(metadata).not.toMatch(/private model output|findings\.0\.severity|billing\.ts/);
  });

  it('reports a provider failure with the provider message and names the stage', async () => {
    const head = await contractChange();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // A provider that answers 401: the credentials check, not a retry loop.
    const server = createServer((incoming, outgoing) => {
      incoming.resume();
      outgoing.statusCode = 401;
      outgoing.setHeader('content-type', 'application/json');
      outgoing.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('bad server address');
    state.providerUrl = 'http://127.0.0.1:' + address.port;

    await deliverWebhook(pullRequestEvent(head));
    const job = await claim();
    await processJob(job!);
    const logged = error.mock.calls.flat().join('\n');
    error.mockRestore();
    expect(logged).toContain('failed at model: provider_credentials');
    expect(logged).toContain('Incorrect API key provided');
    expect((await history()).find((item) => item.id === job!.id)).toMatchObject({ status: 'failed', errorCode: 'provider_failed' });
    expect(loadFailureReason(job!.id)).toContain('Incorrect API key provided');
  });

  it('stores and publishes only the comment types the base config allows', async () => {
    const repo = repository();
    repo.write('.opengreptile/config.json', JSON.stringify({ commentTypes: ['logic'] }));
    repo.write('lib/rates.ts', 'export function calculateFinalRate() {\n  return 120;\n}\n');
    const base = repo.commit('baseline');
    repo.write('lib/rates.ts', "export function calculateFinalRate() {\n  return '120';\n}\n");
    const head = repo.commit('return the rate as a string');
    state.snapshot = { repositoryPath: repo.directory, base, head };
    const styleFinding = {
      ...contractFinding, line: 1, evidence: 'export function calculateFinalRate() {',
      severity: 'P2', category: 'style', title: 'Style only finding',
    };
    const inputs = await fakeProvider(() => ({
      summary: 'Changed the rate return type.', findings: [contractFinding, styleFinding], diagram: null, draftTests: null,
    }));

    await deliverWebhook(pullRequestEvent(head));
    const job = await claim();
    await processJob(job!);

    expect(inputs).toHaveLength(1);
    // The disabled type is enforced after validation, so it is absent from the
    // stored review (what the dashboard and the review body read) and from the
    // published review.
    const stored = loadReview(runKey(job!));
    expect(stored?.findings.map(({ title }) => title)).toEqual(['Rate is now a string']);
    expect(JSON.stringify(stored)).not.toContain('Style only finding');
    expect(JSON.stringify(state.publish.mock.calls)).not.toContain('Style only finding');
    expect(JSON.stringify(state.publish.mock.calls)).toContain('Rate is now a string');
  });

  it('skips a pull request that a filter matches, keeps the reason on the worker, and still reviews the next one', async () => {
    const repo = repository();
    repo.write('.opengreptile/config.json', JSON.stringify({
      filters: { labels: ['wip'], authors: ['dependabot*'], title: ['WIP*'] },
    }));
    repo.write('lib/config.ts', 'export const maxRetries = 3;\n');
    const base = repo.commit('baseline');
    repo.write('lib/config.ts', '// keep the retry allowance small\nexport const maxRetries = 3;\n');
    const skippedHead = repo.commit('comment on the retry allowance');
    state.snapshot = {
      repositoryPath: repo.directory, base, head: skippedHead,
      facts: { labels: ['wip'], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body', draft: false },
    };
    const inputs = await fakeProvider(() => ({ summary: 'Documented a constant.', findings: [], diagram: null, draftTests: null }));

    await deliverWebhook(pullRequestEvent(skippedHead, '2026-11-28T12:00:00Z', { labels: ['wip'] }));
    const skipped = await claim();
    expect(skipped).toMatchObject({ head: skippedHead });
    await processJob(skipped!);

    // No index, no model call, no publish: the filter decided before the review started.
    expect(inputs).toHaveLength(0);
    expect(state.publish).not.toHaveBeenCalled();
    expect(state.check).not.toHaveBeenCalled();
    const [filtered] = await history();
    expect(filtered).toMatchObject({ id: skipped!.id, status: 'filtered' });
    expect(filtered).not.toHaveProperty('findingCount');
    expect(loadFilterReason(skipped!.id)).toBe('label: wip');
    // The matched pattern is worker data; the coordinator holds the outcome only.
    const metadata = JSON.stringify(await convex.run((ctx) => ctx.db.query('reviewJobs').collect()));
    expect(metadata).not.toMatch(/wip|dependabot/);

    // Control: the same change without the label is reviewed normally.
    repo.write('lib/config.ts', '// keep the retry allowance small, again\nexport const maxRetries = 3;\n');
    const reviewedHead = repo.commit('comment again');
    // The label was removed from the pull request; the live facts are what the
    // preflight reads, so the rerun is reviewed (Codex review P2 on the Phase 2 PR).
    state.snapshot = {
      repositoryPath: repo.directory, base, head: reviewedHead,
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body', draft: false },
    };
    await deliverWebhook(pullRequestEvent(reviewedHead, '2026-11-28T12:05:00Z'));
    const reviewed = await claim();
    await processJob(reviewed!);
    expect(inputs).toHaveLength(1);
    const jobs = await history();
    expect(jobs.find((job) => job.id === reviewed!.id)).toMatchObject({ status: 'completed', findingCount: 0 });
    expect(loadFilterReason(reviewed!.id)).toBeUndefined();
  });
});

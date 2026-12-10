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
  snapshot: undefined as undefined | { repositoryPath: string; base: string; head: string },
  publish: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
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
  return {
    ...actual,
    fetchRepository: async (job: Job) => {
      if (!state.snapshot || state.snapshot.head !== job.head) throw new Error('unexpected fetch');
      return { ...state.snapshot, checks: [], previousDiscussion: { unresolved: [], feedback: [] } };
    },
    publishReview: state.publish,
  };
});

const { processJob, runKey } = await import('./jobs.ts');
const { request } = await import('./remote.ts');
const { receiveWebhook } = await import('./webhook.ts');
const { loadReview } = await import('./store.ts');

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

function pullRequestEvent(head: string, updatedAt = '2026-11-28T12:00:00Z') {
  return JSON.stringify({
    action: 'opened',
    number: 17,
    installation: { id: installationId },
    repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
    pull_request: { state: 'open', draft: false, head: { sha: head }, title: 'Fixture PR', updated_at: updatedAt },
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
  evidence: "return '120';", suggestion: null, suggestionIsReplacement: null,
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

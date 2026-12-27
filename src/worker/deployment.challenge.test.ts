/// <reference types="vite/client" />
// Challenge tests for T02 (independent review), same harness as deployment.test.ts.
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
  snapshots: new Map<string, {
    repositoryPath: string; base: string; head: string;
    facts: { labels: string[]; author?: string; baseBranch?: string; title?: string; description?: string; draft: boolean };
  }>(),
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
      const snapshot = state.snapshots.get(job.head);
      if (!snapshot) throw new Error('unexpected fetch');
      return { ...snapshot, policyRef: snapshot.base, checks: [], previousDiscussion: { unresolved: [], feedback: [] } };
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
  state.snapshots.clear();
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
    // The worker aborts a model call when a newer push supersedes it, so the body can end early.
    // That is expected: answer nothing and record nothing instead of rejecting unhandled.
    try {
      const chunks = [];
      for await (const chunk of incoming) chunks.push(chunk);
      const input = JSON.parse(JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content);
      inputs.push(input);
      outgoing.setHeader('content-type', 'application/json');
      outgoing.end(JSON.stringify({ message: { content: JSON.stringify(respond(input)) } }));
    } catch {
      if (!outgoing.headersSent) outgoing.destroy();
    }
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

// A sequence file keeps every fixture's head sha distinct.
let sequence = 0;
async function contractChange(extra: Record<string, string> = {}) {
  const repo = repository();
  for (const [path, text] of Object.entries(extra)) repo.write(path, text);
  repo.write('seq.txt', String(++sequence) + '\n');
  repo.write('lib/rates.ts', 'export function calculateFinalRate() {\n  return 120;\n}\n');
  repo.write('billing.ts', "import {calculateFinalRate} from './lib/rates';\nexport const cents = calculateFinalRate() + 5;\n");
  const base = repo.commit('baseline');
  repo.write('lib/rates.ts', "export function calculateFinalRate() {\n  return '120';\n}\n");
  const head = repo.commit('return the rate as a string');
  state.snapshots.set(head, {
    repositoryPath: repo.directory, base, head,
    facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fixture PR', description: 'Fixture body', draft: false },
  });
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


const emptyModel = () => ({ summary: 'ok', findings: [], diagram: null, draftTests: null });

describe('T02 challenge: queue invariants through the real routes', () => {
  it('supersedes an older head when a newer push arrives mid-run and publishes nothing for it', async () => {
    const head1 = await contractChange();
    const head2 = await contractChange();
    await fakeProvider(callerAwareModel);
    await deliverWebhook(pullRequestEvent(head1, '2026-11-28T12:00:00Z'));
    const stale = await claim(); // worker starts reviewing head1
    expect(stale).toMatchObject({ head: head1 });

    await deliverWebhook(pullRequestEvent(head2, '2026-11-28T12:05:00Z'));
    await processJob(stale!); // finishes its work against an outdated head
    expect(state.publish).not.toHaveBeenCalled();
    expect((await history()).find((job) => job.head === head1)).toMatchObject({ status: 'superseded' });

    const fresh = await claim();
    expect(fresh).toMatchObject({ head: head2 });
    await processJob(fresh!);
    expect(state.publish).toHaveBeenCalledOnce();
    expect((state.publish.mock.calls[0] as [Job])[0].head).toBe(head2);
    expect(await claim()).toBeNull();
  });

  it('never claims a queued older head once a newer one has been seen', async () => {
    const head1 = await contractChange();
    const head2 = await contractChange();
    await fakeProvider(callerAwareModel);
    await deliverWebhook(pullRequestEvent(head1, '2026-11-28T12:00:00Z'));
    await deliverWebhook(pullRequestEvent(head2, '2026-11-28T12:05:00Z'));
    expect(await claim()).toMatchObject({ head: head2 });
    expect(await claim()).toBeNull();
    expect((await history()).find((job) => job.head === head1)?.status).toBe('superseded');
  });

  it('drops an out-of-order, older webhook for a different head', async () => {
    const head1 = await contractChange();
    const head2 = await contractChange();
    await fakeProvider(callerAwareModel);
    await deliverWebhook(pullRequestEvent(head2, '2026-11-28T12:05:00Z'));
    await deliverWebhook(pullRequestEvent(head1, '2026-11-28T12:00:00Z'));
    expect(await history()).toHaveLength(1);
    expect(await claim()).toMatchObject({ head: head2 });
  });

  it('treats redeliveries with another action and later updated_at but the same head as the same job', async () => {
    const head = await contractChange();
    const inputs = await fakeProvider(callerAwareModel);
    await deliverWebhook(pullRequestEvent(head));
    await deliverWebhook(pullRequestEvent(head, '2026-11-28T12:30:00Z').replace('"opened"', '"synchronize"'));
    await deliverWebhook(pullRequestEvent(head, '2026-11-28T12:31:00Z').replace('"opened"', '"ready_for_review"'));
    expect(await history()).toHaveLength(1);
    await processJob((await claim())!);
    await deliverWebhook(pullRequestEvent(head, '2026-11-28T12:40:00Z').replace('"opened"', '"reopened"'));
    expect(await claim()).toBeNull();
    expect(inputs).toHaveLength(1);
    expect(state.publish).toHaveBeenCalledOnce();
  });

  it('rejects bad signatures and foreign installations without enqueueing, and never reviews an unclaimed draft', async () => {
    const head = await contractChange();
    const body = pullRequestEvent(head);
    const base = { bytes: Buffer.from(body), event: 'pull_request', secret: webhookSecret, allowedInstallationId: installationId };
    expect((await receiveWebhook({ ...base, signature: 'sha256=' + '0'.repeat(64) })).status).toBe(401);
    expect((await receiveWebhook({ ...base, signature: '' })).status).toBe(401);
    expect((await deliverWebhook(body.replace('"installation":{"id":44}', '"installation":{"id":45}'))).status).toBe(204);
    expect(await history()).toHaveLength(0);

    // A draft is enqueued with the flag (P2-04) and finishes as filtered without a
    // model call, so the default still ignores drafts. The live pull the worker
    // re-reads is the draft the webhook described.
    await fakeProvider(callerAwareModel);
    state.snapshots.get(head)!.facts.draft = true;
    expect((await deliverWebhook(body.replace('"draft":false', '"draft":true'))).status).toBe(204);
    const jobs = await history();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: 'queued', draft: true });
    const draft = await claim();
    await processJob(draft!);
    expect((await history())[0]).toMatchObject({ status: 'filtered', draft: true });
  });

  it('renews just before expiry, fails just after, and a stale lease cannot renew after reclaim', async () => {
    const head = await contractChange();
    await fakeProvider(callerAwareModel);
    vi.useFakeTimers({ toFake: ['Date'] });
    await deliverWebhook(pullRequestEvent(head));
    const first = await claim();
    vi.setSystemTime(Date.now() + 89_000);
    expect(await request('renew', { id: first!.id, lease: first!.lease })).toEqual({ ok: true });
    vi.setSystemTime(Date.now() + 89_000); // past the original lease, inside the renewed one
    expect(await claim()).toBeNull();
    vi.setSystemTime(Date.now() + 2_000); // renewed lease has now expired
    await expect(request('renew', { id: first!.id, lease: first!.lease })).rejects.toMatchObject({ code: 'job_changed' });
    const second = await claim();
    expect(second).toMatchObject({ id: first!.id, attempts: 2 });
    await expect(request('renew', { id: first!.id, lease: first!.lease })).rejects.toMatchObject({ code: 'job_changed' });
    expect(await request('renew', { id: second!.id, lease: second!.lease })).toEqual({ ok: true });
  });

  it('an expired-but-unreclaimed worker cannot publish or finish', async () => {
    const head = await contractChange();
    await fakeProvider(callerAwareModel);
    vi.useFakeTimers({ toFake: ['Date'] });
    await deliverWebhook(pullRequestEvent(head));
    const job = await claim();
    vi.setSystemTime(Date.now() + 91_000); // lease expired, nobody reclaimed yet
    await processJob(job!);
    expect(state.publish).not.toHaveBeenCalled();
    expect((await history())[0]).toMatchObject({ status: 'running', attempts: 1 });
    expect(await claim()).toMatchObject({ id: job!.id, attempts: 2 });
  });

  it('retries with exponential backoff and fails permanently after 5 attempts', async () => {
    const head = await contractChange();
    vi.useFakeTimers({ toFake: ['Date'] });
    await deliverWebhook(pullRequestEvent(head));
    for (let attempt = 1; attempt <= 5; attempt++) {
      const job = await claim();
      expect(job, 'attempt ' + attempt).toMatchObject({ attempts: attempt });
      const before = Date.now();
      await request('finish', { id: job!.id, lease: job!.lease, status: 'retry', errorCode: 'provider_unavailable' });
      const [stored] = await history();
      if (attempt < 5) {
        const delay = 5_000 * 2 ** (attempt - 1);
        expect(stored.status).toBe('queued');
        expect(await claim()).toBeNull();
        vi.setSystemTime(before + delay - 100);
        expect(await claim()).toBeNull();
        vi.setSystemTime(before + delay + 100); // writes are stamped a few ms after Date.now()
      } else {
        expect(stored).toMatchObject({ status: 'failed', errorCode: 'provider_unavailable' });
      }
    }
    vi.setSystemTime(Date.now() + 10 * 60_000);
    expect(await claim()).toBeNull();
    expect(state.publish).not.toHaveBeenCalled();
  });

  it('a job whose worker keeps dying is failed with lease_expired after 5 claims', async () => {
    const head = await contractChange();
    vi.useFakeTimers({ toFake: ['Date'] });
    await deliverWebhook(pullRequestEvent(head));
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await claim()).toMatchObject({ attempts: attempt });
      vi.setSystemTime(Date.now() + 91_000);
    }
    expect(await claim()).toBeNull();
    expect((await history())[0]).toMatchObject({ status: 'failed', errorCode: 'lease_expired', attempts: 5 });
  });

  it('a provider outage is reported as a retry, not a completed review', async () => {
    const head = await contractChange();
    const server = createServer((_in, out) => { out.statusCode = 503; out.end('down'); });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    state.providerUrl = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    vi.useFakeTimers({ toFake: ['Date'] });
    await deliverWebhook(pullRequestEvent(head));
    await processJob((await claim())!);
    expect(state.publish).not.toHaveBeenCalled();
    expect((await history())[0]).toMatchObject({ status: 'queued', attempts: 1 });
    expect(await claim()).toBeNull();
  });
});

describe('T02 challenge: review context', () => {
  it('does not use a caller from an ignored path as context (so no finding)', async () => {
    const head = await contractChange({ '.opengreptile/config.json': JSON.stringify({ ignorePatterns: 'billing.ts\n' }) });
    const inputs = await fakeProvider(callerAwareModel);
    await deliverWebhook(pullRequestEvent(head));
    await processJob((await claim())!);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].context?.map((entry) => entry.path) ?? []).not.toContain('billing.ts');
    expect(state.publish).not.toHaveBeenCalled();
    expect((await history())[0]).toMatchObject({ status: 'completed', findingCount: 0 });
  });

  it('control: the same PR with a non-ignoring config does retrieve the caller', async () => {
    const head = await contractChange({ '.opengreptile/config.json': JSON.stringify({ strictness: 2 }) });
    const inputs = await fakeProvider(callerAwareModel);
    await deliverWebhook(pullRequestEvent(head));
    await processJob((await claim())!);
    expect(inputs[0].context?.map((entry) => entry.path)).toContain('billing.ts');
    expect(state.publish).toHaveBeenCalledOnce();
  });

  it('an unrelated file sharing no symbol with the change is not retrieved', async () => {
    const head = await contractChange({ 'unrelated.ts': "export const greeting = 'hello world';\n" });
    const inputs = await fakeProvider(emptyModel);
    await deliverWebhook(pullRequestEvent(head));
    await processJob((await claim())!);
    expect(inputs[0].context?.map((entry) => entry.path) ?? []).not.toContain('unrelated.ts');
  });
});

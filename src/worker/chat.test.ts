import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job, StoredReview } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
const mocks = vi.hoisted(() => ({ request: vi.fn(), fetchRepository: vi.fn(), reviewDefaults: vi.fn((): Array<{ ignorePatterns: string }> => []) }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
  defaultProvider: 'ollama',
  getProvider: () => ({ kind: 'ollama', model: 'fixture', baseUrl: 'http://model.invalid' }),
}));
vi.mock('./remote.ts', () => ({ request: mocks.request, listJobs: mocks.request }));
vi.mock('./github.ts', () => ({ fetchRepository: mocks.fetchRepository, WorkerError: class extends Error {} }));
vi.mock('./store.ts', () => ({ settingsFor: () => ({}), reviewDefaults: mocks.reviewDefaults }));

import { answerForReview } from './chat.ts';
import { updateSemanticIndex } from './semantic.ts';

// Shares no keyword with the diff or the question; only the embedder links it.
const MARKER = 'settleMonthlyBooks7f3a';
const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'Acme', repo: 'App', number: 7,
  head: '', installationId: 1, status: 'completed', createdAt: 0,
};
const review = { summary: 'Rate type changed.', verdict: 'clean', confidence: 4, findings: [], outsideDiff: [] } as unknown as StoredReview;
const envKeys = ['EMBEDDING_PROVIDER', 'EMBEDDING_BASE_URL', 'EMBEDDING_API_KEY', 'EMBEDDING_MODEL'];
let saved: Record<string, string | undefined> = {};
let repositoryPath = '';
let traffic: Array<{ url: string; body: string }> = [];
let modelInputs: Array<{ sourceContext?: Array<{ path: string; content: string }> }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.reviewDefaults.mockReturnValue([]);
  saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  state.dataDir = mkdtempSync(join(tmpdir(), 'worker-chat-'));
  repositoryPath = mkdtempSync(join(tmpdir(), 'worker-chat-repo-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: repositoryPath, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  writeFileSync(join(repositoryPath, 'rates.ts'), 'export function calculateFinalRate() {\n  return 120;\n}\n');
  writeFileSync(join(repositoryPath, 'ledger.ts'), `// reconcile journal balances\nconst ${MARKER} = (entries) => entries.length;\n`);
  git('add', '.');
  git('commit', '--quiet', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  writeFileSync(join(repositoryPath, 'rates.ts'), "export function calculateFinalRate() {\n  return '120';\n}\n");
  git('commit', '--quiet', '-am', 'head');
  const head = git('rev-parse', 'HEAD');
  job.head = head;
  mocks.fetchRepository.mockResolvedValue({ repositoryPath, base, head, policyRef: base, checks: [], previousDiscussion: {} });
  mocks.request.mockResolvedValue({ ok: true });
  traffic = [];
  modelInputs = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    traffic.push({ url, body: String(init.body) });
    if (url.endsWith('/api/embed')) {
      // Money-related text points one way, everything else the other.
      const embeddings = body.input.map((text: string) => /rate|pricing|journal|balance/i.test(text) ? [1, 0.05] : [0.05, 1]);
      return Response.json({ embeddings });
    }
    modelInputs.push(JSON.parse(body.messages.at(-1).content));
    return Response.json({ message: { content: JSON.stringify({ answer: 'answer' }) } });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(state.dataDir, { recursive: true, force: true });
  rmSync(repositoryPath, { recursive: true, force: true });
});

describe('PR chat and code tour on the worker', () => {
  it('use hybrid retrieval from worker-local indexes and send nothing to Convex', async () => {
    process.env.EMBEDDING_PROVIDER = 'ollama';
    process.env.EMBEDDING_BASE_URL = 'http://embeddings.invalid:11434';
    await updateSemanticIndex(job.owner, job.repo, await mocks.fetchRepository());

    const signal = new AbortController().signal;
    await expect(answerForReview(job, review, { question: 'What else depends on pricing?' }, signal)).resolves.toBe('answer');
    await expect(answerForReview(job, review, { tour: true }, signal)).resolves.toBe('answer');

    expect(modelInputs).toHaveLength(2);
    for (const input of modelInputs) {
      expect(input.sourceContext?.map(({ path }) => path)).toContain('ledger.ts');
    }
    // Source went only to the configured embedding endpoint and the model; never to the coordinator.
    expect(traffic.every(({ url }) => url === 'http://embeddings.invalid:11434/api/embed' || url === 'http://model.invalid/api/chat')).toBe(true);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('answers from keyword search only, without calling an embedder, when none is configured', async () => {
    const signal = new AbortController().signal;
    await expect(answerForReview(job, review, { question: 'What else depends on pricing?' }, signal)).resolves.toBe('answer');
    expect(traffic.map(({ url }) => url)).toEqual(['http://model.invalid/api/chat']);
    expect(JSON.stringify(modelInputs)).not.toContain(MARKER);
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it('keeps files the dashboard ignores away from the embedder and the model', async () => {
    process.env.EMBEDDING_PROVIDER = 'ollama';
    process.env.EMBEDDING_BASE_URL = 'http://embeddings.invalid:11434';
    mocks.reviewDefaults.mockReturnValue([{ ignorePatterns: 'ledger.ts' }]);
    await updateSemanticIndex(job.owner, job.repo, await mocks.fetchRepository());

    const signal = new AbortController().signal;
    await expect(answerForReview(job, review, { question: 'What else depends on pricing?' }, signal)).resolves.toBe('answer');

    expect(traffic.length).toBeGreaterThan(0);
    expect(traffic.map(({ body }) => body).join('\n')).not.toContain(MARKER);
  });
});

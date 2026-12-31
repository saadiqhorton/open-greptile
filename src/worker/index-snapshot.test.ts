import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job, StoredReview } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
const mocks = vi.hoisted(() => ({ request: vi.fn(), fetchRepository: vi.fn() }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
  defaultProvider: 'ollama',
  mode: 'preview',
  getProvider: () => ({ kind: 'ollama', model: 'fixture', baseUrl: 'http://model.invalid' }),
}));
vi.mock('./remote.ts', () => ({ request: mocks.request }));
vi.mock('./github.ts', () => ({
  publishReview: vi.fn(),
  answerThread: vi.fn(),
  fetchRepository: mocks.fetchRepository,
  pullRequestCommitFiles: vi.fn(async () => []),
  WorkerError: class extends Error {},
}));
vi.mock('./store.ts', () => ({
  getKnowledge: () => undefined,
  reviewFeedback: () => [],
  takeReviewInstructions: () => undefined,
  takeReviewTier: () => undefined,
  saveReviewTier: () => undefined,
  listFeedbackVotes: () => [],
  settingsFor: () => ({}),
  reviewDefaults: () => [],
  priorReviewCount: () => 0,
  saveReview: vi.fn(),
  saveBadge: vi.fn(),
  saveOverview: vi.fn(),
  saveTimings: vi.fn(),
  saveFilterReason: vi.fn(),
  clearFilterReason: vi.fn(),
  saveFailureReason: vi.fn(),
  clearFailureReason: vi.fn(),
  loadFailureReason: () => undefined,
  saveFindingStates: vi.fn(),
  listFindingStates: () => [],
  deleteFindingStatesByPrefix: () => 0,
  isPreferenceKeyManual: () => false,
  savePreferences: vi.fn(),
  listPreferences: () => [],
  purgeReviewsBefore: () => 0,
  getWorkerSetting: () => undefined,
}));

import { answerForReview } from './chat.ts';
import { processJob } from './jobs.ts';
import { searchSemantic, snapshotKey, updateSemanticIndex } from './semantic.ts';

// T09: two pull requests of one repository are reviewed at different heads and then asked about in the
// dashboard. The keyword and semantic indexes are one file per repository, so each request must read
// only the rows of its own snapshot instead of whatever head synced last.

const ALPHA = 'export function alphaWidgetRate() {\n  return 120;\n}\n';
const BETA = 'export function betaWidgetTotal() {\n  return 240;\n}\n';
const envKeys = ['EMBEDDING_PROVIDER', 'EMBEDDING_BASE_URL', 'EMBEDDING_API_KEY', 'EMBEDDING_MODEL'];
let saved: Record<string, string | undefined> = {};
let repositoryPath = '';
let base = '';
let heads: { alpha: string; beta: string } = { alpha: '', beta: '' };
let fillerHeads: string[] = [];
let modelInputs: Array<Record<string, unknown>> = [];

const review = {
  summary: 'No regressions found.', verdict: 'clean', confidence: 4, findings: [], outsideDiff: [],
} as unknown as StoredReview;

const jobFor = (number: number, head: string): Job => ({
  id: `job-${number}`, lease: 'lease', generation: 1, owner: 'Acme', repo: 'App', number, head,
  installationId: 1, status: 'running', createdAt: 0,
});

beforeEach(() => {
  vi.clearAllMocks();
  saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  process.env.EMBEDDING_PROVIDER = 'ollama';
  process.env.EMBEDDING_BASE_URL = 'http://embeddings.invalid:11434';
  state.dataDir = mkdtempSync(join(tmpdir(), 'worker-snapshot-'));
  repositoryPath = mkdtempSync(join(tmpdir(), 'worker-snapshot-repo-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: repositoryPath, encoding: 'utf8' }).trim();
  const write = (path: string, text: string) => {
    mkdirSync(join(repositoryPath, path, '..'), { recursive: true });
    writeFileSync(join(repositoryPath, path), text);
  };
  git('init', '--quiet');
  write('shared.ts', 'export const sharedHelper = 1;\n');
  // Shares no keyword with any question or diff below, so only the semantic index can return it.
  write('books.ts', '// reconcile journal balances at month end\nconst settleMonthlyBooks7f3a = (entries) => entries.length;\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'base');
  base = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', '-b', 'alpha');
  write('alpha-only.ts', ALPHA);
  git('add', '.');
  git('commit', '--quiet', '-m', 'alpha');
  const alpha = git('rev-parse', 'HEAD');
  git('checkout', '--quiet', base);
  git('checkout', '--quiet', '-b', 'beta');
  write('beta-only.ts', BETA);
  git('add', '.');
  git('commit', '--quiet', '-m', 'beta');
  heads = { alpha, beta: git('rev-parse', 'HEAD') };
  // Nine further heads on top of alpha, used to push an indexed snapshot out of the retention window.
  git('checkout', '--quiet', 'alpha');
  fillerHeads = [];
  for (let index = 0; index < 9; index++) {
    write(`filler${index}.ts`, `export const filler${index} = ${index};\n`);
    git('add', '.');
    git('commit', '--quiet', '-m', 'filler ' + index);
    fillerHeads.push(git('rev-parse', 'HEAD'));
  }

  mocks.fetchRepository.mockImplementation(async (job: Job) => ({
    repositoryPath, base, policyRef: base, head: job.head, checks: [],
    previousDiscussion: { unresolved: [], feedback: [] },
  }));
  mocks.request.mockResolvedValue({ ok: true });
  modelInputs = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.endsWith('/api/embed')) {
      // No notion of meaning: every chunk matches equally, so a leaked row would always be retrieved.
      return Response.json({ embeddings: body.input.map(() => [1, 0.5]) });
    }
    if (url.endsWith('/api/chat')) {
      const input = JSON.parse(body.messages.at(-1).content);
      modelInputs.push(input);
      const content = 'question' in input
        ? { answer: 'answer' }
        : { summary: 'No regressions found.', findings: [], diagram: null, draftTests: null };
      return Response.json({ message: { content: JSON.stringify(content) } });
    }
    throw new Error('unexpected url ' + url);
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

const ask = async (job: Job) => {
  await answerForReview(job, review, { question: `where is ${job.head === heads.alpha ? 'alphaWidgetRate' : 'betaWidgetTotal'} computed?` }, new AbortController().signal);
  return JSON.stringify(modelInputs.at(-1));
};

describe('two heads of one repository on the worker', () => {
  it('gives each concurrent review and chat only its own head\'s source', async () => {
    // Both heads of one repository interleave through the shared per-repository index files.
    await Promise.all([processJob(jobFor(1, heads.alpha)), processJob(jobFor(2, heads.beta))]);
    expect(mocks.request.mock.calls.filter(([endpoint]) => endpoint === 'finish').map(([, body]) => body.status))
      .toEqual(['completed', 'completed']);

    modelInputs.length = 0;
    const forAlpha = await ask(jobFor(1, heads.alpha));
    const forBeta = await ask(jobFor(2, heads.beta));
    expect(forAlpha).toContain('alpha-only.ts');
    expect(forAlpha).not.toContain('beta-only.ts');
    expect(forAlpha).not.toContain('betaWidgetTotal');
    expect(forBeta).toContain('beta-only.ts');
    expect(forBeta).not.toContain('alpha-only.ts');
    expect(forBeta).not.toContain('alphaWidgetRate');
  });

  it('answers from a head that was never indexed, without borrowing another head\'s chunks', async () => {
    await processJob(jobFor(1, heads.alpha));
    modelInputs.length = 0;
    const forBeta = await ask(jobFor(2, heads.beta));
    // The question fills its own snapshot before searching, so its own head still gets semantic context.
    expect(forBeta).toContain('beta-only.ts');
    expect(forBeta).not.toContain('alpha-only.ts');
    expect(forBeta).not.toContain('alphaWidgetRate');
  });

  it('rebuilds an evicted snapshot instead of answering from keyword search alone', async () => {
    await processJob(jobFor(1, heads.alpha));
    // Newer snapshots of the same repository push the reviewed one out of the retention window.
    for (const head of fillerHeads) {
      await updateSemanticIndex('Acme', 'App', { repositoryPath, base, policyRef: base, head });
    }
    expect(await searchSemantic('Acme', 'App', 'widget', 8, { snapshot: snapshotKey(heads.alpha) })).toEqual([]);

    modelInputs.length = 0;
    const forAlpha = await ask(jobFor(1, heads.alpha));
    expect(forAlpha).toContain('alpha-only.ts');
    expect(forAlpha).not.toContain('beta-only.ts');
    // Keyword search cannot reach books.ts from this question or from the diff, so this snippet is the
    // semantic index of the snapshot the question rebuilt.
    expect(forAlpha).toContain('books.ts');
  });
});

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  fetchRepository: vi.fn(),
  review: vi.fn(),
}));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
  defaultProvider: 'ollama',
  mode: 'preview',
  getProvider: () => ({ kind: 'ollama', model: 'fixture' }),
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
vi.mock('../review/index.ts', () => ({
  runReview: mocks.review,
  reviewPreflight: async () => undefined,
  ReviewEngineError: class extends Error {},
}));

import { processJob } from './jobs.ts';
import { searchSemantic, configuredEmbedder, semanticIndexPath, snapshotKey } from './semantic.ts';

const MARKER = 'privateChunkMarker7f3a';
const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'Acme', repo: 'App', number: 7,
  head: '', installationId: 1, status: 'running', createdAt: 0,
};
const envKeys = ['OPENAI_API_KEY', 'EMBEDDING_PROVIDER', 'EMBEDDING_BASE_URL', 'EMBEDDING_API_KEY', 'EMBEDDING_MODEL'];
let saved: Record<string, string | undefined> = {};
let repositoryPath = '';
let embeddingRequests: Array<{ url: string; body: { model: string; input: string[] } }> = [];
const vectors: number[][] = [];

beforeEach(() => {
  vi.clearAllMocks();
  saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) delete process.env[key];
  state.dataDir = mkdtempSync(join(tmpdir(), 'worker-semantic-'));
  repositoryPath = mkdtempSync(join(tmpdir(), 'worker-semantic-repo-'));
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: repositoryPath, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  writeFileSync(join(repositoryPath, 'billing.ts'), `export function ${MARKER}() {\n  return 'private source line';\n}\n`);
  writeFileSync(join(repositoryPath, 'util.ts'), 'export const helper = 1;\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'fixture');
  const head = git('rev-parse', 'HEAD');
  job.head = head;
  mocks.fetchRepository.mockResolvedValue({
    repositoryPath, base: head, policyRef: head, head, checks: [],
    previousDiscussion: { unresolved: [], feedback: [] },
  });
  mocks.review.mockResolvedValue({ summary: 'ok', findings: [], outsideDiff: [], filesReviewed: 1 });
  mocks.request.mockResolvedValue({ ok: true });
  embeddingRequests = [];
  vectors.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    embeddingRequests.push({ url, body });
    const embeddings = body.input.map((_: string, index: number) => [0.125 + index, 0.5, 0.75]);
    vectors.push(...embeddings);
    return Response.json({ embeddings });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(state.dataDir, { recursive: true, force: true });
  rmSync(repositoryPath, { recursive: true, force: true });
});

function indexedChunks() {
  const db = new DatabaseSync(semanticIndexPath(job.owner, job.repo));
  try {
    return db.prepare(
      'SELECT f.path AS path, c.content AS content FROM snapshot_files f JOIN semantic_chunks c ON c.oid = f.oid ORDER BY f.path, c.start',
    ).all() as Array<{ path: string; content: string }>;
  } finally {
    db.close();
  }
}

describe('semantic index on the worker', () => {
  it('keeps chunk text and embeddings on the worker and sends only metadata to Convex', async () => {
    process.env.EMBEDDING_PROVIDER = 'ollama';
    process.env.EMBEDDING_BASE_URL = 'http://embeddings.invalid:11434';
    await processJob(job);

    // The index was built in the worker data dir and holds the private source.
    expect(semanticIndexPath(job.owner, job.repo)).toBe(join(state.dataDir, 'index', 'acme.app.semantic.sqlite'));
    const chunks = indexedChunks();
    expect(chunks.map((chunk) => chunk.path)).toEqual(['billing.ts', 'util.ts']);
    expect(chunks[0].content).toContain(MARKER);
    // Source went only to the configured embedding endpoint.
    expect(embeddingRequests.length).toBeGreaterThan(0);
    expect(embeddingRequests.every(({ url }) => url === 'http://embeddings.invalid:11434/api/embed')).toBe(true);
    expect(JSON.stringify(embeddingRequests)).toContain(MARKER);

    // Every coordinator call is metadata only.
    expect(mocks.request.mock.calls.map(([endpoint]) => endpoint)).toEqual(['renew', 'finish']);
    const coordinatorTraffic = JSON.stringify(mocks.request.mock.calls);
    expect(coordinatorTraffic).not.toContain(MARKER);
    expect(coordinatorTraffic).not.toContain('private source line');
    expect(coordinatorTraffic).not.toContain('semantic');
    for (const vector of vectors) {
      for (const value of vector) expect(coordinatorTraffic).not.toContain(String(value));
    }
    expect(mocks.request).toHaveBeenLastCalledWith('finish', {
      id: 'job', lease: 'lease', status: 'completed', findingCount: 0,
      severityCounts: { p0: 0, p1: 0, p2: 0 }, reviewId: undefined,
    });

    // The query helper reads the same local index.
    const hits = await searchSemantic(job.owner, job.repo, 'billing source', 1, { snapshot: snapshotKey(job.head) });
    expect(hits).toHaveLength(1);
    expect(coordinatorTraffic).toBe(JSON.stringify(mocks.request.mock.calls));
  });

  it('does nothing and calls no provider when EMBEDDING_PROVIDER is unset', async () => {
    await processJob(job);
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(semanticIndexPath(job.owner, job.repo))).toBe(false);
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed' }));
    expect(await searchSemantic(job.owner, job.repo, 'billing', 8, { snapshot: snapshotKey(job.head) })).toEqual([]);
  });

  it('logs and completes the review when the embedding provider fails', async () => {
    process.env.EMBEDDING_PROVIDER = 'ollama';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('down', { status: 503 })));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processJob(job);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('provider_unavailable'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(MARKER);
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed' }));
    expect(await searchSemantic(job.owner, job.repo, 'billing', 8, { snapshot: snapshotKey(job.head) })).toEqual([]);
  });

  it('disables indexing with a warning on an invalid provider setting', async () => {
    process.env.EMBEDDING_PROVIDER = 'openai';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await processJob(job);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed' }));
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('warns once when an embedding key would be sent over cleartext http to a non-local host', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cleartextWarnings = () => warn.mock.calls.filter(([line]) => String(line).includes('cleartext http'));
    process.env.EMBEDDING_PROVIDER = 'ollama';
    process.env.EMBEDDING_API_KEY = 'cloud-key';
    process.env.EMBEDDING_BASE_URL = 'http://gpu.example.test:11434';
    // main.ts reads the settings at startup; the first request repeats it at most once.
    expect(configuredEmbedder()).toBeDefined();
    expect(configuredEmbedder()).toBeDefined();
    expect(cleartextWarnings()).toHaveLength(1);
    expect(String(cleartextWarnings()[0][0])).toContain('gpu.example.test:11434');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('cloud-key');

    warn.mockClear();
    process.env.EMBEDDING_BASE_URL = 'https://gpu.example.test:11434';
    configuredEmbedder();
    process.env.EMBEDDING_BASE_URL = 'http://127.0.0.1:11434';
    configuredEmbedder();
    // A cleartext URL with no key sends no secret, so it stays quiet.
    delete process.env.EMBEDDING_API_KEY;
    process.env.EMBEDDING_BASE_URL = 'http://gpu.example.test:11434';
    configuredEmbedder();
    expect(cleartextWarnings()).toEqual([]);
  });
});

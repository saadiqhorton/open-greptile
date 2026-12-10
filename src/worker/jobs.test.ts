import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from './types.ts';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  publish: vi.fn(),
  syncDescription: vi.fn(),
  answerThread: vi.fn(),
  save: vi.fn(),
  saveBadge: vi.fn(),
  review: vi.fn(),
  settings: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock('node:fs', () => ({ mkdirSync: vi.fn() }));
vi.mock('./config.ts', () => ({ dataDir: '/tmp', getProvider: vi.fn() }));
vi.mock('./remote.ts', () => ({ request: mocks.request }));
vi.mock('./github.ts', () => ({
  publishReview: mocks.publish,
  syncSummaryDescription: mocks.syncDescription,
  answerThread: mocks.answerThread,
  fetchRepository: mocks.fetch,
  WorkerError: class extends Error {},
}));
vi.mock('./store.ts', () => ({
  getKnowledge: () => 'Private repo rule',
  reviewFeedback: () => [],
  settingsFor: mocks.settings,
  saveReview: mocks.save,
  saveBadge: mocks.saveBadge,
  saveOverview: vi.fn(),
}));
vi.mock('../review/index.ts', () => ({
  runReview: mocks.review,
  ReviewEngineError: class extends Error {},
}));

import { processJob } from './jobs.ts';

const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'acme', repo: 'app', number: 42,
  head: '1'.repeat(40), installationId: 1, status: 'running', createdAt: 0,
};
const finding = {
  severity: 'P1', path: 'src/private.ts', body: 'private code and finding',
  title: 'Bad total', side: 'RIGHT', line: 12,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'preview' });
  mocks.fetch.mockResolvedValue({
    repositoryPath: '/tmp/private', base: '0'.repeat(40), head: job.head,
    previousDiscussion: { unresolved: [], feedback: [] },
  });
  mocks.review.mockResolvedValue({
    summary: 'Private summary', verdict: 'findings', findings: [finding], outsideDiff: [],
    diff: { files: [{ path: 'src/private.ts', status: 'M', additions: 1, deletions: 1, patch: 'diff --git a/src/private.ts b/src/private.ts\n+private diff line that must stay local' }], skipped: 0 },
  });
  mocks.request.mockResolvedValue({ ok: true });
  mocks.publish.mockResolvedValue(12);
});

describe('worker and coordinator boundary', () => {
  it('stores review content on the worker and reports only counts to Convex', async () => {
    await processJob(job);
    expect(mocks.save).toHaveBeenCalledWith('job:1', expect.objectContaining({
      findings: [finding],
      // The reviewed diff is stored on the worker so the dashboard can show it (P1-01).
      diff: expect.objectContaining({ files: [expect.objectContaining({ path: 'src/private.ts', status: 'M' })] }),
    }));
    expect(mocks.saveBadge).toHaveBeenCalledWith('acme', 'app', 42, { verdict: 'findings', findings: 1, highest: 'P1' });
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls).toEqual([
      ['renew', { id: 'job', lease: 'lease' }],
      ['finish', {
        id: 'job', lease: 'lease', status: 'completed', findingCount: 1,
        severityCounts: { p0: 0, p1: 1, p2: 0 }, reviewId: undefined,
      }],
    ]);
    // No patch, source line or finding text crosses to the coordinator, not even inside a summary.
    const coordinatorTraffic = JSON.stringify(mocks.request.mock.calls);
    expect(coordinatorTraffic).not.toContain('private diff line');
    expect(coordinatorTraffic).not.toContain('diff --git');
    expect(coordinatorTraffic).not.toContain('src/private.ts');
  });

  it('keeps clean automatic PRs quiet and reports a completed job', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    mocks.review.mockResolvedValue({ summary: 'Clean', findings: [], outsideDiff: [] });
    await processJob(job);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ findingCount: 0, status: 'completed' }));
  });

  it('refreshes the PR description for a clean automatic review that has a description summary', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    mocks.review.mockResolvedValue({
      summary: 'Clean', findings: [], outsideDiff: [],
      summarySettings: { sections: {}, target: 'description' },
    });
    await processJob(job);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.syncDescription).toHaveBeenCalledWith(job, expect.objectContaining({ summary: 'Clean' }), expect.any(Function));
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed', findingCount: 0 }));
  });

  it('publishes directly to GitHub only in automatic mode', async () => {
    mocks.settings.mockReturnValue({ provider: 'openai', mode: 'automatic' });
    await processJob(job);
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed', reviewId: 12 }));
  });
});

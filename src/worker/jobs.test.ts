import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from './types.ts';

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  publish: vi.fn(),
  reportCheck: vi.fn(),
  supersedeCheck: vi.fn(),
  syncDescription: vi.fn(),
  answerThread: vi.fn(),
  save: vi.fn(),
  saveBadge: vi.fn(),
  timings: vi.fn(),
  review: vi.fn(),
  preflight: vi.fn(),
  filterReason: vi.fn(),
  clearReason: vi.fn(),
  failureReason: vi.fn(),
  clearFailureReason: vi.fn(),
  settings: vi.fn(),
  fetch: vi.fn(),
  semanticIndex: vi.fn(),
  saveFindingStates: vi.fn(),
  listFindingStates: vi.fn(),
  deleteFindingStatesByPrefix: vi.fn(),
  savePreferences: vi.fn(),
  listPreferences: vi.fn(),
  isPreferenceKeyManual: vi.fn(),
  purgeReviewsBefore: vi.fn(),
  getWorkerSetting: vi.fn(),
  storedReviewIds: vi.fn((): unknown[] => []),
  loadReview: vi.fn(),
  commitFiles: vi.fn(async (): Promise<unknown[]> => []),
  fileChangedSince: vi.fn(async (): Promise<boolean> => false),
  flowcheck: vi.fn(),
  eventFor: vi.fn(),
  reviewDefaults: vi.fn((): unknown[] => []),
}));
vi.mock('node:fs', () => ({ mkdirSync: vi.fn() }));
vi.mock('./config.ts', () => ({ dataDir: '/tmp', getProvider: vi.fn() }));
vi.mock('./api-v1/rules-store.ts', async (importOriginal) => ({ ...await importOriginal<typeof import('./api-v1/rules-store.ts')>(), listStoredRules: () => [] }));
vi.mock('./remote.ts', () => ({ request: mocks.request }));
vi.mock('./github.ts', () => ({
  publishReview: mocks.publish,
  syncSummaryDescription: mocks.syncDescription,
  reportReviewCheck: mocks.reportCheck,
  supersedeReviewCheckFor: mocks.supersedeCheck,
  answerThread: mocks.answerThread,
  pullRequestCommitFiles: mocks.commitFiles,
  fileChangedSince: mocks.fileChangedSince,
  reactToPull: vi.fn(async () => {}),
  fetchRepository: mocks.fetch,
  WorkerError: class extends Error {
    code: string;
    retry: boolean;
    constructor(code: string, retry = false) {
      super(code);
      this.code = code;
      this.retry = retry;
    }
  },
}));
vi.mock('./store.ts', () => ({
  getKnowledge: () => 'Private repo rule',
  reviewFeedback: () => [],
  takeReviewInstructions: () => undefined,
  takeReviewTier: () => undefined,
  saveReviewTier: () => undefined,
  storedReviewIds: mocks.storedReviewIds,
  loadReview: mocks.loadReview,
  listFeedbackVotes: () => [],
  settingsFor: mocks.settings,
  reviewDefaults: mocks.reviewDefaults,
  priorReviewCount: () => 0,
  saveReview: mocks.save,
  saveBadge: mocks.saveBadge,
  saveTimings: mocks.timings,
  saveOverview: vi.fn(),
  saveFilterReason: mocks.filterReason,
  clearFilterReason: mocks.clearReason,
  saveFailureReason: mocks.failureReason,
  clearFailureReason: mocks.clearFailureReason,
  saveFindingStates: mocks.saveFindingStates,
  listFindingStates: mocks.listFindingStates,
  deleteFindingStatesByPrefix: mocks.deleteFindingStatesByPrefix,
  savePreferences: mocks.savePreferences,
  listPreferences: mocks.listPreferences,
  isPreferenceKeyManual: mocks.isPreferenceKeyManual,
  purgeReviewsBefore: mocks.purgeReviewsBefore,
  getWorkerSetting: mocks.getWorkerSetting,
}));
vi.mock('./semantic.ts', () => ({
  keywordIndexPath: (owner: string, repo: string) => `/tmp/index/${owner.toLowerCase()}.${repo.toLowerCase()}.sqlite`,
  semanticRetriever: () => undefined,
  snapshotKey: (head: string) => head,
  updateSemanticIndex: mocks.semanticIndex,
}));
vi.mock('../review/index.ts', () => ({
  runReview: mocks.review,
  reviewPreflight: mocks.preflight,
  ReviewEngineError: class extends Error {},
}));
vi.mock('./flowcheck-hook.ts', () => ({ runFlowcheckForJob: mocks.flowcheck }));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({ eventFor: mocks.eventFor }),
}));

import { cancelActiveReviewForPull, learnFromClosedPull, processJob, reviewProgress } from './jobs.ts';
import { liveModelKey, liveModelSnapshot } from './live-model.ts';

const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'acme', repo: 'app', number: 42,
  head: '1'.repeat(40), installationId: 1, status: 'running', createdAt: 0,
};
const finding = {
  severity: 'P1', path: 'src/private.ts', body: 'private code and finding',
  title: 'Bad total', side: 'RIGHT', line: 12,
};

// The durable preview gate reads process env directly, so tests that opt in must
// leave the variables exactly as they found them for the rest of the file.
const savedEnv = { engine: process.env.REVIEW_ENGINE, plan: process.env.OPENCODE_PLAN };
const enableDurablePreview = () => {
  process.env.REVIEW_ENGINE = 'pi-durable-preview';
  process.env.OPENCODE_PLAN = 'go';
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.REVIEW_ENGINE;
  delete process.env.OPENCODE_PLAN;
  mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'preview' });
  mocks.fetch.mockResolvedValue({
    repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
    previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false },
    facts: { labels: ['wip'], author: 'octocat', baseBranch: 'main', title: 'Fix the total', description: 'Body', draft: false },
  });
  mocks.review.mockResolvedValue({
    summary: 'Private summary', verdict: 'findings', findings: [finding], outsideDiff: [],
    diff: { files: [{ path: 'src/private.ts', status: 'M', additions: 1, deletions: 1, patch: 'diff --git a/src/private.ts b/src/private.ts\n+private diff line that must stay local' }], skipped: 0 },
  });
  mocks.request.mockResolvedValue({ ok: true });
  mocks.flowcheck.mockResolvedValue({
    flowcheckStatus: 'passed', flowcheckFlowCount: 2, flowcheckPassedCount: 2,
  });
  mocks.eventFor.mockReturnValue('synchronize');
  mocks.publish.mockResolvedValue(12);
  mocks.preflight.mockResolvedValue(undefined);
  // Memory: no prior findings, no learned preferences, no retention override.
  mocks.listFindingStates.mockReturnValue([]);
  mocks.listPreferences.mockReturnValue([]);
  mocks.deleteFindingStatesByPrefix.mockReturnValue(0);
  mocks.isPreferenceKeyManual.mockReturnValue(false);
  mocks.purgeReviewsBefore.mockReturnValue(0);
  mocks.getWorkerSetting.mockReturnValue(undefined);
  delete process.env.REVIEW_RETENTION_DAYS;
});

afterEach(() => {
  // Leave the durable gate exactly as this file found it for the other suites.
  if (savedEnv.engine === undefined) delete process.env.REVIEW_ENGINE;
  else process.env.REVIEW_ENGINE = savedEnv.engine;
  if (savedEnv.plan === undefined) delete process.env.OPENCODE_PLAN;
  else process.env.OPENCODE_PLAN = savedEnv.plan;
});

afterEach(() => {
  // Leave the durable gate exactly as this file found it for the other suites.
  if (savedEnv.engine === undefined) delete process.env.REVIEW_ENGINE;
  else process.env.REVIEW_ENGINE = savedEnv.engine;
  if (savedEnv.plan === undefined) delete process.env.OPENCODE_PLAN;
  else process.env.OPENCODE_PLAN = savedEnv.plan;
});

describe('worker and coordinator boundary', () => {
  it('stores review content on the worker and reports only counts to Convex', async () => {
    await processJob(job);
    expect(mocks.save).toHaveBeenCalledWith('job:1', expect.objectContaining({
      findings: [finding],
      // The reviewed diff is stored on the worker so the dashboard can show it (P1-01).
      diff: expect.objectContaining({ files: [expect.objectContaining({ path: 'src/private.ts', status: 'M' })] }),
    }), { repo: 'acme/app', number: 42 });
    expect(mocks.saveBadge).toHaveBeenCalledWith('acme', 'app', 42, { verdict: 'findings', findings: 1, highest: 'P1' });
    expect(mocks.publish).not.toHaveBeenCalled();
    const finish = mocks.request.mock.calls.find(([route]) => route === 'finish')?.[1];
    expect(finish).toMatchObject({
      id: 'job', lease: 'lease', status: 'completed', findingCount: 1,
      severityCounts: { p0: 0, p1: 1, p2: 0 }, reviewId: undefined,
    });
    // Only the explicit metadata contract may cross this privacy boundary.
    expect(Object.keys(finish).sort()).toEqual([
      'findingCount', 'flowcheckFlowCount', 'flowcheckPassedCount', 'flowcheckStatus',
      'id', 'lease', 'reviewId', 'severityCounts', 'status',
    ]);
    // No patch, source line or finding text crosses to the coordinator, not even inside a summary.
    const coordinatorTraffic = JSON.stringify(mocks.request.mock.calls);
    expect(coordinatorTraffic).not.toContain('private diff line');
    expect(coordinatorTraffic).not.toContain('diff --git');
    expect(coordinatorTraffic).not.toContain('src/private.ts');
  });


  it('does not let Flowcheck failure fail the review', async () => {
    mocks.flowcheck.mockRejectedValue(new Error('Flowcheck failed'));
    await processJob(job);
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed' }));
  });

  it('keeps clean automatic PRs quiet and reports a completed job', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    mocks.review.mockResolvedValue({ summary: 'Clean', findings: [], outsideDiff: [] });
    await processJob(job);
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ findingCount: 0, status: 'completed' }));
  });

  it('OUT-9 publishes the clean summary through publishReview when postCleanSummary is on', async () => {
    // The real policy loads from a real repository, so the dashboard layer decides whether the clean summary posts.
    const directory = await mkdtemp('/tmp/jobs-clean-summary-');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: directory, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('commit', '--quiet', '--allow-empty', '-m', 'base');
    const head = git('rev-parse', 'HEAD');
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    mocks.fetch.mockResolvedValue({ repositoryPath: directory, policyRef: head, head, previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false }, facts: {} });
    mocks.review.mockResolvedValue({ summary: 'Clean', findings: [], outsideDiff: [] });
    mocks.reviewDefaults.mockReturnValue([{ postCleanSummary: true }]);
    try {
      await processJob({ ...job, head });
      expect(mocks.publish).toHaveBeenCalledTimes(1);
      expect(mocks.publish).toHaveBeenCalledWith(expect.objectContaining({ head }), expect.objectContaining({ summary: 'Clean', findings: [] }), expect.any(Function), expect.any(Object));
    } finally {
      mocks.reviewDefaults.mockReturnValue([]);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('OUT-9 keeps the clean summary quiet when postCleanSummary is off', async () => {
    const directory = await mkdtemp('/tmp/jobs-clean-quiet-');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: directory, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('commit', '--quiet', '--allow-empty', '-m', 'base');
    const head = git('rev-parse', 'HEAD');
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    mocks.fetch.mockResolvedValue({ repositoryPath: directory, policyRef: head, head, previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false }, facts: {} });
    mocks.review.mockResolvedValue({ summary: 'Clean', findings: [], outsideDiff: [] });
    mocks.reviewDefaults.mockReturnValue([{ postCleanSummary: false }]);
    try {
      await processJob({ ...job, head });
      expect(mocks.publish).not.toHaveBeenCalled();
    } finally {
      mocks.reviewDefaults.mockReturnValue([]);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('aborts the in-flight local review when its pull request closes', async () => {
    const reviewSignals: AbortSignal[] = [];
    mocks.review.mockImplementation(({ signal }: { signal?: AbortSignal }) => new Promise((_, reject) => {
      if (signal) reviewSignals.push(signal);
      signal?.addEventListener('abort', () => reject(new Error('review aborted')), { once: true });
    }));

    const running = Promise.all([
      processJob({ ...job, repositoryId: 20 }),
      processJob({ ...job, id: 'job-2', repositoryId: 20 }),
    ]);
    await vi.waitFor(() => expect(reviewSignals).toHaveLength(2));
    cancelActiveReviewForPull(20, 42);
    await running;

    expect(reviewSignals.every((signal) => signal.aborted)).toBe(true);
    expect(mocks.request).not.toHaveBeenCalledWith('finish', expect.objectContaining({ status: 'completed' }));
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

  it('records fetch, index, model and publish stage timings on the worker', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    // The review engine reports its own stages through `record`; the worker wraps fetch and publish.
    mocks.review.mockImplementation(async (options: { record?: (stage: string, ms: number) => void }) => {
      expect(reviewProgress(job)).toMatchObject({ stage: 'index', completed: ['fetch', 'preflight'], automatic: true });
      options.record?.('index', 4_200);
      expect(reviewProgress(job)?.stage).toBe('model');
      options.record?.('model', 51_000);
      expect(reviewProgress(job)?.stage).toBe('save');
      return { summary: 'Private summary', verdict: 'findings', findings: [finding], outsideDiff: [] };
    });
    mocks.publish.mockImplementationOnce(async () => {
      expect(reviewProgress(job)?.stage).toBe('publish');
      return 12;
    });
    const attempt = processJob(job);
    expect(reviewProgress(job)?.stage).toBe('fetch');
    expect(reviewProgress({ ...job, attempts: 2 })).toBeUndefined();
    await attempt;
    expect(reviewProgress(job)).toBeUndefined();
    expect(mocks.timings).toHaveBeenCalledOnce();
    const [id, recordedJob, timings] = mocks.timings.mock.calls[0] as [string, Job, Record<string, number>];
    expect(id).toBe('job:1');
    expect(recordedJob).toEqual(job);
    expect(timings).toMatchObject({ index: 4_200, model: 51_000, publish: expect.any(Number), total: expect.any(Number) });
    expect(timings.fetch).toBeGreaterThanOrEqual(0);
    // The total is wall-clock and publish starts from a fresh boundary, so the
    // 51 s the engine reported is never counted a second time.
    expect(timings.total).toBeGreaterThanOrEqual(0);
    expect(timings.publish ?? 0).toBeLessThan(1_000);
    // Percentiles are computed from these numbers; Convex still sees counts and codes only.
    expect(JSON.stringify(mocks.request.mock.calls)).not.toMatch(/index|model|publish/);
  });

  it('streams live model text through the in-memory state and clears it when the job ends', async () => {
    mocks.review.mockImplementation(async (options: {
      onModelText?: (text: string, reset?: boolean, channel?: 'reasoning' | 'content') => void;
    }) => {
      const key = liveModelKey(job);
      options.onModelText?.('Inspecting the retry path.', false, 'reasoning');
      options.onModelText?.('{"summary":"streamed', false, 'content');
      expect(liveModelSnapshot(key)).toMatchObject({
        active: true, reasoning: 'Inspecting the retry path.', content: '{"summary":"streamed', phase: 'content',
      });
      options.onModelText?.('"}', false, 'content');
      expect(liveModelSnapshot(key)?.content).toBe('{"summary":"streamed"}');
      options.onModelText?.('', true);
      expect(liveModelSnapshot(key)).toMatchObject({ reasoning: '', content: '', repairAttempt: 1 });
      options.onModelText?.('{"summary":"repaired"}', false, 'content');
      expect(liveModelSnapshot(key)).toMatchObject({ content: '{"summary":"repaired"}', repairAttempt: 1 });
      return { summary: 'Private summary', verdict: 'findings', findings: [finding], outsideDiff: [] };
    });
    await processJob(job);
    expect(liveModelSnapshot(liveModelKey(job))).toBeUndefined();
    // Live text never crosses to the coordinator.
    expect(JSON.stringify(mocks.request.mock.calls)).not.toContain('streamed');
    expect(JSON.stringify(mocks.request.mock.calls)).not.toContain('repaired');
  });

  it('reports a check run for a clean automatic review and closes it when the head is superseded', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    mocks.review.mockResolvedValue({ summary: 'Clean', verdict: 'clean', findings: [], outsideDiff: [] });
    await processJob(job);
    expect(mocks.reportCheck).toHaveBeenCalledWith(job, expect.objectContaining({ verdict: 'clean' }));

    // A stale job finds a newer head when it re-reads the pull request.
    const { WorkerError } = await import('./github.ts');
    mocks.fetch.mockRejectedValue(new WorkerError('stale_revision'));
    await processJob({ ...job, generation: 2 });
    expect(mocks.supersedeCheck).toHaveBeenCalledWith(expect.objectContaining({ generation: 2 }));
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'superseded' }));
  });

  it('finishes a filtered pull request without indexing, calling the model or publishing', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
    mocks.preflight.mockResolvedValue('label: wip');
    await processJob(job);

    // The decision is made from the live pull-request facts and the base-branch policy.
    expect(mocks.preflight).toHaveBeenCalledWith(expect.objectContaining({
      head: job.head, draft: false, facts: expect.objectContaining({ labels: ['wip'], author: 'octocat' }),
    }));
    expect(mocks.filterReason).toHaveBeenCalledWith('job', 'label: wip');
    expect(mocks.review).not.toHaveBeenCalled();
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.timings).not.toHaveBeenCalled();
    // The preflight skips the lease renew as well: finishing with the live lease is enough.
    expect(mocks.request.mock.calls).toEqual([
      ['finish', { id: 'job', lease: 'lease', status: 'filtered', draft: false }],
    ]);
    // The matched pattern stays on the worker; the coordinator only learns the outcome.
    expect(JSON.stringify(mocks.request.mock.calls)).not.toContain('wip');
  });

  it('applies the dashboard filters before reviewing a queued pull request', async () => {
    // The real preflight against a real repository: only the dashboard layer asks to skip `wip`.
    const directory = await mkdtemp('/tmp/jobs-preflight-');
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: directory, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('commit', '--quiet', '--allow-empty', '-m', 'base');
    const head = git('rev-parse', 'HEAD');
    const { reviewPreflight } = await vi.importActual<typeof import('../review/index.ts')>('../review/index.ts');
    mocks.preflight.mockImplementation((options: Parameters<typeof reviewPreflight>[0]) => reviewPreflight({ ...options, repositoryPath: directory, head, policyRef: head }));
    mocks.reviewDefaults.mockReturnValue([{ disabledLabels: ['wip'] }]);
    try {
      await processJob(job);
      expect(mocks.filterReason).toHaveBeenCalledWith('job', 'excluded label: wip');
      expect(mocks.review).not.toHaveBeenCalled();
    } finally {
      mocks.reviewDefaults.mockReturnValue([]);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('clears an old filter reason when a rerun is no longer filtered', async () => {
    await processJob(job);
    expect(mocks.clearReason).toHaveBeenCalledWith('job');
  });

  it('publishes directly to GitHub only in automatic mode', async () => {
    mocks.settings.mockReturnValue({ provider: 'openai', mode: 'automatic' });
    await processJob(job);
    expect(mocks.publish).toHaveBeenCalledOnce();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed', reviewId: 12 }));
  });

  it('runs the opt-in durable preview as a private preview without indexing or publishing', async () => {
    mocks.settings.mockReturnValue({ provider: 'opencode', mode: 'automatic' });
    enableDurablePreview();
    await processJob(job);

    const [options] = mocks.review.mock.calls[0] as [{ durable?: { storageRoot: string; scope: string; generation: number } }];
    // The run key is scoped to this repository and job, and the ledger lives under the worker data dir.
    expect(options.durable?.storageRoot).toBe('/tmp/durable-reviews');
    expect(JSON.parse(options.durable?.scope ?? 'null')).toEqual(['acme/app', 'job']);
    expect(options.durable?.generation).toBe(job.generation);
    // The opt-in forces preview even when the repository publishes automatically.
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(mocks.reportCheck).not.toHaveBeenCalled();
    expect(mocks.syncDescription).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed', reviewId: undefined }));
    // The stored review is marked so the worker refuses to publish it later.
    expect(mocks.save).toHaveBeenCalledWith('job:1', expect.objectContaining({ durablePreview: true }), undefined);
    // The durable run never rebuilds the semantic index.
    expect(mocks.semanticIndex).not.toHaveBeenCalled();
    // Private content still never crosses to the coordinator.
    const coordinatorTraffic = JSON.stringify(mocks.request.mock.calls);
    expect(coordinatorTraffic).not.toContain('private diff line');
    expect(coordinatorTraffic).not.toContain('src/private.ts');
  });

  it('does not start a durable preview when the provider is not opencode', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'preview' });
    enableDurablePreview();
    await processJob(job);
    const [options] = mocks.review.mock.calls[0] as [Record<string, unknown>];
    expect(options).not.toHaveProperty('durable');
    expect(mocks.semanticIndex).toHaveBeenCalledOnce();
  });

  it('never runs the durable preview for a comment job', async () => {
    mocks.settings.mockReturnValue({ provider: 'opencode', mode: 'automatic' });
    enableDurablePreview();
    await processJob({ ...job, commentId: 7, parentCommentId: 6 });
    // The comment path answers in the thread and returns before any review starts.
    expect(mocks.review).not.toHaveBeenCalled();
    // A comment job keeps the configured automatic behaviour; the preview gate does not leak into it.
    expect(mocks.answerThread).toHaveBeenCalledOnce();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', { id: 'job', lease: 'lease', status: 'completed' });
  });

  it('leaves a stale check run open for the durable run but closes it otherwise', async () => {
    const { WorkerError } = await import('./github.ts');
    mocks.settings.mockReturnValue({ provider: 'opencode', mode: 'automatic' });
    enableDurablePreview();
    // A durable run can resume on a newer head, so it must not close the check run it no longer owns.
    mocks.review.mockRejectedValue(new WorkerError('stale_revision'));
    await processJob(job);
    expect(mocks.supersedeCheck).not.toHaveBeenCalled();
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'superseded', errorCode: 'stale_revision' }));

    delete process.env.REVIEW_ENGINE;
    await processJob({ ...job, generation: 2 });
    expect(mocks.supersedeCheck).toHaveBeenCalledWith(expect.objectContaining({ generation: 2 }));
  });
});

describe('durable memory wiring', () => {
  const prior = {
    url: 'https://github.com/acme/app/pull/42#discussion_r1',
    path: 'src/orders.ts',
    title: 'A retried order can be charged twice',
  };
  const priorDiscussion = (overrides: Record<string, unknown> = {}) => ({
    unresolved: [], feedback: [], readFailed: false, findings: [{ ...prior, resolved: false, lineChanged: false, ...overrides }],
  });
  const reviewOptions = () => (mocks.review.mock.calls[0] as [{
    knowledge?: Array<{ title: string; content: string }>;
  }])[0];

  it('persists a resolved thread as addressed', async () => {
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: priorDiscussion({ resolved: true }),
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    await processJob(job);

    expect(mocks.saveFindingStates).toHaveBeenCalledWith('acme/app', [
      expect.objectContaining({ url: prior.url, path: prior.path, title: prior.title, resolved: true, state: 'addressed' }),
    ]);
  });

  it('persists a moved line on an unresolved thread as outdated, not open', async () => {
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: priorDiscussion({ resolved: false, lineChanged: true }),
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    await processJob(job);

    expect(mocks.saveFindingStates).toHaveBeenCalledWith('acme/app', [
      expect.objectContaining({ url: prior.url, resolved: false, lineChanged: true, state: 'outdated' }),
    ]);
  });

  it('records a finding this run posts as open after the review is saved', async () => {
    await processJob(job);

    const rows = mocks.saveFindingStates.mock.calls.at(-1)?.[1] as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      expect.objectContaining({ path: finding.path, title: finding.title, severity: 'P1', state: 'open', resolved: false }),
    ]);
    // The row is written after the review itself, so the saved review already exists.
    expect(mocks.save.mock.invocationCallOrder[0]).toBeLessThan(mocks.saveFindingStates.mock.invocationCallOrder.at(-1)!);
  });

  it('carries learned preferences into the prompt as one learnings entry', async () => {
    mocks.listPreferences.mockReturnValue([
      { key: 'area:src', statement: 'Keep reviewing src changes closely', evidence: 2, updatedAt: 1 },
    ]);
    await processJob(job);

    const learnings = reviewOptions().knowledge?.filter((entry) => entry.title === 'Learnings from past reviews') ?? [];
    expect(learnings).toEqual([
      { title: 'Learnings from past reviews', content: 'Keep reviewing src changes closely' },
    ]);
    // The merged statements are stored for the next review and the dashboard.
    expect(mocks.savePreferences).toHaveBeenCalledWith('acme/app', [
      { key: 'area:src', statement: 'Keep reviewing src changes closely', evidence: 2 },
    ]);
    // The existing knowledge entries stay.
    expect(reviewOptions().knowledge).toContainEqual({ title: 'Maintainer notes', content: 'Private repo rule' });
  });

  it('omits the learnings entry when nothing was learned', async () => {
    await processJob(job);

    const titles = (reviewOptions().knowledge ?? []).map((entry) => entry.title);
    expect(titles).not.toContain('Learnings from past reviews');
  });

  it('keeps a maintainer-edited preference against a review that derives the same key', async () => {
    // An addressed finding on src/orders.ts derives `area:src` as "keep reviewing",
    // but the maintainer rewrote that statement; their wording must survive.
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: priorDiscussion({ resolved: true }),
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    mocks.listFindingStates.mockReturnValue([
      { ...prior, state: 'addressed', observedAt: 1, resolved: true, lineChanged: false },
    ]);
    mocks.listPreferences.mockReturnValue([
      { key: 'area:src', statement: 'Prefer small focused helpers in src', evidence: 9, manual: true, updatedAt: 1 },
    ]);
    await processJob(job);

    const learnings = reviewOptions().knowledge?.find((entry) => entry.title === 'Learnings from past reviews');
    expect(learnings?.content).toBe('Prefer small focused helpers in src');
    // The stored row keeps the maintainer's wording and evidence, and stays manual.
    expect(mocks.savePreferences).toHaveBeenCalledWith('acme/app', [
      { key: 'area:src', statement: 'Prefer small focused helpers in src', evidence: 9, manual: true },
    ]);
  });

  it('does not derive back a preference whose manual row a maintainer deleted', async () => {
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: priorDiscussion({ resolved: true }),
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    mocks.listFindingStates.mockReturnValue([
      { ...prior, state: 'addressed', observedAt: 1, resolved: true, lineChanged: false },
    ]);
    // The maintainer wrote this statement and then deleted it; the addressed
    // finding would otherwise re-derive `area:src` in the old wording.
    mocks.isPreferenceKeyManual.mockImplementation((_repo: string, key: string) => key === 'area:src');
    await processJob(job);

    const titles = (reviewOptions().knowledge ?? []).map((entry) => entry.title);
    expect(titles).not.toContain('Learnings from past reviews');
    expect(mocks.savePreferences).toHaveBeenCalledWith('acme/app', []);
    expect(mocks.isPreferenceKeyManual).toHaveBeenCalledWith('acme/app', 'area:src');
  });

  it('drops the pending row for a finding once its discussion URL arrives', async () => {
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: priorDiscussion({ resolved: true }),
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    await processJob(job);

    // The placeholder written when the finding was posted goes before the real
    // URL is recorded, so the panel holds one row per finding.
    expect(mocks.deleteFindingStatesByPrefix).toHaveBeenCalledWith('acme/app', 'pending:acme/app#42:');
    const deletedAt = mocks.deleteFindingStatesByPrefix.mock.invocationCallOrder[0];
    expect(deletedAt).toBeLessThan(mocks.saveFindingStates.mock.invocationCallOrder[0]);
    // The finding this run posted last time was keyed under exactly that prefix, so
    // the sweep takes its placeholder and the real URL replaces it.
    const rows = mocks.saveFindingStates.mock.calls[0]?.[1] as Array<Record<string, unknown>>;
    expect(rows.every(({ url }) => String(url).startsWith('https://github.com/acme/app/pull/42#'))).toBe(true);
  });

  it('never exceeds eight knowledge entries or eight learnings statements', async () => {
    mocks.listPreferences.mockReturnValue(Array.from({ length: 12 }, (_, index) => ({
      key: `area:area${index}`, statement: `Statement ${index}`, evidence: index + 1, updatedAt: 1,
    })));
    await processJob(job);

    const knowledge = reviewOptions().knowledge ?? [];
    expect(knowledge.length).toBeLessThanOrEqual(8);
    const learnings = knowledge.find((entry) => entry.title === 'Learnings from past reviews');
    expect(learnings?.content.split('\n')).toHaveLength(8);
  });

  it('keeps the review memory when the GitHub thread read failed', async () => {
    // The query threw, so the empty lists say nothing about the pull request's
    // real findings; the comments are still on GitHub.
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: true },
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    await processJob(job);

    // Neither the pending placeholder sweep nor the reconciled write runs, so the
    // `open` rows an earlier run recorded survive.
    expect(mocks.deleteFindingStatesByPrefix).not.toHaveBeenCalled();
    expect(mocks.saveFindingStates).toHaveBeenCalledOnce();
    const [repository, rows] = mocks.saveFindingStates.mock.calls[0] as [string, Array<Record<string, unknown>>];
    // The one write is the findings this run posted, not the empty reconciled list.
    expect(repository).toBe('acme/app');
    expect(rows).toEqual([
      expect.objectContaining({ path: finding.path, title: finding.title, state: 'open' }),
    ]);
    expect(rows.every(({ url }) => String(url).startsWith('pending:acme/app#42:'))).toBe(true);
  });

  it('purges nothing when the retention window is zero', async () => {
    mocks.getWorkerSetting.mockReturnValue('0');
    await processJob(job);

    expect(mocks.purgeReviewsBefore).not.toHaveBeenCalled();
  });

  it('purges reviews older than the configured window, and logs instead of failing a review', async () => {
    mocks.getWorkerSetting.mockReturnValue('7');
    await processJob(job);
    expect(mocks.purgeReviewsBefore).toHaveBeenCalledWith(expect.any(Number));
    const cutoff = mocks.purgeReviewsBefore.mock.calls[0][0] as number;
    // Seven days back, within a minute of now.
    expect(Math.abs(Date.now() - 7 * 86_400_000 - cutoff)).toBeLessThan(60_000);

    // A failing sweep is not the review's failure.
    mocks.purgeReviewsBefore.mockImplementation(() => { throw new Error('database is locked'); });
    await processJob(job);
    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed' }));
  });
});

describe('FIX-13 later commits and finding state', () => {
  const prior = {
    url: 'https://github.com/acme/app/pull/42#discussion_r1',
    path: 'src/orders.ts',
    title: 'A retried order can be charged twice',
  };
  const flaggedAt = 1_000;
  const priorDiscussion = (overrides: Record<string, unknown> = {}) => ({
    unresolved: [], feedback: [], readFailed: false, findings: [{ ...prior, resolved: false, lineChanged: false, ...overrides }],
  });
  const flaggedByStoredReview = (pullNumber = 42) => {
    mocks.storedReviewIds.mockReturnValue([{ id: 'job-42:1', savedAt: flaggedAt, pull: { repo: 'acme/app', number: pullNumber } }]);
    mocks.loadReview.mockReturnValue({ findings: [{ path: prior.path, title: prior.title }], outsideDiff: [] });
  };
  const addressedRows = () => mocks.saveFindingStates.mock.calls
    .flatMap(([, rows]) => rows as Array<Record<string, unknown>>)
    .filter((row) => row.state === 'addressed');

  beforeEach(() => {
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: priorDiscussion(),
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    mocks.storedReviewIds.mockReturnValue([]);
    mocks.commitFiles.mockResolvedValue([]);
    mocks.fileChangedSince.mockReset();
    mocks.fileChangedSince.mockResolvedValue(false);
  });

  it('FIX-13 marks an open finding addressed when a later commit touched its file', async () => {
    flaggedByStoredReview();
    mocks.commitFiles.mockResolvedValue([{ sha: 'c2', authoredAt: 2_000, files: [prior.path] }]);
    await processJob(job);

    expect(mocks.commitFiles).toHaveBeenCalledWith(job, flaggedAt);
    expect(addressedRows()).toEqual([
      expect.objectContaining({ url: prior.url, path: prior.path, title: prior.title, resolved: false, state: 'addressed' }),
    ]);
    // Only the worker's finding state changes; the thread is never resolved on GitHub.
    expect(mocks.answerThread).not.toHaveBeenCalled();
  });

  it('FIX-13 keeps an addressed finding addressed when the commits cannot be read', async () => {
    flaggedByStoredReview();
    mocks.listFindingStates.mockReturnValue([{ ...prior, resolved: false, lineChanged: false, state: 'addressed', observedAt: 1 }]);
    mocks.commitFiles.mockRejectedValue(new Error('GitHub is unavailable'));
    await processJob(job);

    expect(addressedRows()).toEqual([expect.objectContaining({ url: prior.url, state: 'addressed' })]);
  });

  it('FIX-13 marks a finding addressed when its file differs from the reviewed commit even though no later commit is dated after it', async () => {
    mocks.storedReviewIds.mockReturnValue([{ id: 'job-42:1', savedAt: flaggedAt, pull: { repo: 'acme/app', number: 42 } }]);
    mocks.loadReview.mockReturnValue({ findings: [{ path: prior.path, title: prior.title }], outsideDiff: [], commit: { sha: 'e'.repeat(40), url: 'u', message: 'm' } });
    mocks.fileChangedSince.mockResolvedValue(true);
    await processJob(job);

    expect(mocks.fileChangedSince).toHaveBeenCalledWith(job, prior.path, 'e'.repeat(40));
    expect(addressedRows()).toEqual([expect.objectContaining({ url: prior.url, state: 'addressed' })]);
  });

  it('FIX-13 keeps what a later commit proved and the saved states when a file comparison fails', async () => {
    const other = { url: 'https://github.com/acme/app/pull/42#discussion_r2', path: 'src/billing.ts', title: 'Totals drift' };
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: { unresolved: [], feedback: [], readFailed: false, findings: [
        { ...prior, resolved: false, lineChanged: false }, { ...other, resolved: false, lineChanged: false },
      ] },
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    mocks.storedReviewIds.mockReturnValue([{ id: 'job-42:1', savedAt: flaggedAt, pull: { repo: 'acme/app', number: 42 } }]);
    mocks.loadReview.mockReturnValue({
      findings: [{ path: prior.path, title: prior.title }, { path: other.path, title: other.title }], outsideDiff: [],
      commit: { sha: 'e'.repeat(40), url: 'u', message: 'm' },
    });
    mocks.commitFiles.mockResolvedValue([{ sha: 'c2', authoredAt: 2_000, files: [prior.path] }]);
    mocks.fileChangedSince.mockRejectedValue(new Error('token request failed'));
    await processJob(job);

    expect(addressedRows().map((row) => row.url)).toEqual([prior.url]);
  });

  it('FIX-13 keeps a finding a later commit addressed when the pull request closes', async () => {
    mocks.listFindingStates.mockReturnValue([{ ...prior, resolved: false, lineChanged: false, state: 'addressed', observedAt: 1 }]);
    await learnFromClosedPull(job, async () => ({ ...priorDiscussion(), readFailed: false }) as never);

    expect(addressedRows()).toEqual([expect.objectContaining({ url: prior.url, state: 'addressed' })]);
  });

  it('FIX-13 keeps an open finding open when no later commit touched its file', async () => {
    flaggedByStoredReview();
    mocks.commitFiles.mockResolvedValue([{ sha: 'c2', authoredAt: 2_000, files: ['src/other.ts'] }]);
    await processJob(job);

    expect(addressedRows()).toEqual([]);
  });

  it('FIX-13 ignores a commit pushed before the review that flagged the finding', async () => {
    flaggedByStoredReview();
    mocks.commitFiles.mockResolvedValue([{ sha: 'c0', authoredAt: 500, files: [prior.path] }]);
    await processJob(job);

    expect(addressedRows()).toEqual([]);
  });

  it('FIX-13 leaves a resolved finding to its own state without reading commits', async () => {
    mocks.fetch.mockResolvedValue({
      repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
      previousDiscussion: priorDiscussion({ resolved: true }),
      facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix', description: 'Body', draft: false },
    });
    flaggedByStoredReview();
    await processJob(job);

    expect(mocks.commitFiles).not.toHaveBeenCalled();
  });

  it('FIX-13 reads no commits when no stored review flagged the finding', async () => {
    await processJob(job);

    expect(mocks.commitFiles).not.toHaveBeenCalled();
  });

  it('FIX-13 ignores a stored review of another pull request', async () => {
    flaggedByStoredReview(7);
    await processJob(job);

    expect(mocks.commitFiles).not.toHaveBeenCalled();
  });

  it('FIX-13 keeps the review completed when reading the commits fails', async () => {
    flaggedByStoredReview();
    mocks.commitFiles.mockRejectedValue(new Error('GitHub is unavailable'));
    await processJob(job);

    expect(mocks.request).toHaveBeenLastCalledWith('finish', expect.objectContaining({ status: 'completed' }));
    expect(addressedRows()).toEqual([]);
  });
});

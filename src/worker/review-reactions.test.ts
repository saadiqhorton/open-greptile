import { createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GitHub from './github.ts';
import type { Job } from './types.ts';

const mocks = vi.hoisted(() => {
  const createReaction = vi.fn();
  const pullGet = vi.fn();
  return {
    createReaction,
    pullGet,
    rest: { reactions: { createForIssue: createReaction }, pulls: { get: pullGet } },
    request: vi.fn(),
    listJobs: vi.fn(),
    publish: vi.fn(),
    reportCheck: vi.fn(),
    supersedeCheck: vi.fn(),
    syncDescription: vi.fn(),
    answerThread: vi.fn(),
    fetch: vi.fn(),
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
    semanticIndex: vi.fn(),
    saveFindingStates: vi.fn(),
    listFindingStates: vi.fn(),
    deleteFindingStatesByPrefix: vi.fn(),
    savePreferences: vi.fn(),
    listPreferences: vi.fn(),
    isPreferenceKeyManual: vi.fn(),
    purgeReviewsBefore: vi.fn(),
    getWorkerSetting: vi.fn(),
    flowcheck: vi.fn(),
    eventFor: vi.fn(),
    startFlowcheck: vi.fn(),
  };
});

const keyFile = vi.hoisted(() => 'open-greptile-review-reactions-test-key.pem');
const keyPath = join(tmpdir(), keyFile);

vi.mock('./config.ts', () => ({
  dataDir: tmpdir(),
  defaultProvider: 'ollama',
  getProvider: vi.fn(),
  mode: 'preview',
  github: { success: true, data: { appId: 1, installationId: 44, privateKeyFile: join(tmpdir(), keyFile) } },
}));
// The real Octokit is replaced by a fake that serves the same client surface for every installation token.
vi.mock('@octokit/rest', () => ({
  Octokit: class {
    rest = mocks.rest;
    auth() {
      return Promise.resolve({ token: 'installation-token' });
    }
  },
}));
vi.mock('./remote.ts', () => ({ request: mocks.request, listJobs: mocks.listJobs }));
vi.mock('./github.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof GitHub>()),
  publishReview: mocks.publish,
  syncSummaryDescription: mocks.syncDescription,
  reportReviewCheck: mocks.reportCheck,
  supersedeReviewCheckFor: mocks.supersedeCheck,
  answerThread: mocks.answerThread,
  fetchRepository: mocks.fetch,
}));
vi.mock('./store.ts', () => ({
  beginPublication: vi.fn(),
  cancelPublication: vi.fn(),
  publication: vi.fn(),
  recordPublication: vi.fn(),
  getKnowledge: () => '',
  reviewFeedback: () => [],
  takeReviewInstructions: () => undefined,
  takeReviewTier: () => undefined,
  saveReviewTier: () => undefined,
  listFeedbackVotes: () => [],
  settingsFor: mocks.settings,
  reviewDefaults: () => [],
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
vi.mock('./flowcheck-hook.ts', () => ({
  runFlowcheckForJob: mocks.flowcheck,
  startFlowcheckForPull: mocks.startFlowcheck,
}));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({ eventFor: mocks.eventFor }),
}));

import { processJob } from './jobs.ts';
import { receiveWebhook } from './webhook.ts';
import { WorkerError } from './github.ts';

const installationId = 44;
const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'acme', repo: 'app', number: 42,
  head: '1'.repeat(40), installationId, status: 'running', createdAt: 0, repositoryId: 20,
};
const finding = {
  severity: 'P1', path: 'src/private.ts', body: 'private code and finding',
  title: 'Bad total', side: 'RIGHT', line: 12,
};

const reactions = () => mocks.createReaction.mock.calls.map(([query]) => query.content);
const finishStatuses = () => mocks.request.mock.calls
  .filter(([route]) => route === 'finish')
  .map(([, body]) => body.status);

beforeAll(() => {
  mkdirSync(tmpdir(), { recursive: true });
  writeFileSync(keyPath, '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n');
});

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.REVIEW_ENGINE;
  delete process.env.OPENCODE_PLAN;
  mocks.createReaction.mockResolvedValue({ data: {} });
  mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
  mocks.fetch.mockResolvedValue({
    repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
    previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false },
    facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix the total', description: 'Body', draft: false },
  });
  mocks.review.mockResolvedValue({
    summary: 'Private summary', verdict: 'findings', findings: [finding], outsideDiff: [],
    diff: { files: [{ path: 'src/private.ts', status: 'M', additions: 1, deletions: 1, patch: 'diff' }], skipped: 0 },
  });
  mocks.request.mockResolvedValue({ ok: true });
  mocks.flowcheck.mockResolvedValue({ flowcheckStatus: 'passed', flowcheckFlowCount: 1, flowcheckPassedCount: 1 });
  mocks.eventFor.mockReturnValue('synchronize');
  mocks.publish.mockResolvedValue(12);
  mocks.preflight.mockResolvedValue(undefined);
  mocks.listFindingStates.mockReturnValue([]);
  mocks.listPreferences.mockReturnValue([]);
  mocks.deleteFindingStatesByPrefix.mockReturnValue(0);
  mocks.isPreferenceKeyManual.mockReturnValue(false);
  mocks.purgeReviewsBefore.mockReturnValue(0);
  mocks.getWorkerSetting.mockReturnValue(undefined);
  mocks.answerThread.mockResolvedValue(undefined);
  mocks.pullGet.mockResolvedValue({
    data: { state: 'open', head: { sha: job.head }, updated_at: '2026-11-28T12:00:00Z', merged_at: null },
  });
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('review progress reactions on the pull request', () => {
  it('adds an eyes reaction when an automatic review starts and a thumbs-up when it completes', async () => {
    await processJob(job);

    expect(reactions()).toEqual(['eyes', '+1']);
    expect(mocks.createReaction).toHaveBeenNthCalledWith(1, {
      owner: 'acme', repo: 'app', issue_number: 42, content: 'eyes',
    });
    expect(finishStatuses()).toEqual(['completed']);
  });

  it('adds a confused reaction when the review fails for good', async () => {
    mocks.publish.mockRejectedValue(new WorkerError('github_publish_rejected', false));

    await processJob(job);

    expect(reactions()).toEqual(['eyes', 'confused']);
    expect(finishStatuses()).toEqual(['failed']);
  });

  it('adds no confused reaction while a failed review is only queued for another attempt', async () => {
    mocks.publish.mockRejectedValue(new WorkerError('publication_uncertain', true));

    await processJob(job);

    expect(reactions()).toEqual(['eyes']);
    expect(finishStatuses()).toEqual(['retry']);
  });

  it('adds a confused reaction when the last attempt of a failed review is retried, since the coordinator records it as failed', async () => {
    mocks.publish.mockRejectedValue(new WorkerError('publication_uncertain', true));

    await processJob({ ...job, attempts: 5 });

    expect(reactions()).toEqual(['eyes', 'confused']);
    expect(finishStatuses()).toEqual(['retry']);
  });

  it('adds no reaction to a superseded pull request', async () => {
    mocks.fetch.mockRejectedValue(new WorkerError('stale_revision', false));

    await processJob(job);

    expect(reactions()).toEqual([]);
    expect(finishStatuses()).toEqual(['superseded']);
  });

  it('adds no reaction to a filtered pull request', async () => {
    mocks.preflight.mockResolvedValue('label: wip');

    await processJob(job);

    expect(reactions()).toEqual([]);
    expect(finishStatuses()).toEqual(['filtered']);
  });

  it('adds no reaction in preview mode, even when the review fails for good', async () => {
    mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'preview' });
    mocks.fetch.mockRejectedValue(new WorkerError('github_failed', false));

    await processJob(job);

    expect(reactions()).toEqual([]);
    expect(finishStatuses()).toEqual(['failed']);
  });

  it('adds no reaction to a reply job that answers a review thread', async () => {
    await processJob({ ...job, commentId: 7 });

    expect(reactions()).toEqual([]);
    expect(mocks.answerThread).toHaveBeenCalled();
  });

  it('keeps a completed review completed when the reactions permission is missing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mocks.createReaction.mockRejectedValue(Object.assign(new Error('Resource not accessible by integration'), { status: 403 }));

    await processJob(job);

    expect(finishStatuses()).toEqual(['completed']);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reaction on acme/app#42 could not be posted'));
    expect(warn.mock.calls.flat().join('\n')).not.toContain('installation-token');
  });
});

describe('mentioning the bot retries the failed review', () => {
  const mention = (body: string, association = 'MEMBER') => {
    const payload = JSON.stringify({
      action: 'created',
      installation: { id: installationId },
      repository: { id: 20, owner: { login: 'acme' }, name: 'app' },
      issue: { number: 42, state: 'open', pull_request: { url: 'https://api.github.com/repos/acme/app/pulls/42' } },
      comment: { id: 91, body, author_association: association, user: { login: 'maintainer', type: 'User' } },
    });
    return receiveWebhook({
      bytes: Buffer.from(payload),
      event: 'issue_comment',
      signature: 'sha256=' + createHmac('sha256', 'webhook-secret').update(payload).digest('hex'),
      secret: 'webhook-secret',
      allowedInstallationId: installationId,
    });
  };
  const failedJob = (overrides: Partial<Job> = {}) => ({
    ...job, id: 'failed-job', status: 'failed', ...overrides,
  });

  it('retries the failed review of the current head when a trusted author mentions the bot', async () => {
    mocks.listJobs.mockResolvedValue([failedJob()]);

    const result = await mention('@open-greptile[bot] please review again');

    expect(result.status).toBe(204);
    expect(mocks.request).toHaveBeenCalledWith('rerun', { id: 'failed-job' });
    expect(mocks.clearFailureReason).toHaveBeenCalledWith('failed-job');
  });

  it('retries nothing when an untrusted author mentions the bot', async () => {
    mocks.listJobs.mockResolvedValue([failedJob()]);

    await mention('@open-greptile[bot] please review again', 'CONTRIBUTOR');

    expect(mocks.request).not.toHaveBeenCalledWith('rerun', expect.anything());
    expect(mocks.clearFailureReason).not.toHaveBeenCalled();
  });

  it('retries nothing when the failed review belongs to an older head', async () => {
    mocks.listJobs.mockResolvedValue([failedJob({ head: '2'.repeat(40) })]);

    await mention('@open-greptile[bot] please review again');

    expect(mocks.request).not.toHaveBeenCalledWith('rerun', expect.anything());
  });
});

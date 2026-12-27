import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as GithubModule from './github.ts';
import type * as RulesStoreModule from './api-v1/rules-store.ts';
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
  settings: vi.fn(),
  fetch: vi.fn(),
  semanticIndex: vi.fn(),
  saveFindingStates: vi.fn(),
  listFindingStates: vi.fn(),
  listFeedbackVotes: vi.fn(),
  deleteFindingStatesByPrefix: vi.fn(),
  savePreferences: vi.fn(),
  listPreferences: vi.fn(),
  isPreferenceKeyManual: vi.fn(),
  purgeReviewsBefore: vi.fn(),
  getWorkerSetting: vi.fn(),
  flowcheck: vi.fn(),
  eventFor: vi.fn(),
  reviewDefaults: vi.fn((): unknown[] => []),
}));
vi.mock('node:fs', () => ({ mkdirSync: vi.fn() }));
vi.mock('./config.ts', () => ({ dataDir: '/tmp/opengreptile-learning-test', getProvider: vi.fn() }));
vi.mock('./api-v1/rules-store.ts', async (importOriginal) => ({
  ...await importOriginal<typeof RulesStoreModule>(),
  listStoredRules: () => [],
}));
vi.mock('./remote.ts', () => ({ request: mocks.request }));
vi.mock('./github.ts', async (importOriginal) => ({
  ...await importOriginal<typeof GithubModule>(),
  publishReview: mocks.publish,
  syncSummaryDescription: mocks.syncDescription,
  reportReviewCheck: mocks.reportCheck,
  supersedeReviewCheckFor: mocks.supersedeCheck,
  answerThread: mocks.answerThread,
  reactToPull: vi.fn(async () => {}),
  fetchRepository: mocks.fetch,
}));
vi.mock('./store.ts', () => ({
  getKnowledge: () => undefined,
  reviewFeedback: () => [],
  takeReviewInstructions: () => undefined,
  takeReviewTier: () => undefined,
  saveReviewTier: () => undefined,
  listFeedbackVotes: mocks.listFeedbackVotes,
  settingsFor: mocks.settings,
  reviewDefaults: mocks.reviewDefaults,
  priorReviewCount: () => 0,
  saveReview: mocks.save,
  saveBadge: mocks.saveBadge,
  saveTimings: mocks.timings,
  saveOverview: vi.fn(),
  saveFilterReason: vi.fn(),
  clearFilterReason: vi.fn(),
  saveFailureReason: vi.fn(),
  clearFailureReason: vi.fn(),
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

import { processJob } from './jobs.ts';
import { priorFindingHeader } from './github.ts';
import { renderFindingComment } from '../review/summary.ts';

const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'acme', repo: 'app', number: 42,
  head: '1'.repeat(40), installationId: 1, status: 'running', createdAt: 0,
};
const finding = {
  severity: 'P1', path: 'src/private.ts', body: 'private code and finding',
  title: 'Bad total', side: 'RIGHT', line: 12, category: 'logic',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'preview' });
  mocks.fetch.mockResolvedValue({
    repositoryPath: '/tmp/private', base: '0'.repeat(40), policyRef: '2'.repeat(40), head: job.head,
    previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false },
    facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix the total', description: 'Body', draft: false },
  });
  mocks.review.mockResolvedValue({
    summary: 'Private summary', verdict: 'findings', findings: [finding], outsideDiff: [],
    diff: { files: [{ path: 'src/private.ts', status: 'M', additions: 1, deletions: 1, patch: 'diff --git a/src/private.ts b/src/private.ts\n+private diff line' }], skipped: 0 },
  });
  mocks.request.mockResolvedValue({ ok: true });
  mocks.flowcheck.mockResolvedValue({ flowcheckStatus: 'passed', flowcheckFlowCount: 2, flowcheckPassedCount: 2 });
  mocks.eventFor.mockReturnValue('synchronize');
  mocks.publish.mockResolvedValue(12);
  mocks.preflight.mockResolvedValue(undefined);
  mocks.listFindingStates.mockReturnValue([]);
  mocks.listFeedbackVotes.mockReturnValue([]);
  mocks.listPreferences.mockReturnValue([]);
  mocks.deleteFindingStatesByPrefix.mockReturnValue(0);
  mocks.isPreferenceKeyManual.mockReturnValue(false);
  mocks.purgeReviewsBefore.mockReturnValue(0);
  mocks.getWorkerSetting.mockReturnValue(undefined);
});

describe('learning through processJob', () => {
  it('LEARN-6 keeps the comment type on the finding rows the run posts', async () => {
    await processJob(job);

    expect(mocks.saveFindingStates).toHaveBeenCalledWith('acme/app', expect.arrayContaining([
      expect.objectContaining({ url: expect.stringMatching(/^pending:acme\/app#42:/), category: 'logic' }),
    ]));
  });

  it('LEARN-1 writes the comment type into the posted comment and reads it back', () => {
    const body = renderFindingComment(finding as never, undefined, undefined);
    const header = priorFindingHeader(body);

    expect(header?.category).toBe('logic');
    expect(header?.severity).toBe('P1');
    expect(header?.title).toBe('Bad total');
  });

  it('LEARN-5 drops a comment type ignored three times from what the run posts, and keeps the rest', async () => {
    mocks.listFindingStates.mockReturnValue([1, 2, 3].map((id) => ({
      url: `https://github.com/acme/app/pull/${id}#discussion_r${id}`, path: 'src/a.ts', title: `Spacing ${id}`, severity: 'P2',
      category: 'style', resolved: false, lineChanged: false, state: 'dismissed', observedAt: 1,
    })));
    const nit = { ...finding, severity: 'P2', title: 'Spacing again', category: 'style', line: 14 };
    mocks.review.mockResolvedValue({ summary: 'Private summary', verdict: 'findings', findings: [finding, nit], outsideDiff: [] });

    await processJob(job);

    expect(mocks.save).toHaveBeenCalledOnce();
    expect(mocks.save.mock.calls[0]![1].findings.map((entry: { title: string }) => entry.title)).toEqual(['Bad total']);
  });

  it('LEARN-2 reads the repository-wide stored votes, not only this pull request', async () => {
    await processJob(job);

    expect(mocks.listFeedbackVotes).toHaveBeenCalledWith('acme', 'app');
  });
});

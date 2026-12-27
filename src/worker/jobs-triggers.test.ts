import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from './types.ts';
import type * as RulesStore from './api-v1/rules-store.ts';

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
  saveTrigger: vi.fn(),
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
  flowcheck: vi.fn(),
  eventFor: vi.fn(),
  reviewDefaults: vi.fn((): unknown[] => []),
  postSkip: vi.fn(),
}));
vi.mock('node:fs', () => ({ mkdirSync: vi.fn() }));
vi.mock('./config.ts', () => ({ dataDir: '/tmp', getProvider: vi.fn() }));
vi.mock('./api-v1/rules-store.ts', async (importOriginal) => ({ ...await importOriginal<typeof RulesStore>(), listStoredRules: () => [] }));
vi.mock('./remote.ts', () => ({ request: mocks.request }));
vi.mock('./github.ts', () => ({
  publishReview: mocks.publish,
  syncSummaryDescription: mocks.syncDescription,
  reportReviewCheck: mocks.reportCheck,
  supersedeReviewCheckFor: mocks.supersedeCheck,
  answerThread: mocks.answerThread,
  reactToPull: vi.fn(async () => {}),
  fetchRepository: mocks.fetch,
  pullRequestCommitFiles: vi.fn(async () => []),
  postSkipComment: mocks.postSkip,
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
  saveReviewTrigger: mocks.saveTrigger,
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
// The per-PR preflight is mocked so these tests exercise only the automatic-trigger gate.
vi.mock('../review/index.ts', () => ({
  runReview: mocks.review,
  reviewPreflight: mocks.preflight,
  ReviewEngineError: class extends Error {},
}));
vi.mock('./flowcheck-hook.ts', () => ({ runFlowcheckForJob: mocks.flowcheck }));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({ eventFor: mocks.eventFor }),
}));

import { processJob, type ReviewTrigger } from './jobs.ts';

const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'acme', repo: 'app', number: 42,
  head: '1'.repeat(40), installationId: 1, status: 'running', createdAt: 0,
};

const directories: string[] = [];

async function repositoryWith(config: unknown) {
  const directory = await mkdtemp('/tmp/jobs-triggers-');
  directories.push(directory);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: directory, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  if (config !== undefined) {
    await mkdir(join(directory, '.opengreptile'), { recursive: true });
    await writeFile(join(directory, '.opengreptile', 'config.json'), JSON.stringify(config));
  }
  git('add', '--all');
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  return { directory, head: git('rev-parse', 'HEAD') };
}

/** Runs a queued pull request through the real worker path against a real repository with the given root config. */
async function processWith(config: unknown, trigger: ReviewTrigger = 'manual', snapshot: Record<string, unknown> = {}) {
  const { directory, head } = await repositoryWith(config);
  mocks.fetch.mockResolvedValue({
    repositoryPath: directory, base: '0'.repeat(40), policyRef: head, head,
    previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false },
    facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Add retries', description: 'Body', draft: false },
    ...snapshot,
  });
  await processJob({ ...job, head }, trigger);
}

function finishStatuses() {
  return mocks.request.mock.calls
    .filter(([endpoint]) => endpoint === 'finish')
    .map(([, body]) => body.status);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'preview' });
  mocks.reviewDefaults.mockReturnValue([]);
  mocks.request.mockResolvedValue({ ok: true });
  mocks.review.mockResolvedValue({ summary: 'Clean', verdict: 'clean', findings: [], outsideDiff: [] });
  mocks.flowcheck.mockResolvedValue({ flowcheckStatus: 'passed', flowcheckFlowCount: 0, flowcheckPassedCount: 0 });
  mocks.eventFor.mockReturnValue('synchronize');
  mocks.publish.mockResolvedValue(12);
  mocks.preflight.mockResolvedValue(undefined);
  mocks.listFindingStates.mockReturnValue([]);
  mocks.listPreferences.mockReturnValue([]);
  mocks.deleteFindingStatesByPrefix.mockReturnValue(0);
  mocks.isPreferenceKeyManual.mockReturnValue(false);
  mocks.purgeReviewsBefore.mockReturnValue(0);
  mocks.getWorkerSetting.mockReturnValue(undefined);
});

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('automatic review triggers (SET-3, TRIG-1, TRIG-30)', () => {
  it('runs an automatic review when the repository leaves enabled and autoReview unset', async () => {
    await processWith({}, 'open');
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(finishStatuses()).toEqual(['completed']);
  });

  it('skips an automatic push review when the repository sets enabled to false, and records why', async () => {
    await processWith({ enabled: false }, 'push');
    expect(mocks.review).not.toHaveBeenCalled();
    expect(mocks.filterReason).toHaveBeenCalledWith('job', 'automatic reviews are disabled');
    expect(finishStatuses()).toEqual(['filtered']);
  });

  it('still runs a manual rerun when the repository sets enabled to false', async () => {
    await processWith({ enabled: false });
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(finishStatuses()).toEqual(['completed']);
  });

  it('skips automatic reviews when only the dashboard default disables them for a repository without its own config', async () => {
    mocks.reviewDefaults.mockReturnValue([{ enabled: false }]);
    await processWith(undefined, 'open');
    expect(mocks.review).not.toHaveBeenCalled();
    expect(finishStatuses()).toEqual(['filtered']);
  });

  it('lets the repository config re-enable automatic reviews over a disabled dashboard default', async () => {
    mocks.reviewDefaults.mockReturnValue([{ enabled: false }]);
    await processWith({ enabled: true }, 'open');
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(finishStatuses()).toEqual(['completed']);
  });

  it.each([
    [['open'], { open: true, push: false, rebase: false }],
    [['push'], { open: true, push: true, rebase: false }],
    [['rebase'], { open: true, push: true, rebase: true }],
    [[], { open: false, push: false, rebase: false }],
  ] as const)('autoReview %j lets only the listed events and the ones before them start a review', async (autoReview, allowed) => {
    for (const trigger of ['open', 'push', 'rebase'] as const) {
      mocks.review.mockClear();
      mocks.request.mockClear();
      await processWith({ autoReview }, trigger);
      expect(mocks.review.mock.calls.length > 0, `${trigger} with autoReview ${JSON.stringify(autoReview)}`).toBe(allowed[trigger]);
      expect(finishStatuses()).toEqual([allowed[trigger] ? 'completed' : 'filtered']);
    }
  });

  it('still runs a manual rerun when autoReview is an empty list', async () => {
    await processWith({ autoReview: [] });
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(finishStatuses()).toEqual(['completed']);
  });
});

describe('strictness through processJob (OUT-57)', () => {


  it('OUT-57 rejects an invalid strictness in the repository config instead of ignoring it', async () => {
    await processWith({ strictness: 4 }, 'open');
    expect(mocks.review).not.toHaveBeenCalled();
    // The faked WorkerError here drops the message; the message itself is asserted on the policy loader.
    expect(mocks.failureReason).toHaveBeenCalledWith('job', expect.stringContaining('review_failed'));
    expect(finishStatuses()).not.toContain('completed');
  });
});

describe('draft override through processJob (TRIG-4)', () => {
  it.each([['draft', false], ['manual', true]] as const)('TRIG-4 a %s trigger passes draft %s to the draft filter', async (trigger, draft) => {
    await processWith({}, trigger, { facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Add retries', description: 'Body', draft: true } });
    expect(mocks.preflight).toHaveBeenCalledWith(expect.objectContaining({ draft }));
  });
});

describe('a retried review keeps the event that asked for it (TRIG-4)', () => {
  it('TRIG-4 saves the draft trigger again when the failure will be retried', async () => {
    mocks.preflight.mockRejectedValue(new Error('provider_unavailable'));
    await processWith({}, 'draft');
    expect(mocks.saveTrigger).toHaveBeenCalledWith(expect.objectContaining({ number: job.number, trigger: 'draft' }));
  });
});


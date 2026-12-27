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
  takeTier: vi.fn(),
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
  takeReviewTier: mocks.takeTier,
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
  const directory = await mkdtemp('/tmp/jobs-tier-');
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
async function processWith(config: unknown, trigger: ReviewTrigger) {
  const { directory, head } = await repositoryWith(config);
  mocks.fetch.mockResolvedValue({
    repositoryPath: directory, base: '0'.repeat(40), policyRef: head, head,
    previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false },
    facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Add retries', description: 'Body', draft: false },
  });
  await processJob({ ...job, head }, trigger);
}

/** The tier handed to the review engine, whatever position the options object takes in the call. */
function reviewedTier() {
  const [call] = mocks.review.mock.calls;
  return call?.find((argument: unknown) => typeof argument === 'object' && argument !== null && 'tier' in argument)?.tier;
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
  mocks.takeTier.mockReturnValue(undefined);
});

afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('review tier gate (TIER-4, TIER-5, TIER-8, TIER-10)', () => {
  it('TIER-10 an automatic open trigger under effort NONE is filtered before any review runs', async () => {
    await processWith({ effort: 'NONE' }, 'open');
    expect(mocks.review).not.toHaveBeenCalled();
    expect(mocks.filterReason).toHaveBeenCalledWith('job', 'automatic reviews are off for this pull request');
  });

  it('TIER-10 a manual run under effort NONE still reviews at an automatic depth', async () => {
    await processWith({ effort: 'NONE' }, 'manual');
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(mocks.filterReason).not.toHaveBeenCalledWith('job', expect.anything());
    expect(['BASE', 'PLUS', 'APEX']).toContain(reviewedTier());
  });

  it('TIER-5 passes the configured tier to the review engine', async () => {
    await processWith({ effort: 'BASE' }, 'open');
    expect(mocks.review).toHaveBeenCalledOnce();
    expect(reviewedTier()).toBe('BASE');
  });

  it('TIER-8 stores the tier that ran on the saved review', async () => {
    await processWith({ effort: 'PLUS' }, 'open');
    expect(mocks.save).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ tier: 'PLUS' }), expect.anything());
  });

  it('TIER-4 a stored comment request raises a manual run to the requested tier', async () => {
    mocks.takeTier.mockReturnValue({ tier: 'APEX', source: 'comment' });
    await processWith({ effort: 'BASE' }, 'manual');
    expect(mocks.takeTier).toHaveBeenCalled();
    expect(reviewedTier()).toBe('APEX');
  });

  it('TIER-4 a stored comment request is not consumed by an automatic trigger', async () => {
    mocks.takeTier.mockReturnValue({ tier: 'APEX', source: 'comment' });
    await processWith({ effort: 'BASE' }, 'open');
    expect(mocks.takeTier).not.toHaveBeenCalled();
    expect(reviewedTier()).toBe('BASE');
  });
});

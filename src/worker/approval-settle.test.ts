import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from './types.ts';

// Real settlement path: processJob -> settleApproval -> autoApproveReview (real github.ts) ->
// decideAutoApproval / applyAutoApproval, with only the GitHub HTTP client faked. The policy is
// loaded from a real git repository, and the temp dataDir is the only filesystem state.
// vi.hoisted runs before static imports, so node:fs is loaded here, not at module top.
const fixture = await vi.hoisted(async () => {
  const { mkdtemp, writeFile } = await import('node:fs/promises');
  const dataDir = await mkdtemp('/tmp/approval-settle-');
  const keyFile = `${dataDir}/app-key.pem`;
  await writeFile(keyFile, '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n');
  return { dataDir, keyFile };
});

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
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
  overrides: vi.fn(),
  reviewDefaults: vi.fn((): unknown[] => []),
  pullGet: vi.fn(),
  listReviews: vi.fn(),
  createReview: vi.fn(),
  dismissReview: vi.fn(),
}));

vi.mock('./config.ts', () => ({
  dataDir: fixture.dataDir,
  getProvider: vi.fn(),
  github: { success: true, data: { appId: 1, installationId: 1, privateKeyFile: fixture.keyFile } },
}));
// The GitHub HTTP client is the only fake: octokit's REST methods, with pagination resolving `data`.
vi.mock('@octokit/rest', () => ({
  Octokit: class {
    auth = async () => ({ token: 'installation-token' });
    rest = {
      pulls: {
        get: mocks.pullGet,
        listReviews: mocks.listReviews,
        createReview: mocks.createReview,
        dismissReview: mocks.dismissReview,
      },
    };
    paginate = async (method: (query: object) => Promise<{ data: unknown }>, query: object) => (await method(query)).data;
  },
}));
vi.mock('./api-v1/rules-store.ts', async (importOriginal) => ({ ...await importOriginal<typeof import('./api-v1/rules-store.ts')>(), listStoredRules: () => [] }));
vi.mock('./remote.ts', () => ({ request: mocks.request }));
vi.mock('./github.ts', async (importOriginal) => ({
  ...await importOriginal<typeof import('./github.ts')>(),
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
  keywordIndexPath: (owner: string, repo: string) => `${fixture.dataDir}/index/${owner}.${repo}.sqlite`,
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
  getFlowcheckService: () => ({ eventFor: mocks.eventFor, settings: { getOverrides: mocks.overrides } }),
}));

import { execFileSync } from 'node:child_process';
import { processJob } from './jobs.ts';

const OLD_HEAD = '3'.repeat(40);
const BOT = 'greptile-bot';
const job: Job = {
  id: 'job', lease: 'lease', generation: 1, owner: 'acme', repo: 'app', number: 42,
  head: '1'.repeat(40), installationId: 1, status: 'running', createdAt: 0,
};

let repositoryPath = '';
let reviewedHead = '';
const previousBotLogin = process.env.GITHUB_BOT_LOGIN;

// A clean 5/5 review whose policy enables auto-approve; the review engine supplies the resolved policy.
const cleanReview = (autoApprove: { enabled: boolean; riskCeiling?: string } = { enabled: true, riskCeiling: 'critical' }) => ({
  summary: 'Clean', verdict: 'clean', confidence: 5, findings: [], outsideDiff: [], autoApprove,
});

const pull = (labels: string[] = [], baseRef = 'main') => ({
  data: {
    state: 'open', merged_at: null, draft: false, title: 'Fix the total', body: 'Body',
    user: { login: 'octocat' }, base: { ref: baseRef }, head: { sha: job.head },
    labels: labels.map((name) => ({ name })),
  },
});

const priorBotApproval = { id: 9, state: 'APPROVED', commit_id: OLD_HEAD, user: { login: BOT } };

const finishStatus = () => mocks.request.mock.calls.find(([route]) => route === 'finish')?.[1]?.status;

beforeAll(() => {
  repositoryPath = fixture.dataDir + '/repo';
  execFileSync('git', ['init', '--quiet', repositoryPath]);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: repositoryPath, encoding: 'utf8' }).trim();
  git('commit', '--quiet', '--allow-empty', '-m', 'base');
  reviewedHead = git('rev-parse', 'HEAD');
});

afterAll(() => {
  if (previousBotLogin === undefined) delete process.env.GITHUB_BOT_LOGIN;
  else process.env.GITHUB_BOT_LOGIN = previousBotLogin;
});

beforeEach(() => {
  vi.clearAllMocks();
  process.env.GITHUB_BOT_LOGIN = BOT;
  mocks.settings.mockReturnValue({ provider: 'ollama', mode: 'automatic' });
  mocks.overrides.mockImplementation((key: string) => (key === '*' ? { autoApprove: true } : undefined));
  mocks.reviewDefaults.mockReturnValue([]);
  mocks.fetch.mockResolvedValue({
    repositoryPath, base: '0'.repeat(40), policyRef: reviewedHead, head: job.head,
    previousDiscussion: { unresolved: [], feedback: [], findings: [], readFailed: false },
    facts: { labels: [], author: 'octocat', baseBranch: 'main', title: 'Fix the total', description: 'Body', draft: false },
  });
  mocks.review.mockResolvedValue(cleanReview());
  mocks.flowcheck.mockResolvedValue({ flowcheckStatus: 'passed', flowcheckFlowCount: 1, flowcheckPassedCount: 1 });
  mocks.eventFor.mockReturnValue('synchronize');
  mocks.request.mockResolvedValue({ ok: true });
  mocks.preflight.mockResolvedValue(undefined);
  mocks.listFindingStates.mockReturnValue([]);
  mocks.listPreferences.mockReturnValue([]);
  mocks.deleteFindingStatesByPrefix.mockReturnValue(0);
  mocks.isPreferenceKeyManual.mockReturnValue(false);
  mocks.purgeReviewsBefore.mockReturnValue(0);
  mocks.getWorkerSetting.mockReturnValue(undefined);
  mocks.pullGet.mockResolvedValue(pull());
  mocks.listReviews.mockResolvedValue({ data: [] });
  mocks.createReview.mockResolvedValue({ data: {} });
  mocks.dismissReview.mockResolvedValue({ data: {} });
});

describe('approval settlement through processJob', () => {
  it('approves the reviewed head when every gate passes (APPR-8 recovery)', async () => {
    await processJob(job);
    expect(mocks.createReview).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', repo: 'app', pull_number: 42, commit_id: job.head, event: 'APPROVE' }));
    expect(mocks.dismissReview).not.toHaveBeenCalled();
    expect(finishStatus()).toBe('completed');
  });

  it('dismisses an earlier bot approval when the new head fails the Flowcheck gate (APPR-8)', async () => {
    mocks.listReviews.mockResolvedValue({ data: [priorBotApproval] });
    mocks.flowcheck.mockResolvedValue({ flowcheckStatus: 'failed', flowcheckFlowCount: 1, flowcheckPassedCount: 0 });
    await processJob(job);
    expect(mocks.dismissReview).toHaveBeenCalledWith(expect.objectContaining({ owner: 'acme', repo: 'app', pull_number: 42, review_id: 9 }));
    expect(mocks.createReview).not.toHaveBeenCalled();
    expect(finishStatus()).toBe('completed');
  });

  it('dismisses an earlier bot approval when the new head is filtered (APPR-8)', async () => {
    // The dashboard default layer excludes the base branch, so the regular review filter matches the live facts.
    mocks.reviewDefaults.mockReturnValue([{ excludeBranches: ['main'] }]);
    mocks.listReviews.mockResolvedValue({ data: [priorBotApproval] });
    await processJob(job);
    expect(mocks.dismissReview).toHaveBeenCalledWith(expect.objectContaining({ pull_number: 42, review_id: 9 }));
    expect(mocks.createReview).not.toHaveBeenCalled();
    expect(finishStatus()).toBe('completed');
  });

  it('dismisses an earlier bot approval when auto-approve is off for the new head (APPR-8)', async () => {
    mocks.review.mockResolvedValue(cleanReview({ enabled: false }));
    mocks.listReviews.mockResolvedValue({ data: [priorBotApproval] });
    await processJob(job);
    expect(mocks.dismissReview).toHaveBeenCalledWith(expect.objectContaining({ pull_number: 42, review_id: 9 }));
    expect(mocks.createReview).not.toHaveBeenCalled();
    expect(finishStatus()).toBe('completed');
  });

  it('withholds approval when a blocked label is on the pull request (APPR-6)', async () => {
    mocks.pullGet.mockResolvedValue(pull(['Do-Not-Merge']));
    await processJob(job);
    expect(mocks.createReview).not.toHaveBeenCalled();
    expect(finishStatus()).toBe('completed');
  });

  it('withholds approval when a regular review filter matches the pull request (APPR-6)', async () => {
    mocks.reviewDefaults.mockReturnValue([{ excludeBranches: ['main'] }]);
    await processJob(job);
    expect(mocks.createReview).not.toHaveBeenCalled();
    expect(mocks.dismissReview).not.toHaveBeenCalled();
    expect(finishStatus()).toBe('completed');
  });
});

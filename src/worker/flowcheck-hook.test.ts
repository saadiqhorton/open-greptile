import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLOWCHECK_COMMENT_MARKER } from '../flowcheck/publish-summary.ts';
import type { FlowcheckRun, JourneyReport } from '../flowcheck/types.ts';
import {
  FLOWCHECK_CHECK_NAME, publishFlowcheckRun, type CheckListQuery, type CheckUpdate, type CheckWrite,
  type CommentQuery, type CommentUpdate, type CommentWrite, type FileQuery,
  type FlowcheckCheckRecord, type FlowcheckCommentRecord, type FlowcheckReviewCommentRecord,
  type PullQuery, type ReviewCommentQuery, type ReviewCommentUpdate, type ReviewCommentWrite,
} from './flowcheck-publish.ts';
import { runFlowcheckForJob, startFlowcheckForPull } from './flowcheck-hook.ts';
import type { Job } from './types.ts';

const { runMock, startMock, artifactsMock, diffMock, getOverridesMock } = vi.hoisted(() => ({
  runMock: vi.fn(), startMock: vi.fn(), artifactsMock: vi.fn(), diffMock: vi.fn(), getOverridesMock: vi.fn(),
}));
vi.mock('./config.ts', () => ({ dataDir: '/unused', github: { success: false } }));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({
    run: runMock, startRun: startMock, evidence: { listArtifacts: artifactsMock },
    settings: { getOverrides: getOverridesMock },
  }),
}));
vi.mock('../flowcheck/changes.ts', () => ({ diffChangedLines: diffMock }));
vi.mock('./status.ts', () => ({ resolvePublicUrl: () => 'https://review.example.com/' }));

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'c'.repeat(40);
const BASE = 'b'.repeat(40);
const MERGE_BASE = 'd'.repeat(40);
const BOT = 'open-greptile[bot]';

const job: Job = {
  id: 'job-1', generation: 1, owner: 'acme', repo: 'app', number: 7, head: HEAD,
  installationId: 3, status: 'running', createdAt: 1,
};
const facts = { repositoryPath: '/repo', baseSha: BASE, diffBaseSha: MERGE_BASE, headSha: HEAD };

function resultRun(overrides: Partial<FlowcheckRun> = {}): FlowcheckRun {
  return {
    id: 'run-1', owner: 'acme', repo: 'app', number: 7, head: HEAD, status: 'passed',
    flowCount: 2, passedCount: 2, failedCount: 0, startedAt: 1, finishedAt: 2, trigger: 'pull_request',
    results: {
      setup: { status: 'passed' },
      flows: [{ flowId: 'billing', title: 'Billing', status: 'passed', attempts: [], durationMs: 10 }],
    },
    ...overrides,
  };
}

function journeyReport(overrides: Partial<JourneyReport> = {}): JourneyReport {
  return {
    journeys: [{
      journeyId: 'checkout', title: 'Checkout', origin: 'custom', status: 'failed',
      steps: [{ action: 'Pay', checks: [{ text: 'Payment accepted', status: 'failed', severity: 'P1' }] }],
      captions: [], durationMs: 100, video: 'checkout-0-recording.webm',
    }],
    findings: [{
      journeyId: 'checkout', step: 2, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined',
    }],
    blockers: [],
    attempts: 1,
    ...overrides,
  };
}

/** One page of a GitHub list endpoint, so a test can build a list longer than a publisher reads. */
function pageOf<T>(items: T[], query: { page: number; per_page: number }): T[] {
  return items.slice((query.page - 1) * query.per_page, query.page * query.per_page);
}

/**
 * A GitHub stand-in with the state a real pull request has: a comment that Flowcheck creates is
 * the one its next update finds, and a review comment it creates is one the next run's lookup
 * reports. Without that state, an assertion about updating instead of opening a second comment
 * would test nothing.
 *
 * `readDelayMs` makes every list call yield, so two publishers started together both read before
 * either writes unless they are serialized.
 */
function fakeClient(
  initialComments: FlowcheckCommentRecord[] = [],
  options: { readDelayMs?: number; reviewComments?: FlowcheckReviewCommentRecord[] } = {},
) {
  const comments = [...initialComments];
  const reviewComments: FlowcheckReviewCommentRecord[] = [...(options.reviewComments ?? [])];
  const nextId = { value: 100 };
  const nextReviewId = { value: 500 };
  const answer = async <T>(value: T): Promise<T> => {
    if (options.readDelayMs) await new Promise((resolve) => setTimeout(resolve, options.readDelayMs));
    return value;
  };
  return {
    listComments: vi.fn(async (query: CommentQuery) => answer({ data: pageOf(comments, query) })),
    createComment: vi.fn(async (query: CommentWrite) => {
      comments.push({ id: (nextId.value += 1), body: query.body, user: { login: BOT } });
      return {};
    }),
    updateComment: vi.fn(async (query: CommentUpdate) => {
      const existing = comments.find((comment) => comment.id === query.comment_id);
      if (existing) existing.body = query.body;
      return {};
    }),
    listCheckRuns: vi.fn(async (_query: CheckListQuery) => ({ data: { check_runs: [] as FlowcheckCheckRecord[] } })),
    createCheckRun: vi.fn(async (_query: CheckWrite) => ({})),
    updateCheckRun: vi.fn(async (_query: CheckUpdate) => ({})),
    getPullRequest: vi.fn(async (_query: PullQuery) => ({ data: { head: { sha: HEAD }, base: { sha: BASE } } })),
    listChangedFiles: vi.fn(async (_query: FileQuery) => ({ data: [] as Array<{ filename: string; patch?: string }> })),
    createReviewComment: vi.fn(async (query: ReviewCommentWrite) => {
      reviewComments.push({
        id: (nextReviewId.value += 1), body: query.body, path: query.path, line: query.line,
        commit_id: query.commit_id, user: { login: BOT },
      });
      return {};
    }),
    listReviewComments: vi.fn(async (query: ReviewCommentQuery) => answer({ data: pageOf(reviewComments, query) })),
    updateReviewComment: vi.fn(async (query: ReviewCommentUpdate) => {
      const existing = reviewComments.find((comment) => comment.id === query.comment_id);
      if (existing) existing.body = query.body;
      return {};
    }),
  };
}

/** A vi mock records its calls here; anything else on a client is not a mock. */
type RecordedSpy = { mock: { calls: readonly unknown[] } };

function isRecordedSpy(value: unknown): value is RecordedSpy {
  if (typeof value !== 'object' || value === null || !('mock' in value)) return false;
  const mock = value.mock;
  return typeof mock === 'object' && mock !== null && 'calls' in mock && Array.isArray(mock.calls);
}

/** Every GitHub call a client recorded, across all of its capabilities. */
function totalCalls(client: object): number {
  return Object.values(client).reduce((total, value) => total + (isRecordedSpy(value) ? value.mock.calls.length : 0), 0);
}

/** Every console diagnostic a test captured, joined for one assertion. */
const logged = (calls: readonly unknown[][]) => calls.map((call) => String(call[0])).join('\n');

beforeEach(() => {
  vi.clearAllMocks();
  getOverridesMock.mockReturnValue(undefined);
  process.env.GITHUB_BOT_LOGIN = BOT;
  runMock.mockResolvedValue(resultRun());
  artifactsMock.mockResolvedValue([]);
  diffMock.mockResolvedValue([{ path: 'src/app.ts', lines: [8, 9] }]);
});
afterEach(() => vi.restoreAllMocks());

describe('runFlowcheckForJob publication', () => {
  it('delegates execution and touches GitHub not at all in preview or simulation mode', async () => {
    const client = fakeClient();
    const outcome = await runFlowcheckForJob(job, facts, { posting: false, client });
    expect(runMock).toHaveBeenCalledWith(expect.objectContaining({
      job, repositoryPath: '/repo', baseSha: BASE, diffBaseSha: MERGE_BASE, headSha: HEAD, posting: false, trigger: 'pull_request',
    }));
    expect(runMock.mock.calls[0][0].onUpdate).toBeUndefined();
    expect(outcome).toEqual({ flowcheckStatus: 'passed', flowcheckFlowCount: 2, flowcheckPassedCount: 2 });
    expect(totalCalls(client)).toBe(0);

    runMock.mockClear();
    await runFlowcheckForJob(job, facts, { trigger: 'simulation', client });
    expect(runMock).toHaveBeenCalledWith(expect.objectContaining({ posting: false, trigger: 'simulation' }));
    expect(runMock.mock.calls[0][0].onUpdate).toBeUndefined();
    expect(totalCalls(client)).toBe(0);
  });


  it('updates only the marker comment this repository bot wrote, never another account quoting it', async () => {
    const marker = `${FLOWCHECK_COMMENT_MARKER}\nstale`;
    const client = fakeClient([
      { id: 1, body: marker, user: { login: 'someone-else' } },
      { id: 2, body: marker, user: { login: BOT } },
    ]);
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.updateComment).toHaveBeenCalledTimes(1);
    expect(client.updateComment.mock.calls[0][0]).toMatchObject({ comment_id: 2 });
    const body = client.updateComment.mock.calls[0][0].body;
    expect(body).toContain('tab=flowcheck');
    expect(body).toContain('review=job-1');
  });

  it('opens no comment when it cannot tell which comment the bot owns, but still reports the verdict', async () => {
    delete process.env.GITHUB_BOT_LOGIN;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const client = fakeClient();
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(logged(error.mock.calls)).toContain('GITHUB_BOT_LOGIN');
    expect(client.createCheckRun).toHaveBeenCalledTimes(1);
  });

  it('reports journeys that produced no finding in the comment only, with no review comment', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'passed', flowCount: 1, passedCount: 1, failedCount: 0,
      report: journeyReport({
        journeys: [{
          journeyId: 'checkout', title: 'Checkout', origin: 'custom', status: 'passed',
          steps: [{ action: 'Checkout', checks: [{ text: 'Completed', status: 'passed' }] }], captions: [], durationMs: 100,
        }],
        findings: [],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    const body = client.createComment.mock.calls[0][0].body;
    expect(body).toContain('**Pass**: Checkout');
    expect(body).not.toContain('### Findings');
    expect(client.createReviewComment).not.toHaveBeenCalled();
    expect(client.createCheckRun.mock.calls[0][0]).toMatchObject({ conclusion: 'success' });
  });

  it('renders the journey report, its recording link and its findings in the comment', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'failed', flowCount: 1, passedCount: 0, failedCount: 1, report: journeyReport(),
    }));
    await runFlowcheckForJob(job, facts, { client });
    const body = client.createComment.mock.calls[0][0].body;
    expect(body.startsWith(FLOWCHECK_COMMENT_MARKER)).toBe(true);
    expect(body).toContain('**Fail**: Checkout');
    expect(body).toContain('[recording: checkout\\-0\\-recording\\.webm]');
    expect(body).toContain('flow=checkout');
    expect(body).toContain('[P1] Payment blocked');
    expect(body).toContain('Card was declined');
  });

  it('publishes ordered tested outcomes, custom edit and environment destinations, and retry context once', async () => {
    const client = fakeClient();
    const baseJourney = journeyReport().journeys[0];
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        journeys: [
          { ...baseJourney, journeyId: 'partial', title: 'Partial', status: 'incomplete',
            steps: [{ action: 'Start', checks: [{ text: 'Started', status: 'passed' }, { text: 'Finish', status: 'blocked' }] }] },
          { ...baseJourney, journeyId: 'custom / flow', title: 'Broken @team | flow', problem: 'Missing [button]',
            steps: [{ action: 'Pay', checks: [{ text: 'Paid', status: 'failed' }, { text: 'Receipt', status: 'not_attempted' }] }] },
          { ...baseJourney, journeyId: 'untested', title: 'Never attempted', status: 'passed', video: undefined,
            steps: [{ action: 'Open', checks: [{ text: 'Opened', status: 'not_attempted' }] }] },
          { ...baseJourney, journeyId: 'pass', title: 'Working', status: 'passed',
            steps: [{ action: 'Open', checks: [{ text: 'Opened', status: 'passed' }] }] },
        ],
        blockers: [{ kind: 'missing_variable', message: 'Set @ops | TOKEN' }],
        attempts: 3, retryReason: 'Retry @ops after **timeout**',
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    const body = client.createComment.mock.calls[0][0].body;
    expect(body).toContain('Tested 3 flows, found 1 issue. Faced 1 blocker.');
    expect(body).toContain('Took 3 attempts. Retry reason: Retry @\u200bops after \\*\\*timeout\\*\\*.');
    expect(body).toContain('### Incomplete custom user flows');
    expect(body).toContain('Broken @\u200bteam \\| flow: Missing \\[button\\]');
    expect(body.indexOf('**Pass**: Working')).toBeLessThan(body.indexOf('**Fail (testing incomplete)**: Broken'));
    expect(body.indexOf('**Fail (testing incomplete)**: Broken')).toBeLessThan(body.indexOf('**Incomplete**: Partial'));
    expect(body).not.toContain('Never attempted');
    const edit = new URL(body.match(/\[Edit flow\]\(([^)]+)\)/)![1]);
    expect(Object.fromEntries(edit.searchParams)).toEqual({
      page: 'flowcheck', tab: 'flows', repo: 'acme/app', flow: 'custom / flow', edit: '1',
    });
    const environment = new URL(body.match(/\[configure your Flowcheck environment\]\(([^)]+)\)/)![1]);
    expect(Object.fromEntries(environment.searchParams)).toEqual({ page: 'flowcheck', tab: 'environments', repo: 'acme/app' });
    expect(body.match(/^## Flowcheck$/gm)).toHaveLength(1);
    expect(body.split(FLOWCHECK_COMMENT_MARKER)).toHaveLength(2);
    expect(body.match(/<!-- open-greptile:flowcheck-run:/g)).toHaveLength(1);
    expect(body.match(/\| Flow \| Result \| Attempts \| Evidence \|/g)).toHaveLength(1);
    expect(body).not.toContain('### User flows');
    expect(body).not.toContain('All ');
  });

  it('does not call unattempted checks a pass even when journey and run statuses say passed', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      report: journeyReport({
        journeys: [{ ...journeyReport().journeys[0], status: 'passed', steps: [] }],
        findings: [], blockers: [{ kind: 'missing_variable', message: 'Login unavailable' }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    const body = client.createComment.mock.calls[0][0].body;
    expect(body).toContain('No flows tested. This is not a pass.');
    expect(body).toContain('See Blockers below.');
    expect(body).toContain('### Blockers');
    expect(body).toContain('Login unavailable');
    expect(body).not.toContain('### What we tested');
    expect(body).not.toContain('All ');
  });

  it('keeps skipped and no-report reasons accurate without claiming untested success', async () => {
    const skippedClient = fakeClient([{ id: 1, body: FLOWCHECK_COMMENT_MARKER, user: { login: BOT } }]);
    runMock.mockResolvedValue(resultRun({
      status: 'skipped', reason: 'no_environment', results: undefined, flowCount: 0, passedCount: 0,
    }));
    await runFlowcheckForJob(job, facts, { client: skippedClient });
    expect(skippedClient.createComment).not.toHaveBeenCalled();
    const skipped = skippedClient.updateComment.mock.calls[0][0].body;
    expect(skipped).toContain('Flowcheck skipped this pull request: no Flowcheck environment is configured for this repository.');
    expect(skipped).not.toContain('passed');
    expect(skipped).toContain('No flows tested. This is not a pass. See Blockers below.');
    expect(skipped).toContain('### Blockers');
    const environment = skipped.match(/\[configure your Flowcheck environment\]\(([^)]+)\)/)?.[1];
    expect(new URL(environment!).searchParams.get('repo')).toBe('acme/app');
    expect(new URL(environment!).searchParams.get('tab')).toBe('environments');

    const emptyClient = fakeClient();
    runMock.mockResolvedValue(resultRun({ results: undefined, flowCount: 0, passedCount: 0 }));
    await runFlowcheckForJob(job, facts, { client: emptyClient });
    const empty = emptyClient.createComment.mock.calls[0][0].body;
    expect(empty).toContain('No flows tested. This is not a pass.');
    expect(empty).toContain('### Blockers');
    expect(empty).not.toContain('All 0 flows passed.');
  });

  it('caps the combined scripted and journey publication with one truncation notice', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      report: journeyReport({
        findings: Array.from({ length: 400 }, (_, index) => ({
          journeyId: 'checkout', step: 0, check: 0, severity: 'P1' as const,
          title: `Finding ${index}`, detail: 'detail '.repeat(100),
        })),
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    const body = client.createComment.mock.calls[0][0].body;
    expect(body.length).toBeLessThanOrEqual(60000);
    expect(body.match(/output was truncated/g)).toHaveLength(1);
    expect(body.match(/^## Flowcheck$/gm)).toHaveLength(1);
    // Each scripted flow row carries a link to that flow on the Flowcheck tab.
    expect(body).toMatch(/\| Billing \[▶\]\([^)]*flow=billing[^)]*\) \| Passed \|/);
  });

  it('links a Play position the dashboard reads back as the finding it names', async () => {
    const client = fakeClient();
    // A finding records the 0-based index it was read from; the dashboard reads 1-based values.
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [
          { journeyId: 'checkout', step: 0, check: 0, severity: 'P1', title: 'first check', detail: 'd' },
          { journeyId: 'checkout', step: 2, check: 1, severity: 'P2', title: 'later check', detail: 'd' },
        ],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    const body = client.createComment.mock.calls[0][0].body;
    const links = [...body.matchAll(/\[Play\]\(([^)]+)\)/g)].map((match) => new URL(match[1]));
    expect(links).toHaveLength(2);
    expect(links[0].searchParams.get('flow')).toBe('checkout');
    expect(links[0].searchParams.get('step')).toBe('1');
    expect(links[0].searchParams.get('check')).toBe('1');
    expect(links[1].searchParams.get('step')).toBe('3');
    expect(links[1].searchParams.get('check')).toBe('2');
  });

  it('escapes model-written finding prose so a page cannot inject markup or mention an account', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{
          journeyId: 'checkout', step: 1, check: 0, severity: 'P1',
          title: '@octocat [click](javascript:alert) **bold**',
          detail: 'Page said <img src=x> and pinged @maintainer',
          path: 'src/app.ts', line: 8,
        }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    const inline = client.createReviewComment.mock.calls[0][0].body;
    expect(inline).not.toContain('@octocat');
    expect(inline).not.toContain('@maintainer');
    // A link or an HTML tag the page wrote cannot reach the comment as live Markdown.
    expect(inline).not.toContain('](javascript');
    expect(inline).not.toContain('**bold**');
    expect(inline).not.toMatch(/(?<!\\)<img/);
    expect(inline).toContain('\\[click\\]\\(javascript\\:alert\\)');
    expect(inline).toContain('\\<img src\\=x\\>');
  });

  it('anchors a finding only on a line this revision adds and reports one verdict check run', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'failed', flowCount: 1, passedCount: 0, failedCount: 1,
      report: journeyReport({
        findings: [
          { journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'changed line', detail: 'detail', path: 'src/app.ts', line: 8 },
          { journeyId: 'checkout', step: 2, check: 0, severity: 'P1', title: 'untouched line', detail: 'detail', path: 'src/app.ts', line: 800 },
          { journeyId: 'checkout', step: 3, check: 0, severity: 'P2', title: 'no anchor', detail: 'detail' },
          { journeyId: 'checkout', step: 4, check: 0, severity: 'P2', title: 'other file', detail: 'detail', path: 'src/other.ts', line: 8 },
        ],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createCheckRun).toHaveBeenCalledTimes(1);
    expect(client.createCheckRun.mock.calls[0][0]).toMatchObject({
      name: FLOWCHECK_CHECK_NAME, head_sha: HEAD, conclusion: 'failure', status: 'completed',
    });
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.createReviewComment.mock.calls[0][0]).toMatchObject({
      path: 'src/app.ts', line: 8, side: 'RIGHT', commit_id: HEAD,
    });
    expect(client.createReviewComment.mock.calls[0][0].body).toContain('P1');
  });

  it('falls back to the API diff when the local checkout cannot produce one', async () => {
    const client = fakeClient();
    diffMock.mockRejectedValue(new Error('git failed'));
    // Only added right-hand lines are anchorable: 1, 2 and 3 here, never the context lines.
    client.listChangedFiles.mockResolvedValue({
      data: [{ filename: 'src/app.ts', patch: '@@ -1,2 +1,3 @@\n+added at one\n+added at two\n+added at three\n' }],
    });
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'on added line', detail: 'd', path: 'src/app.ts', line: 2 }],
      }),
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.createReviewComment.mock.calls[0][0]).toMatchObject({ line: 2 });
  });

  it('anchors from the merge base, never the base-branch tip the policy came from', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'on added line', detail: 'd', path: 'src/app.ts', line: 8 }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(diffMock).toHaveBeenCalledWith('/repo', MERGE_BASE, HEAD);
    expect(diffMock.mock.calls[0][1]).not.toBe(BASE);
    expect(client.listChangedFiles).not.toHaveBeenCalled();
  });

  it('does not repeat an identical finding when the same head is reviewed again', async () => {
    const client = fakeClient();
    const reported = resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 }],
      }),
    });
    runMock.mockResolvedValue(reported);
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);

    // The generator names every proposed journey afresh between runs; the issue is still the same.
    runMock.mockResolvedValue({
      ...reported,
      report: journeyReport({
        findings: [{ journeyId: '9b1c0e7a-5f2d-4a81-b3c6-2f4f6c1d8e55', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 }],
      }),
    });
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.updateReviewComment).not.toHaveBeenCalled();

    // The same issue restated in new words keeps its place and its single comment.
    runMock.mockResolvedValue({
      ...reported,
      report: journeyReport({
        findings: [{ journeyId: '0d6b2a34-11c7-4c02-8a4e-73b0f7c9dd21', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'The card form rejected the charge', path: 'src/app.ts', line: 8 }],
      }),
    });
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.updateReviewComment).toHaveBeenCalledTimes(1);
    expect(client.updateReviewComment.mock.calls[0][0].body).toContain('rejected the charge');
    const { data } = await client.listReviewComments({
      owner: 'acme', repo: 'app', pull_number: 7, per_page: 100, page: 1,
    });
    expect(data).toHaveLength(1);
    expect(client.updateReviewComment.mock.calls[0][0].comment_id).toBe(data[0].id);
  });

  it('reuses one inline comment for the same issue when a rerun generates a different journey id', async () => {
    const client = fakeClient();
    for (const journeyId of ['7f4d3a90-2c1b-4e55-9d00-6a1f2b3c4d5e', 'c2a8e6f1-90b7-4d33-8f6a-1e5b7c9d0a2f']) {
      runMock.mockResolvedValue(resultRun({
        status: 'failed', failedCount: 1,
        report: journeyReport({
          findings: [{ journeyId, step: 0, check: 0, severity: 'P2', title: 'Save button loses the cart', detail: 'Cart empties', path: 'src/app.ts', line: 9 }],
        }),
      }));
      await runFlowcheckForJob(job, facts, { client });
    }
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.updateReviewComment).not.toHaveBeenCalled();
    const { data } = await client.listReviewComments({ owner: 'acme', repo: 'app', pull_number: 7, per_page: 100, page: 1 });
    expect(data).toHaveLength(1);
  });

  it('keeps a distinct issue on the same line as its own comment', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [
          { journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 },
          { journeyId: 'checkout', step: 1, check: 1, severity: 'P2', title: 'Total mislabelled', detail: 'The total says VAT twice', path: 'src/app.ts', line: 8 },
        ],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createReviewComment).toHaveBeenCalledTimes(2);
    const bodies = client.createReviewComment.mock.calls.map((call) => call[0].body);
    expect(bodies.filter((body) => body.includes('Payment blocked'))).toHaveLength(1);
    expect(bodies.filter((body) => body.includes('Total mislabelled'))).toHaveLength(1);
  });

  it('posts no inline finding when it cannot tell which findings are already posted', async () => {
    const client = fakeClient();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    client.listReviewComments.mockRejectedValue(new Error('review comments unavailable'));
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createReviewComment).not.toHaveBeenCalled();
    expect(logged(error.mock.calls)).toContain('already has');
    // The finding is still reported where every reader sees it, and the verdict still lands.
    expect(client.createComment.mock.calls[0][0].body).toContain('Payment blocked');
    expect(client.createCheckRun.mock.calls[0][0]).toMatchObject({ conclusion: 'failure' });
  });

  it('writes no verdict, check or finding when GitHub cannot report the pull-request head', async () => {
    const full = fakeClient();
    const { getPullRequest: _omitted, ...client } = full;
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // The initial unresolved state may still open its comment, which is all it claims to be.
    await publishFlowcheckRun({
      job, client, allowCreate: true,
      run: resultRun({ status: 'running', finishedAt: undefined, flowCount: 0, passedCount: 0, results: undefined }),
    });
    expect(full.createComment).toHaveBeenCalledTimes(1);
    expect(full.createComment.mock.calls[0][0].body).toContain('Flowcheck is running.');

    // The verdict cannot be attached to a head nobody confirmed, so nothing else is written.
    const before = totalCalls(full);
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(totalCalls(full)).toBe(before);
    expect(full.createCheckRun).not.toHaveBeenCalled();
    expect(full.createReviewComment).not.toHaveBeenCalled();
    expect(logged(error.mock.calls)).toContain('cannot report the pull-request head');
    // Nor is the running comment withdrawn on a staleness that was never established.
    expect(full.updateComment).not.toHaveBeenCalled();
  });

  it('opens no second marker comment when the comment list does not end inside its page limit', async () => {
    const noise: FlowcheckCommentRecord[] = Array.from({ length: 1000 }, (_, index) => ({
      id: index + 1, body: `unrelated comment ${index}`, user: { login: 'someone-else' },
    }));
    const client = fakeClient(noise);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runFlowcheckForJob(job, facts, { client });
    expect(client.listComments).toHaveBeenCalledTimes(10);
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(logged(error.mock.calls)).toContain('did not end within 10 pages');
  });

  it('opens no second inline comment when the review-comment list does not end inside its page limit', async () => {
    const noise: FlowcheckReviewCommentRecord[] = Array.from({ length: 1000 }, (_, index) => ({
      id: index + 1, body: 'someone else\'s review comment', path: 'src/app.ts', line: 8, user: { login: 'someone-else' },
    }));
    const client = fakeClient([], { reviewComments: noise });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.listReviewComments).toHaveBeenCalledTimes(10);
    expect(client.createReviewComment).not.toHaveBeenCalled();
    expect(logged(error.mock.calls)).toContain('did not end within 10 pages');
  });

  it('serializes concurrent publications of one pull request into one marker comment', async () => {
    // Both runs would read "no comment and no such finding" and each create one without the lock.
    const client = fakeClient([], { readDelayMs: 5 });
    const report = journeyReport({
      findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'Payment blocked', detail: 'Card was declined', path: 'src/app.ts', line: 8 }],
    });
    const newer = resultRun({
      id: 'run-newer', startedAt: 20, status: 'failed', passedCount: 1, failedCount: 1, report,
    });
    const older = resultRun({ id: 'run-older', startedAt: 10, report });
    // The newer run publishes first; the older one follows and must not restate its own result.
    await Promise.all([
      publishFlowcheckRun({ job, run: newer, client, repositoryPath: '/repo', diffBaseSha: MERGE_BASE }),
      publishFlowcheckRun({ job, run: older, client, repositoryPath: '/repo', diffBaseSha: MERGE_BASE }),
    ]);
    expect(client.createComment).toHaveBeenCalledTimes(1);
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.updateComment).not.toHaveBeenCalled();
    const { data } = await client.listReviewComments({ owner: 'acme', repo: 'app', pull_number: 7, per_page: 100, page: 1 });
    expect(data).toHaveLength(1);
    const comment = (await client.listComments({ owner: 'acme', repo: 'app', issue_number: 7, per_page: 100, page: 1 })).data;
    expect(comment).toHaveLength(1);
    // The newer run's result is the one left standing.
    expect(comment[0].body).toContain('flowcheck-run:20-run-newer');
    expect(comment[0].body).toContain('1 of 2 flows failed.');
  });

  it('counts an added line whose own text starts with "++" and every later line after it', async () => {
    const client = fakeClient();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    diffMock.mockRejectedValue(new Error('git failed'));
    // The per-file patch starts at its first hunk, so the `+++i;` row is an added line whose own
    // text begins with `++`, not a file header.
    client.listChangedFiles.mockResolvedValue({
      data: [{
        filename: 'src/app.ts',
        patch: [
          '@@ -1,2 +5,4 @@',
          ' context five',
          '+++i;',
          '+added seven',
          '-removed',
          ' context nine',
          '\\ No newline at end of file',
        ].join('\n'),
      }],
    });
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'on the late line', detail: 'd', path: 'src/app.ts', line: 7 }],
      }),
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(logged(error.mock.calls)).toContain('asking GitHub instead');
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.createReviewComment.mock.calls[0][0]).toMatchObject({ line: 7, path: 'src/app.ts' });
    expect(client.listChangedFiles).toHaveBeenCalledWith(expect.objectContaining({ page: 1 }));
  });

  it('does not count a file header outside a hunk as an added line', async () => {
    const client = fakeClient();
    diffMock.mockRejectedValue(new Error('git failed'));
    client.listChangedFiles.mockResolvedValue({
      data: [{ filename: 'src/app.ts', patch: '+++ b/src/app.ts\n@@ -1,1 +1,1 @@\n-old line\n+replacement line' }],
    });
    runMock.mockResolvedValue(resultRun({
      status: 'failed', failedCount: 1,
      report: journeyReport({
        findings: [{ journeyId: 'checkout', step: 1, check: 0, severity: 'P1', title: 'replacement', detail: 'd', path: 'src/app.ts', line: 1 }],
      }),
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createReviewComment).toHaveBeenCalledTimes(1);
    expect(client.createReviewComment.mock.calls[0][0]).toMatchObject({ line: 1 });
  });

  it('updates the head check run it already created instead of opening a second one', async () => {
    const client = fakeClient();
    client.listCheckRuns.mockResolvedValue({
      data: {
        check_runs: [
          { id: 9, name: FLOWCHECK_CHECK_NAME, head_sha: HEAD },
          { id: 12, name: FLOWCHECK_CHECK_NAME, head_sha: HEAD },
          { id: 30, name: 'OpenGreptile', head_sha: HEAD },
        ],
      },
    });
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createCheckRun).not.toHaveBeenCalled();
    expect(client.updateCheckRun).toHaveBeenCalledTimes(1);
    expect(client.updateCheckRun.mock.calls[0][0]).toMatchObject({ check_run_id: 12, conclusion: 'success' });
  });

  it('groups the run evidence under the flow whose name prefixes it in the comment', async () => {
    const client = fakeClient();
    artifactsMock.mockResolvedValue([
      { name: 'billing-1-screenshot.png', bytes: 10, contentType: 'image/png' },
      { name: 'unrelated.log', bytes: 4, contentType: 'text/plain' },
    ]);
    await runFlowcheckForJob(job, facts, { client });
    expect(artifactsMock).toHaveBeenCalledWith('run-1');
    const body = client.createComment.mock.calls[0][0].body;
    expect(body).toContain('billing-1-screenshot.png');
    expect(body).not.toContain('unrelated.log');
  });

  it('reports a Flowcheck that could not run as neutral, so it never fails the review', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({ status: 'error', reason: 'internal', flowCount: 0, passedCount: 0 }));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createCheckRun.mock.calls[0][0]).toMatchObject({ conclusion: 'neutral' });
    expect(client.createComment.mock.calls[0][0].body).toContain('an internal error occurred');
  });

  it('reports a skipped run as neutral without opening a comment of its own', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'skipped', reason: 'no_environment', flowCount: 0, passedCount: 0, results: undefined,
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.createCheckRun.mock.calls[0][0]).toMatchObject({ conclusion: 'neutral' });
    expect(client.createCheckRun.mock.calls[0][0].output.summary).toContain('no Flowcheck environment');
  });

  it('explains a skipped run in a comment an earlier run already opened', async () => {
    const client = fakeClient([{ id: 4, body: `${FLOWCHECK_COMMENT_MARKER}\nold`, user: { login: BOT } }]);
    runMock.mockResolvedValue(resultRun({
      status: 'skipped', reason: 'no_flows', flowCount: 0, passedCount: 0, results: undefined,
    }));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.updateComment).toHaveBeenCalledTimes(1);
    expect(client.updateComment.mock.calls[0][0].body).toContain('no flows matched this change');
  });

  it('says which deliberate rule skipped the run instead of implying it broke', async () => {
    const cases = [
      { reason: 'author_opted_out', words: 'the pull request author turned Flowcheck off' },
      { reason: 'event_not_selected', words: 'this pull request event does not start Flowcheck' },
      { reason: 'no_rule_matched', words: 'no Flowcheck rule matched this change' },
      { reason: 'nothing_to_test', words: 'no changed behavior matched a journey' },
      { reason: 'awaiting_approval', words: 'the journeys it would run are waiting for approval' },
    ];
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const testCase of cases) {
      const client = fakeClient([{ id: 4, body: `${FLOWCHECK_COMMENT_MARKER}\nold`, user: { login: BOT } }]);
      runMock.mockResolvedValue(resultRun({
        status: 'skipped', reason: testCase.reason, flowCount: 0, passedCount: 0, results: undefined,
      }));
      await runFlowcheckForJob(job, facts, { client });
      const summary = client.createCheckRun.mock.calls[0][0].output.summary;
      const comment = client.updateComment.mock.calls[0][0].body;
      expect(summary).toContain(testCase.words);
      expect(comment).toContain(testCase.words);
      expect(comment).not.toContain('internal error');
      expect(summary).not.toContain('internal error');
    }
    expect(logged(error.mock.calls)).not.toContain('Flowcheck run failed');
  });

  it('admits it cannot name a skip reason this build does not know', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({
      status: 'skipped', reason: 'future_reason', flowCount: 0, passedCount: 0, results: undefined,
    }));
    await runFlowcheckForJob(job, facts, { client });
    const summary = client.createCheckRun.mock.calls[0][0].output.summary;
    expect(summary).toContain('does not recognise');
    expect(summary).not.toContain('internal error');
  });

  it('reports the actual reason a run errored before it could start', async () => {
    const client = fakeClient([{ id: 4, body: `${FLOWCHECK_COMMENT_MARKER}\nold`, user: { login: BOT } }]);
    runMock.mockResolvedValue(resultRun({
      status: 'error', reason: 'stale_revision', flowCount: 0, passedCount: 0, results: undefined,
    }));
    await runFlowcheckForJob(job, facts, { client });
    const body = client.updateComment.mock.calls[0][0].body;
    expect(body).toContain('newer commits before the run finished');
    expect(body).not.toContain('internal error');
    expect(client.createCheckRun.mock.calls[0][0].output.summary).toContain('newer commits');
  });

  it('preserves the run outcome and redacts the diagnostic when GitHub publication fails', async () => {
    const client = fakeClient();
    client.listComments.mockRejectedValue(new Error(`GitHub returned ghs_${'a'.repeat(36)}`));
    client.createCheckRun.mockRejectedValue(new Error('check unavailable'));
    client.getPullRequest.mockResolvedValue({ data: { head: { sha: HEAD }, base: { sha: BASE } } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const outcome = await runFlowcheckForJob(job, facts, { client });
    expect(outcome).toEqual({ flowcheckStatus: 'passed', flowcheckFlowCount: 2, flowcheckPassedCount: 2 });
    expect(error).toHaveBeenCalled();
    expect(logged(error.mock.calls)).toContain('[redacted github token]');
    expect(logged(error.mock.calls)).not.toContain('a'.repeat(36));
  });

  it('reports the error outcome when execution itself fails, without throwing', async () => {
    runMock.mockRejectedValue(new Error('provider_unavailable'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const outcome = await runFlowcheckForJob(job, facts, { client: fakeClient() });
    expect(outcome).toEqual({ flowcheckStatus: 'error', flowcheckFlowCount: 0, flowcheckPassedCount: 0 });
    expect(error).toHaveBeenCalled();
  });

  it('publishes nothing for a result whose revision the pull request no longer has', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(resultRun({ head: OTHER_HEAD }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runFlowcheckForJob(job, facts, { client });
    expect(totalCalls(client)).toBe(0);
    expect(logged(error.mock.calls)).toContain('no longer has');
  });

  it('publishes nothing for a result that moved on while it was being published', async () => {
    const client = fakeClient();
    client.getPullRequest.mockResolvedValue({ data: { head: { sha: OTHER_HEAD }, base: { sha: BASE } } });
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createComment).not.toHaveBeenCalled();
    expect(client.createCheckRun).not.toHaveBeenCalled();
    expect(client.createReviewComment).not.toHaveBeenCalled();
  });

  it('publishes nothing when the review was cancelled', async () => {
    const client = fakeClient();
    const controller = new AbortController();
    controller.abort();
    await runFlowcheckForJob(job, facts, { signal: controller.signal, client });
    expect(totalCalls(client)).toBe(0);
  });

  it('skips the parts a read-only App cannot do with a diagnostic, and still posts the result', async () => {
    const client = fakeClient();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    runMock.mockResolvedValue(resultRun({ status: 'failed', passedCount: 1, failedCount: 1, report: journeyReport() }));
    const outcome = await runFlowcheckForJob(job, facts, {
      client: {
        getPullRequest: client.getPullRequest,
        listComments: client.listComments,
        createComment: client.createComment,
        updateComment: client.updateComment,
      },
    });
    expect(outcome.flowcheckStatus).toBe('failed');
    expect(client.createComment).toHaveBeenCalledTimes(1);
    expect(logged(error.mock.calls)).toContain('check-run capabilities are unavailable');
    expect(logged(error.mock.calls)).toContain('review-comment capabilities are unavailable');
  });
});

describe('startFlowcheckForPull publication', () => {
  it('lets the service own the run and never lets progress overwrite the terminal comment', async () => {
    const client = fakeClient();
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', finishedAt: undefined, flowCount: 0, passedCount: 0, results: undefined }));
      await input.onUpdate?.(resultRun());
      await input.onUpdate?.(resultRun({ status: 'running', finishedAt: undefined }));
      return 'run-1';
    });
    const id = await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client });
    expect(id).toBe('run-1');
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock.mock.calls[0][0]).toMatchObject({ trigger: 'comment', commentId: '55' });
    expect(client.createComment).toHaveBeenCalledTimes(1);
    expect(client.createComment.mock.calls[0][0].body).toContain('Flowcheck is running.');
    expect(client.updateComment).toHaveBeenCalledTimes(1);
    expect(client.updateComment.mock.calls[0][0].body).toContain('All 2 flows passed.');
    expect(client.createCheckRun).toHaveBeenCalledTimes(1);
  });

  it('passes the comment id to the one idempotent service call and publishes nothing itself', async () => {
    startMock.mockResolvedValue('run-9');
    const client = fakeClient();
    const id = await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: '77', client });
    expect(id).toBe('run-9');
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock.mock.calls[0][0]).toMatchObject({
      owner: 'acme', repo: 'app', number: 7, trigger: 'comment', commentId: '77',
    });
    expect(totalCalls(client)).toBe(0);
  });

  it('reports a resolved-pull failure by comment, without inventing a head to attach a verdict to', async () => {
    const client = fakeClient();
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', head: '', finishedAt: undefined }));
      await input.onUpdate?.(resultRun({ status: 'error', reason: 'pull_resolution_failed', head: '', finishedAt: 3 }));
      return 'run-3';
    });
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 90, client });
    expect(client.createCheckRun).not.toHaveBeenCalled();
    expect(client.createComment).toHaveBeenCalledTimes(1);
    expect(client.updateComment).toHaveBeenCalledTimes(1);
    expect(client.updateComment.mock.calls[0][0].body).toContain('could not run');
  });

  it('does not let a publication failure escape the observer', async () => {
    const client = fakeClient();
    client.getPullRequest.mockRejectedValue(new Error('ghs_secretinstallationtoken123456'));
    client.createComment.mockRejectedValue(new Error('comment unavailable'));
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', finishedAt: undefined }));
      await input.onUpdate?.(resultRun());
      return 'run-1';
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client }))
      .resolves.toBe('run-1');
    expect(logged(error.mock.calls)).not.toContain('ghs_secretinstallationtoken123456');
  });

  it('withdraws its own running comment when the pull request moved on, instead of leaving it running', async () => {
    const client = fakeClient();
    // The pull request gained a commit while this run was working.
    client.getPullRequest.mockResolvedValue({ data: { head: { sha: OTHER_HEAD }, base: { sha: BASE } } });
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', finishedAt: undefined, flowCount: 0, passedCount: 0, results: undefined }));
      await input.onUpdate?.(resultRun());
      return 'run-1';
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client });
    expect(client.createComment).toHaveBeenCalledTimes(1);
    const withdrawn = client.updateComment.mock.calls.map((call) => call[0].body);
    expect(withdrawn).toHaveLength(1);
    expect(withdrawn[0]).not.toContain('All 2 flows passed.');
    expect(withdrawn[0]).not.toContain('Flowcheck is running.');
    expect(withdrawn[0]).toContain('newer commits');
    expect(client.createCheckRun).not.toHaveBeenCalled();
    expect(client.createReviewComment).not.toHaveBeenCalled();
  });

  it('never overwrites a newer run\'s comment with an older run\'s result', async () => {
    const client = fakeClient();
    // An older run opens the comment first and states that it is running.
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', startedAt: 100, finishedAt: undefined }));
      return 'run-1';
    });
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client });
    const opened = client.createComment.mock.calls[0][0].body;
    expect(opened).toContain('open-greptile:flowcheck-run:100-run-1');

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A later run takes the comment over and publishes its own result there.
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', startedAt: 200, id: 'run-2', finishedAt: undefined, flowCount: 0, passedCount: 0, results: undefined }));
      await input.onUpdate?.(resultRun({ status: 'failed', id: 'run-2', startedAt: 200, passedCount: 1, failedCount: 1 }));
      return 'run-2';
    });
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 56, client });
    const afterNewer = client.updateComment.mock.calls.at(-1)?.[0].body ?? '';
    expect(afterNewer).toContain('open-greptile:flowcheck-run:200-run-2');
    expect(afterNewer).toContain('1 of 2 flows failed.');

    // The older run finishes last; its running state and its verdict must not restate over that.
    client.updateComment.mockClear();
    client.createCheckRun.mockClear();
    client.createReviewComment.mockClear();
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', startedAt: 100, id: 'run-1', finishedAt: undefined }));
      await input.onUpdate?.(resultRun({ status: 'passed', startedAt: 100, id: 'run-1' }));
      return 'run-1';
    });
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client });
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.createCheckRun).not.toHaveBeenCalled();
    expect(client.createReviewComment).not.toHaveBeenCalled();
    expect(logged(error.mock.calls)).toContain('newer Flowcheck run owns the pull-request comment');
  });

  it('leaves a comment with no ownership line alone when withdrawing a replaced run', async () => {
    const client = fakeClient([{
      id: 7,
      body: `${FLOWCHECK_COMMENT_MARKER}\n\n## Flowcheck\n\nFlowcheck is running.`,
      user: { login: BOT },
    }]);
    client.getPullRequest.mockResolvedValue({ data: { head: { sha: OTHER_HEAD }, base: { sha: BASE } } });
    // This run reports for the first time after the pull request moved on, so it never adopted
    // the comment; the marker alone does not say whose comment it is.
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'passed', startedAt: 300, id: 'run-3' }));
      return 'run-3';
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client });
    expect(client.updateComment).not.toHaveBeenCalled();
    expect(client.createComment).not.toHaveBeenCalled();
  });

  it('leaves a newer run\'s comment alone when the superseded run is the one that moved on', async () => {
    const client = fakeClient();
    // This run opened the comment, then the pull request moved on under it.
    client.getPullRequest.mockResolvedValue({ data: { head: { sha: OTHER_HEAD }, base: { sha: BASE } } });
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', startedAt: 100, id: 'run-old', finishedAt: undefined }));
      return 'run-old';
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client });
    const opened = client.createComment.mock.calls[0][0].body;
    expect(opened).toContain('flowcheck-run:100-run-old');
    // A newer run took the comment over between this run's reads and its withdrawal.
    await client.updateComment({
      owner: 'acme', repo: 'app', comment_id: 101,
      body: `${FLOWCHECK_COMMENT_MARKER}\n<!-- open-greptile:flowcheck-run:200-run-new -->\n\n## Flowcheck\n\nAll 2 flows passed.`,
    });
    client.updateComment.mockClear();

    // The superseded run reaches its terminal state and must not withdraw the newer comment.
    startMock.mockImplementation(async (input: { onUpdate?: (run: FlowcheckRun) => Promise<void> }) => {
      await input.onUpdate?.(resultRun({ status: 'running', startedAt: 100, id: 'run-old', finishedAt: undefined }));
      await input.onUpdate?.(resultRun({ status: 'failed', startedAt: 100, id: 'run-old', passedCount: 1, failedCount: 1 }));
      return 'run-old';
    });
    await startFlowcheckForPull({ owner: 'acme', repo: 'app', number: 7, commentId: 55, client });
    expect(client.updateComment).not.toHaveBeenCalled();
    const { data } = await client.listComments({ owner: 'acme', repo: 'app', issue_number: 7, per_page: 100, page: 1 });
    expect(data[0].body).toContain('All 2 flows passed.');
  });
});

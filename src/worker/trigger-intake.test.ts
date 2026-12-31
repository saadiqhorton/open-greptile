import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLOWCHECK_COMMENT_MARKER } from '../flowcheck/publish-summary.ts';
import type { FlowcheckRun } from '../flowcheck/types.ts';
import { derivePreferences } from '../review/preferences.ts';
import {
  type CheckListQuery, type CheckUpdate, type CheckWrite, type CommentQuery, type CommentUpdate, type CommentWrite,
  type FileQuery, type FlowcheckCheckRecord, type FlowcheckCommentRecord, type FlowcheckReviewCommentRecord,
  type PullQuery, type ReviewCommentQuery, type ReviewCommentUpdate, type ReviewCommentWrite,
} from './flowcheck-publish.ts';
import { previousDiscussion, type PriorDiscussionClient } from './github.ts';
import { runFlowcheckForJob } from './flowcheck-hook.ts';
import { receiveWebhook } from './webhook.ts';
import type { Job } from './types.ts';

const { enqueue, cancelActiveReview, startFlowcheck, recordPullEvent, runMock, artifactsMock, getOverridesMock, diffMock, currentPullLifecycle, invalidateSummary } = vi.hoisted(() => ({
  enqueue: vi.fn(), cancelActiveReview: vi.fn(), startFlowcheck: vi.fn(), recordPullEvent: vi.fn(),
  runMock: vi.fn(), artifactsMock: vi.fn(), getOverridesMock: vi.fn(), diffMock: vi.fn(),
  currentPullLifecycle: vi.fn(), invalidateSummary: vi.fn(),
}));
vi.mock('./remote.ts', () => ({ request: enqueue }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: cancelActiveReview }));
vi.mock('./flowcheck-hook.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./flowcheck-hook.ts')>()),
  startFlowcheckForPull: startFlowcheck,
}));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({
    recordPullEvent, eventFor: vi.fn(),
    run: runMock, startRun: vi.fn(), evidence: { listArtifacts: artifactsMock },
    settings: { getOverrides: getOverridesMock },
  }),
}));
vi.mock('./github.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github.ts')>()),
  currentPullLifecycle,
  invalidatePullRequestSummary: invalidateSummary,
}));
vi.mock('./config.ts', () => ({ dataDir: '/unused', github: { success: false } }));
vi.mock('../flowcheck/changes.ts', () => ({ diffChangedLines: diffMock }));
vi.mock('./status.ts', () => ({ resolvePublicUrl: () => 'https://review.example.com/' }));

const installationId = 44;
const head = 'a'.repeat(40);
const pullRequestPayload = (action: string) => ({
  action,
  number: 17,
  installation: { id: installationId },
  repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
  pull_request: {
    state: 'open',
    draft: false,
    head: { sha: head },
    title: 'title-sentinel',
    body: 'body-sentinel',
    updated_at: '2026-11-28T12:00:00Z',
  },
});

function signed(body: string, secret = 'webhook-secret') {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

async function deliverPullRequest(raw: unknown, secret = 'webhook-secret') {
  const body = JSON.stringify(raw);
  return receiveWebhook({
    bytes: Buffer.from(body), event: 'pull_request', signature: signed(body, secret),
    secret: 'webhook-secret', allowedInstallationId: installationId,
  });
}

/** One page of a GitHub list endpoint, mirroring how the publisher pages through lists. */
function pageOf<T>(items: T[], query: { page: number; per_page: number }): T[] {
  return items.slice((query.page - 1) * query.per_page, query.page * query.per_page);
}

beforeEach(() => {
  vi.clearAllMocks();
  enqueue.mockReset();
  cancelActiveReview.mockReset();
  currentPullLifecycle.mockReset();
  invalidateSummary.mockReset();
  recordPullEvent.mockReset();
  startFlowcheck.mockReset();
  getOverridesMock.mockReturnValue(undefined);
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
  artifactsMock.mockResolvedValue([]);
  diffMock.mockResolvedValue([{ path: 'src/app.ts', lines: [8, 9] }]);
});
afterEach(() => vi.restoreAllMocks());

describe('pull request deliveries that enqueue a review', () => {
  it.each(['opened', 'reopened', 'ready_for_review', 'synchronize'])(
    'enqueues a review for a signed %s delivery',
    async (action) => {
      const result = await deliverPullRequest(pullRequestPayload(action));
      expect(result.status).toBe(204);
      expect(enqueue).toHaveBeenCalledOnce();
      expect(enqueue).toHaveBeenCalledWith('enqueue', expect.objectContaining({
        installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17, head,
      }));
    },
  );

  it.each(['edited', 'labeled', 'unlabeled', 'assigned', 'review_requested'])(
    'does not enqueue a review for a signed %s delivery',
    async (action) => {
      const result = await deliverPullRequest(pullRequestPayload(action));
      expect(result.status).toBe(204);
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it('does not enqueue a review for an unsigned opened delivery', async () => {
    const result = await deliverPullRequest(pullRequestPayload('opened'), 'other-secret');
    expect(result.status).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

const botLogin = 'open-greptile[bot]';
const jobHead = 'a'.repeat(40);
const job: Job = {
  id: 'job-1', generation: 1, owner: 'acme', repo: 'app', number: 7, head: jobHead,
  installationId: 3, status: 'running', createdAt: 1,
};
const facts = { repositoryPath: '/repo', baseSha: 'b'.repeat(40), diffBaseSha: 'd'.repeat(40), headSha: jobHead };

function skippedRun(reason: string): FlowcheckRun {
  return {
    id: 'run-1', owner: 'acme', repo: 'app', number: 7, head: jobHead, status: 'skipped', reason,
    flowCount: 0, passedCount: 0, failedCount: 0, startedAt: 1, finishedAt: 2, trigger: 'pull_request',
  };
}

/** A GitHub stand-in: a comment Flowcheck creates is the one its next update finds. */
function fakeClient(initialComments: FlowcheckCommentRecord[] = []) {
  const comments = [...initialComments];
  const reviewComments: FlowcheckReviewCommentRecord[] = [];
  let nextId = 100;
  return {
    listComments: vi.fn(async (query: CommentQuery) => ({ data: pageOf(comments, query) })),
    createComment: vi.fn(async (query: CommentWrite) => {
      comments.push({ id: (nextId += 1), body: query.body, user: { login: botLogin } });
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
    getPullRequest: vi.fn(async (_query: PullQuery) => ({ data: { head: { sha: jobHead }, base: { sha: 'b'.repeat(40) } } })),
    listChangedFiles: vi.fn(async (_query: FileQuery) => ({ data: [] as Array<{ filename: string; patch?: string }> })),
    createReviewComment: vi.fn(async (query: ReviewCommentWrite) => {
      reviewComments.push({
        id: (nextId += 1), body: query.body, path: query.path, line: query.line,
        commit_id: query.commit_id, user: { login: botLogin },
      });
      return {};
    }),
    listReviewComments: vi.fn(async (query: ReviewCommentQuery) => ({ data: pageOf(reviewComments, query) })),
    updateReviewComment: vi.fn(async (query: ReviewCommentUpdate) => {
      const existing = reviewComments.find((comment) => comment.id === query.comment_id);
      if (existing) existing.body = query.body;
      return {};
    }),
  };
}

describe('Flowcheck run skipped as nothing_to_test', () => {
  it('publishes a neutral check whose text states that no changed behavior matched a journey', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(skippedRun('nothing_to_test'));
    await runFlowcheckForJob(job, facts, { client });
    const check = client.createCheckRun.mock.calls[0][0];
    expect(check.conclusion).toBe('neutral');
    expect(check.output.summary).toContain('Flowcheck did not run: no changed behavior matched a journey');
    expect(check.output.title).not.toContain('failed');
  });

  it('opens no comment of its own when the run is skipped as nothing_to_test', async () => {
    const client = fakeClient();
    runMock.mockResolvedValue(skippedRun('nothing_to_test'));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.createComment).not.toHaveBeenCalled();
  });

  it('explains the nothing_to_test skip in an earlier run comment without calling it a failure', async () => {
    const client = fakeClient([{ id: 4, body: `${FLOWCHECK_COMMENT_MARKER}\nold`, user: { login: botLogin } }]);
    runMock.mockResolvedValue(skippedRun('nothing_to_test'));
    await runFlowcheckForJob(job, facts, { client });
    expect(client.updateComment).toHaveBeenCalledTimes(1);
    const body = client.updateComment.mock.calls[0][0].body;
    expect(body).toContain('no changed behavior matched a journey');
    expect(body).not.toContain('internal error');
    expect(body.toLowerCase()).not.toContain('failed');
  });
});

/** The fields of a bot review-thread comment that previousDiscussion reads. */
interface ReactionFixture {
  body: string;
  path: string;
  url: string;
  line: number;
  originalLine: number;
  author: { login: string; __typename: string };
  reactionGroups: Array<{ content: string; users: { totalCount: number } }>;
}

const botComment = (reactionGroups: ReactionFixture['reactionGroups']): ReactionFixture => ({
  body: '**P1 · A retried order can be charged twice**\n\nBody.',
  path: 'src/orders.ts',
  url: 'https://github.com/acme/app/pull/7#discussion_r1',
  line: 74, originalLine: 74,
  author: { login: botLogin, __typename: 'Bot' },
  reactionGroups,
});

const threadClient = (comment: ReactionFixture): PriorDiscussionClient => ({
  graphql: async () => ({
    repository: { pullRequest: { reviewThreads: { nodes: [{ isResolved: false, comments: { nodes: [comment] } }] } } },
  } as never),
});

describe('reaction counts on bot review comments', () => {
  it('counts only thumbs-up and thumbs-down reactions and ignores every other emoji', async () => {
    const discussion = await previousDiscussion(job, threadClient(botComment([
      { content: 'HEART', users: { totalCount: 5 } },
      { content: 'THUMBS_UP', users: { totalCount: 2 } },
      { content: 'ROCKET', users: { totalCount: 3 } },
      { content: 'THUMBS_DOWN', users: { totalCount: 1 } },
      { content: 'LAUGH', users: { totalCount: 4 } },
    ])));
    expect(discussion.feedback).toEqual([{
      url: 'https://github.com/acme/app/pull/7#discussion_r1', path: 'src/orders.ts',
      title: 'A retried order can be charged twice', up: 2, down: 1,
    }]);
  });

  it('treats a comment that carries only other emoji as neutral, with no preference evidence', async () => {
    const discussion = await previousDiscussion(job, threadClient(botComment([
      { content: 'HEART', users: { totalCount: 5 } },
      { content: 'EYES', users: { totalCount: 2 } },
    ])));
    expect(discussion.feedback).toEqual([expect.objectContaining({ up: 0, down: 0 })]);
    expect(derivePreferences({ findings: [], feedback: discussion.feedback })).toEqual([]);
  });

  it('logs one line with url, path, title, up and down for a comment with thumbs reactions', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await previousDiscussion(job, threadClient(botComment([
        { content: 'THUMBS_UP', users: { totalCount: 2 } },
        { content: 'THUMBS_DOWN', users: { totalCount: 1 } },
      ])));
      expect(log).toHaveBeenCalledTimes(1);
      const line = String(log.mock.calls[0]?.[0]);
      expect(JSON.parse(line)).toEqual({
        url: 'https://github.com/acme/app/pull/7#discussion_r1', path: 'src/orders.ts',
        title: 'A retried order can be charged twice', up: 2, down: 1,
      });
    } finally {
      log.mockRestore();
    }
  });

  it('logs nothing for a comment that carries only other emoji', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await previousDiscussion(job, threadClient(botComment([
        { content: 'HEART', users: { totalCount: 5 } },
        { content: 'EYES', users: { totalCount: 2 } },
      ])));
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

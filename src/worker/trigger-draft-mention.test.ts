import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receiveWebhook } from './webhook.ts';

const { enqueue, listJobs, clearFailureReason, startFlowcheck, currentPullLifecycle, cancelActiveReview, takeTrigger } = vi.hoisted(() => ({
  enqueue: vi.fn(), listJobs: vi.fn(), clearFailureReason: vi.fn(), startFlowcheck: vi.fn(),
  currentPullLifecycle: vi.fn(), cancelActiveReview: vi.fn(), takeTrigger: vi.fn(),
}));
vi.mock('./remote.ts', () => ({ request: enqueue, listJobs }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: cancelActiveReview }));
vi.mock('./store.ts', () => ({ saveReviewTier: vi.fn(), clearFailureReason, takeReviewTrigger: takeTrigger }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: startFlowcheck }));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({ recordPullEvent: vi.fn(), eventFor: vi.fn() }),
}));
vi.mock('./github.ts', () => ({ currentPullLifecycle, invalidatePullRequestSummary: vi.fn() }));

const installationId = 44;
const head = 'b'.repeat(40);
const updatedAt = '2026-11-28T12:00:00Z';
const botMention = (text: string) => `@open-greptile[bot] ${text}`;

function issueComment(body: string) {
  return {
    action: 'created',
    installation: { id: installationId },
    repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
    issue: { number: 23, state: 'open', pull_request: { url: 'https://api.github.com/repos/example/repo/pulls/23' } },
    comment: { id: 92, body, author_association: 'MEMBER', user: { login: 'maintainer', type: 'User' } },
  };
}

const reviewEvent = vi.fn();

async function deliverComment(raw: unknown, secret = 'webhook-secret') {
  const body = JSON.stringify(raw);
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return receiveWebhook({
    bytes: Buffer.from(body), event: 'issue_comment', signature,
    secret: 'webhook-secret', allowedInstallationId: installationId, onReviewEvent: reviewEvent,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  enqueue.mockReset();
  enqueue.mockResolvedValue({ ok: true });
  listJobs.mockReset();
  listJobs.mockResolvedValue([]);
  clearFailureReason.mockReset();
  startFlowcheck.mockReset();
  cancelActiveReview.mockReset();
  currentPullLifecycle.mockReset();
  currentPullLifecycle.mockResolvedValue({ state: 'open', headSha: head, updatedAt, mergedAt: null, draft: true });
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
});
afterEach(() => vi.restoreAllMocks());

describe('TRIG-4 draft review requested by comment', () => {
  it.each([
    ['refuses the request', () => enqueue.mockResolvedValue(false)],
    ['cannot be reached', () => enqueue.mockRejectedValue(new Error('coordinator down'))],
  ])('TRIG-4 withdraws the draft override when the coordinator %s', async (_case, fail) => {
    fail();
    await deliverComment(issueComment(botMention('review this draft')));
    expect(takeTrigger).toHaveBeenCalledWith({ owner: 'example', repo: 'repo', number: 23, head });
  });

  it('TRIG-4 signed delivery of review this draft enqueues one review of the draft head', async () => {
    const result = await deliverComment(issueComment(botMention('review this draft')));
    expect(result.status).toBe(204);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith('enqueue', {
      installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 23, head,
      sourceAt: Date.parse(updatedAt), draft: true,
    });
    // The override stays on the worker, keyed by the head, for the run that claims it.
    expect(reviewEvent).toHaveBeenCalledWith({ owner: 'example', repo: 'repo', number: 23, head, trigger: 'draft' });
  });

  it('TRIG-4 signed delivery of review this draft reruns a filtered draft review with the override', async () => {
    listJobs.mockResolvedValue([{
      id: 'job-draft-3', repositoryId: 20, number: 23, head, status: 'filtered', owner: 'example', repo: 'repo',
    }]);
    await deliverComment(issueComment(botMention('review this draft')));
    expect(enqueue).toHaveBeenCalledOnce();
    // The job does not record a draft, so the rerun says the pull request is one now.
    expect(enqueue).toHaveBeenCalledWith('rerun', { id: 'job-draft-3', draft: true });
  });

  it('TRIG-4 a bare mention on a draft does not carry the draft override', async () => {
    await deliverComment(issueComment(botMention('review')));
    expect(enqueue).toHaveBeenCalledWith('enqueue', expect.not.objectContaining({ reviewDraft: true }));
  });
});

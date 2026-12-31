import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receiveWebhook } from './webhook.ts';

const { enqueue, listJobs, clearFailureReason, startFlowcheck, currentPullLifecycle, cancelActiveReview } = vi.hoisted(() => ({
  enqueue: vi.fn(), listJobs: vi.fn(), clearFailureReason: vi.fn(), startFlowcheck: vi.fn(),
  currentPullLifecycle: vi.fn(), cancelActiveReview: vi.fn(),
}));
vi.mock('./remote.ts', () => ({ request: enqueue, listJobs }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: cancelActiveReview }));
vi.mock('./store.ts', () => ({ saveReviewTier: vi.fn(), clearFailureReason }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: startFlowcheck }));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({ recordPullEvent: vi.fn(), eventFor: vi.fn() }),
}));
vi.mock('./github.ts', () => ({ currentPullLifecycle, invalidatePullRequestSummary: vi.fn() }));

const installationId = 44;
const head = 'a'.repeat(40);
const updatedAt = '2026-11-28T12:00:00Z';
const botMention = (text: string) => `@open-greptile[bot] ${text}`;

function issueComment(body: string, association = 'MEMBER') {
  return {
    action: 'created',
    installation: { id: installationId },
    repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
    issue: { number: 17, state: 'open', pull_request: { url: 'https://api.github.com/repos/example/repo/pulls/17' } },
    comment: { id: 91, body, author_association: association, user: { login: 'maintainer', type: 'User' } },
  };
}

async function deliverComment(raw: unknown, secret = 'webhook-secret') {
  const body = JSON.stringify(raw);
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return receiveWebhook({
    bytes: Buffer.from(body), event: 'issue_comment', signature,
    secret: 'webhook-secret', allowedInstallationId: installationId,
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
  currentPullLifecycle.mockResolvedValue({ state: 'open', headSha: head, updatedAt, mergedAt: null });
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
});
afterEach(() => vi.restoreAllMocks());

describe('TRIG-22 manual review by mention', () => {
  it('TRIG-22 enqueues a fresh review of the current head for a trusted @bot review mention', async () => {
    const result = await deliverComment(issueComment(botMention('review')));
    expect(result.status).toBe(204);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith('enqueue', {
      installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17, head,
      sourceAt: Date.parse(updatedAt),
    });
    expect(startFlowcheck).not.toHaveBeenCalled();
  });

  it('TRIG-22 retries the failed review for the current head instead of enqueueing a new one', async () => {
    listJobs.mockResolvedValue([{
      id: 'job-9', repositoryId: 20, number: 17, head, status: 'failed', owner: 'example', repo: 'repo',
    }]);
    const result = await deliverComment(issueComment(botMention('review')));
    expect(result.status).toBe(204);
    expect(clearFailureReason).toHaveBeenCalledWith('job-9');
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith('rerun', { id: 'job-9' });
  });

  it.each(['filtered', 'completed'] as const)('TRIG-22 reruns a %s review of the current head, since enqueueing it again does nothing', async (status) => {
    listJobs.mockResolvedValue([{ id: 'job-8', repositoryId: 20, number: 17, head, status, owner: 'example', repo: 'repo' }]);
    await deliverComment(issueComment(botMention('review')));
    expect(enqueue).toHaveBeenCalledOnce();
    expect(enqueue).toHaveBeenCalledWith('rerun', { id: 'job-8' });
  });

  it('TRIG-22 does not review for a mention from an untrusted author', async () => {
    const result = await deliverComment(issueComment(botMention('review'), 'CONTRIBUTOR'));
    expect(result.status).toBe(204);
    expect(enqueue).not.toHaveBeenCalled();
    expect(listJobs).not.toHaveBeenCalled();
  });

  it('TRIG-22 does not review a closed pull request on a mention', async () => {
    currentPullLifecycle.mockResolvedValue({ state: 'closed', headSha: head, updatedAt, mergedAt: null });
    const result = await deliverComment(issueComment(botMention('review')));
    expect(result.status).toBe(204);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('TRIG-22 treats @bot with other text as a review request that keeps the text as instructions', async () => {
    const result = await deliverComment(issueComment(botMention('check the migration')));
    expect(result.status).toBe(204);
    expect(enqueue).toHaveBeenCalledWith('enqueue', expect.objectContaining({ number: 17, head }));
  });

  it('TRIG-22 rejects a signed mention delivery whose signature does not match', async () => {
    const result = await deliverComment(issueComment(botMention('review')), 'other-secret');
    expect(result.status).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('TRIG-5 issue comment command handler', () => {
  it('TRIG-5 ignores an issue comment that does not mention the bot', async () => {
    const result = await deliverComment(issueComment('looks good to me'));
    expect(result.status).toBe(204);
    expect(enqueue).not.toHaveBeenCalled();
    expect(startFlowcheck).not.toHaveBeenCalled();
    expect(currentPullLifecycle).not.toHaveBeenCalled();
  });

  it('TRIG-5 ignores a bot mention that appears only inside a code span', async () => {
    const result = await deliverComment(issueComment('run `@open-greptile[bot] review` to test'));
    expect(result.status).toBe(204);
    expect(enqueue).not.toHaveBeenCalled();
    expect(currentPullLifecycle).not.toHaveBeenCalled();
  });

  it('TRIG-5 ignores an edited issue comment even when it mentions the bot', async () => {
    const result = await deliverComment({ ...issueComment(botMention('review')), action: 'edited' });
    expect(result.status).toBe(204);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

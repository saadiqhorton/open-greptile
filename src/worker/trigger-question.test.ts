import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receiveWebhook } from './webhook.ts';

const { enqueue, listJobs, clearFailureReason, currentPullLifecycle, loadReview, answerForReview, postAnswer } = vi.hoisted(() => ({
  enqueue: vi.fn(), listJobs: vi.fn(), clearFailureReason: vi.fn(), currentPullLifecycle: vi.fn(),
  loadReview: vi.fn(), answerForReview: vi.fn(), postAnswer: vi.fn(),
}));
const { settingsFor, storedReviewIds } = vi.hoisted(() => ({ settingsFor: vi.fn(), storedReviewIds: vi.fn() }));
vi.mock('./remote.ts', () => ({ request: enqueue, listJobs }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: vi.fn(), runKey: (job: { id: string; generation: number }) => `${job.id}:${job.generation}` }));
vi.mock('./store.ts', () => ({ saveReviewTier: vi.fn(), clearFailureReason, loadReview, settingsFor, storedReviewIds }));
vi.mock('./chat.ts', () => ({ answerForReview }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: vi.fn() }));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({ recordPullEvent: vi.fn(), eventFor: vi.fn() }),
}));
vi.mock('./github.ts', () => ({
  currentPullLifecycle, invalidatePullRequestSummary: vi.fn(), postQuestionAnswer: postAnswer,
}));

const installationId = 44;
const head = 'a'.repeat(40);
const updatedAt = '2026-11-28T12:00:00Z';
const botMention = (text: string) => `@open-greptile[bot] ${text}`;
const completedJob = {
  id: 'job-3', generation: 1, installationId, repositoryId: 20, owner: 'example', repo: 'repo',
  number: 17, head, status: 'completed',
};

function issueComment(body: string, association = 'MEMBER') {
  return {
    action: 'created',
    installation: { id: installationId },
    repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
    issue: { number: 17, state: 'open', pull_request: { url: 'https://api.github.com/repos/example/repo/pulls/17' } },
    comment: { id: 91, body, author_association: association, user: { login: 'maintainer', type: 'User' } },
  };
}

async function deliverComment(raw: unknown, onReviewInstructions = vi.fn()) {
  const body = JSON.stringify(raw);
  const signature = 'sha256=' + createHmac('sha256', 'webhook-secret').update(body).digest('hex');
  const result = await receiveWebhook({
    bytes: Buffer.from(body), event: 'issue_comment', signature,
    secret: 'webhook-secret', allowedInstallationId: installationId, onReviewInstructions,
  });
  // The answer is written after the delivery is acknowledged; every stub resolves at once.
  await new Promise((resolve) => setImmediate(resolve));
  return { result, onReviewInstructions };
}

beforeEach(() => {
  vi.clearAllMocks();
  enqueue.mockReset();
  enqueue.mockResolvedValue({ ok: true });
  listJobs.mockReset();
  listJobs.mockResolvedValue([]);
  loadReview.mockReset();
  loadReview.mockReturnValue({ summary: 'stored review' });
  answerForReview.mockReset();
  answerForReview.mockResolvedValue('It retries three times.');
  postAnswer.mockReset();
  postAnswer.mockResolvedValue(true);
  currentPullLifecycle.mockReset();
  currentPullLifecycle.mockResolvedValue({ state: 'open', headSha: head, updatedAt, mergedAt: null });
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
  settingsFor.mockReturnValue({ mode: 'automatic' });
  storedReviewIds.mockReturnValue([]);
});
afterEach(() => vi.restoreAllMocks());

describe('TRIG-23 question by mention', () => {
  it('TRIG-23 answers a trusted question from the completed review of the current head as a PR comment', async () => {
    listJobs.mockResolvedValue([completedJob]);
    const { result } = await deliverComment(issueComment(botMention('what does the retry loop do?')));
    expect(result.status).toBe(204);
    expect(answerForReview).toHaveBeenCalledWith(
      completedJob, { summary: 'stored review' }, { question: 'what does the retry loop do?' }, expect.any(AbortSignal),
    );
    expect(postAnswer).toHaveBeenCalledWith(
      { installationId, owner: 'example', repo: 'repo', number: 17, commentId: 91 }, 'It retries three times.',
    );
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('TRIG-23 keeps a question with no completed review for the head as instructions for the review', async () => {
    const { result, onReviewInstructions } = await deliverComment(issueComment(botMention('is the cache safe?')));
    expect(result.status).toBe(204);
    expect(answerForReview).not.toHaveBeenCalled();
    expect(postAnswer).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledWith('enqueue', expect.objectContaining({ head, number: 17 }));
    expect(onReviewInstructions).toHaveBeenCalledWith(
      expect.objectContaining({ head, instructions: 'is the cache safe?' }),
    );
  });

  it('TRIG-23 posts nothing drawn from a preview review', async () => {
    settingsFor.mockReturnValue({ mode: 'preview' });
    listJobs.mockResolvedValue([completedJob]);
    await deliverComment(issueComment(botMention('what does the retry loop do?')));
    expect(answerForReview).not.toHaveBeenCalled();
    expect(postAnswer).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('TRIG-23 posts nothing drawn from a durable preview, even with automatic publication', async () => {
    listJobs.mockResolvedValue([completedJob]);
    loadReview.mockReturnValue({ summary: 'private preview', durablePreview: true });
    await deliverComment(issueComment(botMention('what does the retry loop do?')));
    expect(answerForReview).not.toHaveBeenCalled();
    expect(postAnswer).not.toHaveBeenCalled();
  });

  it('TRIG-23 answers from a stored review of the head that the coordinator no longer lists', async () => {
    storedReviewIds.mockReturnValue([{ id: 'job-old:2', savedAt: 1, pull: { repo: 'example/repo', number: 17 } }]);
    loadReview.mockReturnValue({ summary: 'older review', commit: { sha: head } });
    await deliverComment(issueComment(botMention('what does the retry loop do?')));
    expect(answerForReview).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-old', generation: 2, head, number: 17 }), expect.objectContaining({ summary: 'older review' }),
      { question: 'what does the retry loop do?' }, expect.any(AbortSignal),
    );
    expect(postAnswer).toHaveBeenCalledOnce();
  });

  it('TRIG-23 does not answer a question from an untrusted author', async () => {
    listJobs.mockResolvedValue([completedJob]);
    const { result } = await deliverComment(issueComment(botMention('what does the retry loop do?'), 'NONE'));
    expect(result.status).toBe(204);
    expect(answerForReview).not.toHaveBeenCalled();
    expect(postAnswer).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('TRIG-23 does not post the answer when the head moved while it was being written', async () => {
    listJobs.mockResolvedValue([completedJob]);
    currentPullLifecycle
      .mockResolvedValueOnce({ state: 'open', headSha: head, updatedAt, mergedAt: null })
      .mockResolvedValueOnce({ state: 'open', headSha: 'b'.repeat(40), updatedAt, mergedAt: null });
    await deliverComment(issueComment(botMention('what does the retry loop do?')));
    expect(answerForReview).toHaveBeenCalledOnce();
    expect(postAnswer).not.toHaveBeenCalled();
  });
});

describe('TRIG-5 mention command routing', () => {
  it('TRIG-5 ignores a comment that does not mention the bot', async () => {
    listJobs.mockResolvedValue([completedJob]);
    const { result } = await deliverComment(issueComment('what does the retry loop do?'));
    expect(result.status).toBe(204);
    expect(answerForReview).not.toHaveBeenCalled();
    expect(postAnswer).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('TRIG-5 routes a review keyword with a trailing question to a review rather than an answer', async () => {
    listJobs.mockResolvedValue([completedJob]);
    const { onReviewInstructions } = await deliverComment(issueComment(botMention('review is the lock order safe?')));
    expect(answerForReview).not.toHaveBeenCalled();
    expect(postAnswer).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledWith('rerun', { id: 'job-3' });
    expect(onReviewInstructions).toHaveBeenCalledWith(
      expect.objectContaining({ instructions: 'is the lock order safe?' }),
    );
  });
});

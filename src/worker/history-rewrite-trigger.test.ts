import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { receiveWebhook } from './webhook.ts';

const enqueue = vi.hoisted(() => vi.fn());
const isHistoryRewrite = vi.hoisted(() => vi.fn());
vi.mock('./remote.ts', () => ({ request: enqueue }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: vi.fn() }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: vi.fn() }));
vi.mock('./flowcheck-service.ts', () => ({ getFlowcheckService: () => ({ recordPullEvent: vi.fn(), eventFor: vi.fn() }) }));
vi.mock('./github.ts', () => ({
  currentPullLifecycle: vi.fn(),
  invalidatePullRequestSummary: vi.fn(),
  isHistoryRewrite,
  postQuestionAnswer: vi.fn(),
}));

const installationId = 44;
const head = 'b'.repeat(40);
const previous = 'a'.repeat(40);

function signed(body: string) {
  return 'sha256=' + createHmac('sha256', 'webhook-secret').update(body).digest('hex');
}

function synchronize(before: string | undefined) {
  return {
    action: 'synchronize',
    number: 17,
    ...(before === undefined ? {} : { before }),
    after: head,
    installation: { id: installationId },
    repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
    pull_request: { state: 'open', draft: false, head: { sha: head }, updated_at: '2026-11-28T12:00:00Z' },
  };
}

async function deliver(payload: unknown, onReviewEvent = vi.fn()) {
  const body = JSON.stringify(payload);
  await receiveWebhook({
    bytes: Buffer.from(body), event: 'pull_request', signature: signed(body), secret: 'webhook-secret',
    allowedInstallationId: installationId, onReviewEvent,
  });
  return onReviewEvent;
}

describe('TRIG-2 history-rewriting pushes', () => {
  beforeEach(() => {
    enqueue.mockReset();
    enqueue.mockResolvedValue({ ok: true });
    isHistoryRewrite.mockReset();
  });

  it('TRIG-2 starts a rebase trigger when the before head is no longer an ancestor of the after head', async () => {
    isHistoryRewrite.mockResolvedValue(true);
    const onReviewEvent = await deliver(synchronize(previous));
    expect(isHistoryRewrite).toHaveBeenCalledWith(installationId, 'example', 'repo', previous, head);
    expect(onReviewEvent).toHaveBeenCalledWith(expect.objectContaining({ head, trigger: 'rebase' }));
  });

  it('TRIG-2 keeps a plain push trigger for a synchronize that only adds commits', async () => {
    isHistoryRewrite.mockResolvedValue(false);
    const onReviewEvent = await deliver(synchronize(previous));
    expect(onReviewEvent).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'push' }));
  });

  it('TRIG-2 falls back to a plain push when the rewrite check fails', async () => {
    isHistoryRewrite.mockRejectedValue(new Error('network'));
    const onReviewEvent = await deliver(synchronize(previous));
    expect(onReviewEvent).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'push' }));
    expect(enqueue).toHaveBeenCalled();
  });

  it('TRIG-2 does not compare history for a synchronize without a before head', async () => {
    const onReviewEvent = await deliver(synchronize(undefined));
    expect(isHistoryRewrite).not.toHaveBeenCalled();
    expect(onReviewEvent).toHaveBeenCalledWith(expect.objectContaining({ trigger: 'push' }));
  });
});

import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { projectClosedEvent, projectClosedStatus, projectEvent, projectOpenStatus, receiveWebhook } from './webhook.ts';

const enqueue = vi.hoisted(() => vi.fn());
const startFlowcheck = vi.hoisted(() => vi.fn());
const recordPullEvent = vi.hoisted(() => vi.fn());
const eventFor = vi.hoisted(() => vi.fn());
vi.mock('./remote.ts', () => ({ request: enqueue }));
const cancelActiveReview = vi.hoisted(() => vi.fn());
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: cancelActiveReview }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: startFlowcheck }));
vi.mock('./flowcheck-service.ts', () => ({
  getFlowcheckService: () => ({ recordPullEvent, eventFor }),
}));
const currentPullLifecycle = vi.hoisted(() => vi.fn());
const invalidateSummary = vi.hoisted(() => vi.fn());
vi.mock('./github.ts', () => ({ currentPullLifecycle, invalidatePullRequestSummary: invalidateSummary }));

const installationId = 44;
const head = 'a'.repeat(40);
const payload = {
  action: 'opened',
  number: 17,
  installation: { id: installationId },
  repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
  pull_request: {
    state: 'open',
    draft: false,
    head: { sha: head },
    body: 'source-privacy-sentinel',
    title: 'title-privacy-sentinel',
    updated_at: '2026-11-28T12:00:00Z',
  },
};

const issueComment = (overrides: Record<string, unknown> = {}) => ({
  action: 'created',
  installation: { id: installationId },
  repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
  issue: { number: 17, state: 'open', pull_request: { url: 'https://api.github.com/repos/example/repo/pulls/17' } },
  comment: {
    id: 91, body: '@open-greptile[bot] flowcheck', author_association: 'MEMBER',
    user: { login: 'maintainer', type: 'User' },
  },
  ...overrides,
});

function signed(body: string, secret = 'webhook-secret') {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

beforeEach(() => {
  enqueue.mockReset();
  startFlowcheck.mockReset();
  recordPullEvent.mockReset();
  eventFor.mockReset();
  cancelActiveReview.mockReset();
  currentPullLifecycle.mockReset();
  invalidateSummary.mockReset();
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
});
const savedBotLogin = process.env.GITHUB_BOT_LOGIN;
afterEach(() => {
  if (savedBotLogin === undefined) delete process.env.GITHUB_BOT_LOGIN;
  else process.env.GITHUB_BOT_LOGIN = savedBotLogin;
});

describe('worker-side GitHub webhook intake', () => {
  it('projects identifiers only, never PR titles, bodies, or diffs', () => {
    const projection = projectEvent(payload, installationId);
    expect(projection).toEqual({
      installationId, repositoryId: 20, owner: 'example', repo: 'repo',
      number: 17, head, sourceAt: Date.parse('2026-11-28T12:00:00Z'),
    });
    expect(JSON.stringify(projection)).not.toContain('privacy-sentinel');
  });

  it('rejects unopened pull requests', () => {
    expect(projectEvent({ ...payload, pull_request: { ...payload.pull_request, state: 'closed' } }, installationId)).toBeNull();
  });

  it('projects a closed pull request to lifecycle metadata only', () => {
    const closed = {
      ...payload,
      action: 'closed',
      pull_request: {
        ...payload.pull_request,
        state: 'closed',
        merged_at: '2026-11-28T12:00:01Z',
      },
    };
    expect(projectClosedEvent(closed, installationId)).toEqual({
      installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17, head,
      sourceAt: Date.parse('2026-11-28T12:00:00Z'),
      mergedAt: Date.parse('2026-11-28T12:00:01Z'),
    });
    expect(JSON.stringify(projectClosedEvent(closed, installationId))).not.toContain('privacy-sentinel');
    expect(projectClosedEvent({ ...closed, pull_request: { ...closed.pull_request, state: 'open' } }, installationId)).toBeNull();
  });

  it('reconciles an already-closed PR from live GitHub status without copying content', () => {
    const projection = projectClosedStatus(
      { installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17 },
      {
        state: 'closed', headSha: head, updatedAt: '2026-11-28T12:00:00Z',
        mergedAt: '2026-11-28T12:00:01Z',
      },
    );
    expect(projection).toEqual({
      installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17, head,
      authoritative: true,
      sourceAt: Date.parse('2026-11-28T12:00:00Z'), mergedAt: Date.parse('2026-11-28T12:00:01Z'),
    });
    expect(projectClosedStatus(
      { installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17 },
      { state: 'open', headSha: head, updatedAt: '2026-11-28T12:00:00Z' },
    )).toBeNull();
    expect(projectClosedStatus(
      { installationId, owner: 'example', repo: 'repo', number: 17 },
      { state: 'closed', headSha: head, updatedAt: '2026-11-28T12:00:00Z' },
    )).toBeNull();
  });

  it('marks explicit reopen reconciliation so same-second close/reopen events can converge', () => {
    expect(projectOpenStatus(
      { installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17, pullState: 'merged' },
      { state: 'open', headSha: head, updatedAt: '2026-11-28T12:00:01Z' },
    )).toEqual({
      installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17,
      head, sourceAt: Date.parse('2026-11-28T12:00:01Z'), reopened: true,
    });
  });

  it('accepts a signed event and enqueues only the projection', async () => {
    const body = JSON.stringify(payload);
    const result = await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });
    expect(result.status).toBe(204);
    expect(enqueue).toHaveBeenCalledWith('enqueue', expect.not.objectContaining({ body: expect.anything() }));
    expect(JSON.stringify(enqueue.mock.calls[0])).not.toContain('privacy-sentinel');
  });

  it('records the supported pull event locally before enqueueing only its projection', async () => {
    const body = JSON.stringify(payload);
    await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });
    expect(recordPullEvent).toHaveBeenCalledWith({
      owner: 'example', repo: 'repo', number: 17, head,
      event: 'opened', sourceAt: Date.parse('2026-11-28T12:00:00Z'),
    });
    expect(recordPullEvent.mock.invocationCallOrder[0]).toBeLessThan(enqueue.mock.invocationCallOrder[0]);
  });

  it('starts one signed Flowcheck comment run without forwarding its body', async () => {
    const body = JSON.stringify(issueComment());
    await receiveWebhook({
      bytes: Buffer.from(body), event: 'issue_comment', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });
    expect(startFlowcheck).toHaveBeenCalledOnce();
    expect(startFlowcheck).toHaveBeenCalledWith({ owner: 'example', repo: 'repo', number: 17, commentId: 91 });
    expect(enqueue).not.toHaveBeenCalled();
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain('@open-greptile');
  });

  it('ignores untrusted, review, and other-installation issue comments', async () => {
    for (const raw of [
      issueComment({ action: 'edited' }),
      issueComment({ comment: { id: 92, body: '@open-greptile[bot] review', author_association: 'MEMBER', user: { login: 'maintainer', type: 'User' } } }),
      issueComment({ comment: { id: 93, body: '@open-greptile[bot] flowcheck', author_association: 'CONTRIBUTOR', user: { login: 'outsider', type: 'User' } } }),
      issueComment({ installation: { id: installationId + 1 } }),
    ]) {
      const body = JSON.stringify(raw);
      await receiveWebhook({
        bytes: Buffer.from(body), event: 'issue_comment', signature: signed(body),
        secret: 'webhook-secret', allowedInstallationId: installationId,
      });
    }
    expect(startFlowcheck).not.toHaveBeenCalled();
  });

  it('records a signed merged event and stops the matching active local review', async () => {
    const closed = {
      ...payload, action: 'closed',
      pull_request: { ...payload.pull_request, state: 'closed', merged_at: '2026-11-28T12:00:01Z' },
    };
    const body = JSON.stringify(closed);
    enqueue.mockResolvedValueOnce({ ok: true });
    const result = await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });
    expect(result.status).toBe(204);
    expect(enqueue).toHaveBeenCalledWith('close', {
      installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17, head,
      sourceAt: Date.parse('2026-11-28T12:00:00Z'), mergedAt: Date.parse('2026-11-28T12:00:01Z'),
    });
    expect(cancelActiveReview).toHaveBeenCalledWith(20, 17);
  });

  it('verifies an ambiguous close against GitHub before cancelling a same-second reopened PR', async () => {
    const closed = {
      ...payload, action: 'closed',
      pull_request: { ...payload.pull_request, state: 'closed', merged_at: '2026-11-28T12:00:01Z', updated_at: '2026-11-28T12:00:01Z' },
    };
    const body = JSON.stringify(closed);
    enqueue.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true });
    currentPullLifecycle.mockResolvedValue({
      state: 'closed', headSha: head, updatedAt: '2026-11-28T12:00:01Z', mergedAt: '2026-11-28T12:00:01Z',
    });

    await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });

    expect(currentPullLifecycle).toHaveBeenCalledWith(installationId, 'example', 'repo', 17);
    expect(enqueue).toHaveBeenLastCalledWith('close', expect.objectContaining({ authoritative: true, sourceAt: Date.parse('2026-11-28T12:00:01Z') }));
    expect(cancelActiveReview).toHaveBeenCalledWith(20, 17);
  });

  it('ignores an ambiguous delayed close when GitHub confirms the pull request is open', async () => {
    const closed = {
      ...payload, action: 'closed',
      pull_request: { ...payload.pull_request, state: 'closed', merged_at: '2026-11-28T12:00:01Z' },
    };
    const body = JSON.stringify(closed);
    enqueue.mockResolvedValueOnce({ ok: false });
    currentPullLifecycle.mockResolvedValue({ state: 'open', headSha: head, updatedAt: '2026-11-28T12:00:01Z', mergedAt: null });

    await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(cancelActiveReview).not.toHaveBeenCalled();
  });

  it('asks GitHub to retry an ambiguous close when lifecycle verification is unavailable', async () => {
    const closed = {
      ...payload, action: 'closed',
      pull_request: { ...payload.pull_request, state: 'closed', merged_at: '2026-11-28T12:00:01Z' },
    };
    const body = JSON.stringify(closed);
    enqueue.mockResolvedValueOnce({ ok: false });
    currentPullLifecycle.mockRejectedValue(new Error('temporary GitHub outage'));

    const result = await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });

    expect(result.status).toBe(503);
    expect(cancelActiveReview).not.toHaveBeenCalled();
  });

  it('rejects a signature made with another secret', async () => {
    const body = JSON.stringify(payload);
    const result = await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body, 'other-secret'),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    });
    expect(result.status).toBe(401);
    expect(enqueue).not.toHaveBeenCalled();
  });
});

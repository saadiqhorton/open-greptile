import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectClosedEvent, projectClosedStatus, projectEvent, projectOpenStatus, receiveWebhook } from './webhook.ts';

const enqueue = vi.hoisted(() => vi.fn());
vi.mock('./remote.ts', () => ({ request: enqueue }));
const cancelActiveReview = vi.hoisted(() => vi.fn());
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: cancelActiveReview }));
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

function signed(body: string, secret = 'webhook-secret') {
  return 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
}

beforeEach(() => {
  enqueue.mockReset();
  cancelActiveReview.mockReset();
  currentPullLifecycle.mockReset();
  invalidateSummary.mockReset();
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

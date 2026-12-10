import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectEvent, projectFacts, receiveWebhook } from './webhook.ts';

const enqueue = vi.hoisted(() => vi.fn());
const facts = vi.hoisted(() => vi.fn());
vi.mock('./remote.ts', () => ({ request: enqueue }));
// The pull-request facts are worker data; the coordinator only ever sees the projection.
vi.mock('./store.ts', () => ({ savePullFacts: facts }));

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
  facts.mockReset();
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

  it('keeps the filter facts on the worker and off the enqueue request', async () => {
    const rich = {
      ...payload,
      pull_request: {
        ...payload.pull_request,
        title: 'title-privacy-sentinel',
        body: 'body-privacy-sentinel',
        labels: [{ name: 'wip' }, { name: 'bug' }, { name: 42 }],
        user: { login: 'octocat' },
        base: { ref: 'release/2.0' },
      },
    };
    const body = JSON.stringify(rich);
    const projection = projectEvent(rich, installationId)!;
    expect(projectFacts(rich, projection)).toMatchObject({
      owner: 'example', repo: 'repo', number: 17, head, draft: false,
      labels: ['wip', 'bug'], author: 'octocat', baseBranch: 'release/2.0',
      title: 'title-privacy-sentinel', description: 'body-privacy-sentinel',
    });

    expect((await receiveWebhook({
      bytes: Buffer.from(body), event: 'pull_request', signature: signed(body),
      secret: 'webhook-secret', allowedInstallationId: installationId,
    })).status).toBe(204);
    expect(facts).toHaveBeenCalledWith(expect.objectContaining({ labels: ['wip', 'bug'], title: 'title-privacy-sentinel' }));
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain('privacy-sentinel');
    expect(JSON.stringify(enqueue.mock.calls)).not.toContain('wip');
  });

  it('enqueues a draft with the flag instead of dropping it (P2-04)', () => {
    // The repository policy decides whether the draft is reviewed; the intake keeps the row.
    expect(projectEvent({ ...payload, pull_request: { ...payload.pull_request, draft: true } }, installationId))
      .toEqual({ installationId, repositoryId: 20, owner: 'example', repo: 'repo', number: 17, head, sourceAt: Date.parse('2026-11-28T12:00:00Z'), draft: true });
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

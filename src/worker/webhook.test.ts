import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { projectEvent, receiveWebhook } from './webhook.ts';

const enqueue = vi.hoisted(() => vi.fn());
vi.mock('./remote.ts', () => ({ request: enqueue }));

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

beforeEach(() => enqueue.mockReset());

describe('worker-side GitHub webhook intake', () => {
  it('projects identifiers only, never PR titles, bodies, or diffs', () => {
    const projection = projectEvent(payload, installationId);
    expect(projection).toEqual({
      installationId, repositoryId: 20, owner: 'example', repo: 'repo',
      number: 17, head, sourceAt: Date.parse('2026-11-28T12:00:00Z'),
    });
    expect(JSON.stringify(projection)).not.toContain('privacy-sentinel');
  });

  it('rejects drafts and unopened pull requests', () => {
    expect(projectEvent({ ...payload, pull_request: { ...payload.pull_request, draft: true } }, installationId)).toBeNull();
    expect(projectEvent({ ...payload, pull_request: { ...payload.pull_request, state: 'closed' } }, installationId)).toBeNull();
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

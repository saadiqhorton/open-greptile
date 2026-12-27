import { createHmac } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { directory } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { directory: mkdtempSync(join(tmpdir(), 'review-instructions-')) };
});
vi.mock('./config.ts', () => ({ dataDir: directory, github: { success: false } }));
vi.mock('./remote.ts', () => ({ request: vi.fn(async () => ({ ok: true })), listJobs: vi.fn(async () => []) }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: vi.fn() }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: vi.fn() }));
vi.mock('./flowcheck-service.ts', () => ({ getFlowcheckService: () => ({ recordPullEvent: vi.fn(), eventFor: vi.fn() }) }));
vi.mock('./github.ts', () => ({ currentPullLifecycle: vi.fn(), invalidatePullRequestSummary: vi.fn() }));
// Imported after vi.mock so the mocked config (temp dataDir) and remote are in place before the store opens.
const { receiveWebhook } = await import('./webhook.ts');
const { request } = await import('./remote.ts');
const { currentPullLifecycle } = await import('./github.ts');
const { saveReviewInstructions, takeReviewInstructions } = await import('./store.ts');
const { rmSync } = await import('node:fs');

afterAll(() => rmSync(directory, { recursive: true, force: true }));

const installationId = 44;
const head = 'c'.repeat(40);
const updatedAt = '2026-12-20T12:00:00Z';
const pull = { owner: 'example', repo: 'repo', number: 17, head };

function issueComment(body: string) {
  return {
    action: 'created',
    installation: { id: installationId },
    repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
    issue: { number: 17, state: 'open', pull_request: { url: 'https://api.github.com/repos/example/repo/pulls/17' } },
    comment: { id: 91, body, author_association: 'MEMBER', user: { login: 'maintainer', type: 'User' } },
  };
}

function deliver(raw: unknown, secret = 'webhook-secret') {
  const body = JSON.stringify(raw);
  const signature = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  return receiveWebhook({
    bytes: Buffer.from(body), event: 'issue_comment', signature, secret: 'webhook-secret',
    allowedInstallationId: installationId, onReviewInstructions: saveReviewInstructions,
  });
}

beforeEach(() => {
  vi.mocked(request).mockClear();
  vi.mocked(currentPullLifecycle).mockReset();
  vi.mocked(currentPullLifecycle).mockResolvedValue({ state: 'open', headSha: head, updatedAt, mergedAt: null } as never);
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
});

describe('TRIG-5 @bot review instructions', () => {
  it('TRIG-5 stores the text after "review" for the head from a signed mention delivery, and the review reads it once', async () => {
    const result = await deliver(issueComment('@open-greptile[bot] review this RFC, focus on the migration'));
    expect(result.status).toBe(204);
    expect(request).toHaveBeenCalledWith('enqueue', expect.objectContaining({ number: 17, head }));
    expect(takeReviewInstructions(pull)).toBe('this RFC, focus on the migration');
    expect(takeReviewInstructions(pull)).toBeUndefined();
  });

  it('TRIG-5 keeps instructions out of the Convex enqueue payload', async () => {
    await deliver(issueComment('@open-greptile[bot] review this RFC, focus on the migration'));
    const payload = vi.mocked(request).mock.calls.at(-1)?.[1] as Record<string, unknown>;
    expect(JSON.stringify(payload)).not.toContain('focus on the migration');
  });

  it('TRIG-5 stores nothing for a bare @bot review', async () => {
    await deliver(issueComment('@open-greptile[bot] review'));
    expect(takeReviewInstructions(pull)).toBeUndefined();
  });

  it('TRIG-5 stores nothing when the signature does not match', async () => {
    const result = await deliver(issueComment('@open-greptile[bot] review this RFC'), 'other-secret');
    expect(result.status).toBe(401);
    expect(takeReviewInstructions(pull)).toBeUndefined();
  });
});

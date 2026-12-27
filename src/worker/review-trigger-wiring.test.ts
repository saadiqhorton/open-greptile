import { createHmac } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';

const { directory } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return { directory: mkdtempSync(join(tmpdir(), 'review-trigger-')) };
});
vi.mock('./config.ts', () => ({ dataDir: directory, github: { success: false } }));
vi.mock('./remote.ts', () => ({ request: vi.fn(async () => ({ ok: true })), listJobs: vi.fn(async () => []) }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: vi.fn() }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: vi.fn() }));
vi.mock('./flowcheck-service.ts', () => ({ getFlowcheckService: () => ({ recordPullEvent: vi.fn(), eventFor: vi.fn() }) }));
vi.mock('./github.ts', () => ({ currentPullLifecycle: vi.fn(), invalidatePullRequestSummary: vi.fn() }));

const { receiveWebhook } = await import('./webhook.ts');
const { saveReviewTrigger, takeReviewTrigger } = await import('./store.ts');
const { rmSync } = await import('node:fs');

afterAll(() => rmSync(directory, { recursive: true, force: true }));

const head = 'b'.repeat(40);
const pull = { owner: 'acme', repo: 'widgets', number: 7, head };

function deliver(action: string) {
  const body = JSON.stringify({
    action, number: 7, installation: { id: 44 }, repository: { id: 1, name: 'widgets', owner: { login: 'acme' } },
    pull_request: {
      number: 7, state: 'open', draft: false, title: 'Change', updated_at: '2026-01-02T00:00:00Z',
      head: { sha: head }, base: { ref: 'main' }, user: { login: 'dev' },
    },
  });
  return receiveWebhook({
    bytes: Buffer.from(body), event: 'pull_request', secret: 'secret', allowedInstallationId: 44,
    signature: 'sha256=' + createHmac('sha256', 'secret').update(body).digest('hex'),
    onReviewEvent: saveReviewTrigger,
  });
}

describe('what started a review (TRIG-30)', () => {
  it.each([['opened', 'open'], ['reopened', 'open'], ['ready_for_review', 'open'], ['synchronize', 'push']] as const)(
    'records a %s delivery as %s for the worker to obey, once',
    async (action, trigger) => {
      expect((await deliver(action)).status).toBe(204);
      expect(takeReviewTrigger(pull)).toBe(trigger);
      // A later rerun of the same head is a person asking, so nothing automatic is left to obey.
      expect(takeReviewTrigger(pull)).toBeUndefined();
    },
  );
});

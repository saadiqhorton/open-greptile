import { describe, expect, it, vi } from 'vitest';
import { projectEvent } from './webhook.ts';

vi.mock('./remote.ts', () => ({ request: vi.fn() }));
vi.mock('./jobs.ts', () => ({ cancelActiveReviewForPull: vi.fn() }));
vi.mock('./flowcheck-hook.ts', () => ({ startFlowcheckForPull: vi.fn() }));
vi.mock('./flowcheck-service.ts', () => ({ getFlowcheckService: () => ({ recordPullEvent: vi.fn(), eventFor: vi.fn() }) }));
vi.mock('./github.ts', () => ({ currentPullLifecycle: vi.fn(), invalidatePullRequestSummary: vi.fn() }));

const installationId = 44;
const reply = (association: unknown, userType = 'User') => ({
  action: 'created',
  installation: { id: installationId },
  repository: { id: 20, owner: { login: 'example' }, name: 'repo' },
  pull_request: { number: 17, state: 'open', draft: false, head: { sha: 'a'.repeat(40) }, updated_at: '2026-11-28T12:00:00Z' },
  comment: { id: 91, in_reply_to_id: 90, author_association: association, user: { login: 'someone', type: userType } },
});

describe('thread reply intake (UI-7)', () => {
  it('UI-7 passes every association a repository can allow, so the policy decides before any model work', () => {
    for (const association of ['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE']) {
      expect(projectEvent(reply(association), installationId, true)).toMatchObject({ commentId: 91, parentCommentId: 90 });
    }
  });

  it('UI-7 still drops unknown associations and bot authors', () => {
    expect(projectEvent(reply('SOMETHING_ELSE'), installationId, true)).toBeNull();
    expect(projectEvent(reply(undefined), installationId, true)).toBeNull();
    expect(projectEvent(reply('OWNER', 'Bot'), installationId, true)).toBeNull();
  });
});

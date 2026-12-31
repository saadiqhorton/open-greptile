import { describe, expect, it, vi } from 'vitest';
import { applyAutoApproval, decideAutoApproval, type AutoApproveClient } from './auto-approve.ts';

const [older, mine, newer] = ['a', 'b', 'c'].map((letter) => letter.repeat(40));

async function dismissedAfterFailedRun(currentHead: string, approved: string[]) {
  vi.stubEnv('GITHUB_BOT_LOGIN', 'bot[bot]');
  const dismissed: number[] = [];
  const client = {
    getPull: async () => ({ data: { head: { sha: currentHead }, state: 'open', draft: false, labels: [], title: 't' } }),
    listReviews: async () => approved.map((commit, id) => ({ id, state: 'APPROVED', commit_id: commit, user: { login: 'bot[bot]' } })),
    dismissReview: async ({ review_id }: { review_id: number }) => { dismissed.push(review_id); },
    createReview: async () => {},
  } as unknown as AutoApproveClient;
  const decision = decideAutoApproval({
    policy: undefined, review: { verdict: 'incomplete', findings: [], outsideDiff: [] } as never, reviewedHead: mine,
    pull: { headSha: currentHead, open: true, merged: false, draft: false, repository: 'acme/app', facts: {} } as never,
    reviewFilter: () => undefined,
  });
  await applyAutoApproval(client, { owner: 'acme', repo: 'app', number: 1, head: mine }, decision, { failedRun: true });
  return dismissed.map((id) => approved[id]);
}

describe('approval after a failed review (APPR-8)', () => {
  it('dismisses only an approval of an older commit, keeping the one on the reviewed commit', async () => {
    expect(await dismissedAfterFailedRun(mine, [older, mine])).toEqual([older]);
  });

  it('keeps an approval of a newer commit when an older run fails late', async () => {
    expect(await dismissedAfterFailedRun(newer, [newer])).toEqual([]);
  });
});

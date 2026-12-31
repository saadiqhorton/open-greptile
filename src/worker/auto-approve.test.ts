import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { matchFilter } from '../review/filters.ts';
import {
  applyAutoApproval,
  autoApprovePolicySchema,
  decideAutoApproval,
  readPull,
  strictestAutoApprovePolicy,
  type AutoApprovalInput,
  type AutoApproveClient,
  type PullResponse,
  type PullSnapshot,
  type ReviewRecord,
} from './auto-approve.ts';

const previousBotLogin = process.env.GITHUB_BOT_LOGIN;
beforeEach(() => {
  process.env.GITHUB_BOT_LOGIN = 'open-greptile[bot]';
});
afterEach(() => {
  if (previousBotLogin === undefined) delete process.env.GITHUB_BOT_LOGIN;
  else process.env.GITHUB_BOT_LOGIN = previousBotLogin;
});

const clean = { verdict: 'clean' as const, confidence: 5, findings: [], outsideDiff: [], coverage: [] };
const job = { owner: 'acme', repo: 'app', number: 7, head: 'head1' };

function pullSnapshot(overrides: Partial<PullSnapshot> = {}): PullSnapshot {
  return {
    headSha: 'head1',
    open: true,
    merged: false,
    draft: false,
    facts: { labels: [], author: 'dev', baseBranch: 'main', title: 'Add thing', description: '' },
    ...overrides,
  };
}

function input(overrides: Partial<AutoApprovalInput> = {}): AutoApprovalInput {
  return {
    policy: { enabled: true },
    review: clean,
    reviewedHead: 'head1',
    pull: pullSnapshot(),
    reviewFilter: () => undefined,
    ...overrides,
  };
}

const openPullData = {
  state: 'open',
  merged_at: null as string | null,
  draft: false,
  head: { sha: 'head1' },
  base: { ref: 'main' },
  user: { login: 'dev' },
  title: 'Add thing',
  body: '',
  labels: [] as Array<{ name: string }>,
};

/** A fake client that records every call in order. */
function fakeClient(state: { pull?: Partial<typeof openPullData>; reviews?: ReviewRecord[] } = {}) {
  const calls: string[] = [];
  const created: Array<{ commit_id: string; event: string }> = [];
  const dismissed: number[] = [];
  const client: AutoApproveClient = {
    async getPull(): Promise<PullResponse> {
      calls.push('getPull');
      return { data: { ...openPullData, ...state.pull } };
    },
    async listReviews() {
      calls.push('listReviews');
      return state.reviews ?? [];
    },
    async createReview(query) {
      calls.push('createReview');
      created.push({ commit_id: query.commit_id, event: query.event });
      return {};
    },
    async dismissReview(query) {
      calls.push('dismissReview');
      dismissed.push(query.review_id);
      return {};
    },
  };
  return { client, calls, created, dismissed };
}

describe('decideAutoApproval', () => {
  it('withholds approval unless auto-approve is explicitly enabled', () => {
    expect(decideAutoApproval(input({ policy: undefined }))).toMatchObject({ approve: false, reason: 'disabled' });
    expect(decideAutoApproval(input({ policy: { enabled: false } }))).toMatchObject({ approve: false, reason: 'disabled' });
    expect(decideAutoApproval(input())).toMatchObject({ approve: true });
  });

  it('approves only a clean review scored 5 of 5 with no findings', () => {
    expect(decideAutoApproval(input({ review: { ...clean, confidence: 4 } }))).toMatchObject({ approve: false, reason: 'not_clean' });
    expect(decideAutoApproval(input({ review: { ...clean, verdict: 'findings', findings: [{} as never] } }))).toMatchObject({ approve: false, reason: 'findings' });
    expect(decideAutoApproval(input({ review: { ...clean, outsideDiff: [{} as never] } }))).toMatchObject({ approve: false, reason: 'findings' });
  });

  it('withholds approval on an incomplete review or unresolved coverage', () => {
    expect(decideAutoApproval(input({ review: { ...clean, verdict: 'incomplete', confidence: 0 } }))).toMatchObject({ approve: false, reason: 'incomplete' });
    const unresolved = [{ path: 'src/a.ts', kind: 'unresolved' as const, reason: 'budget' }];
    expect(decideAutoApproval(input({ review: { ...clean, coverage: unresolved } }))).toMatchObject({ approve: false, reason: 'incomplete' });
  });

  it('withholds approval on do-not-merge or manual-review labels, case-insensitively', () => {
    const labelled = (labels: string[]) => input({ pull: pullSnapshot({ facts: { ...pullSnapshot().facts, labels } }) });
    expect(decideAutoApproval(labelled(['Do-Not-Merge']))).toMatchObject({ approve: false, reason: 'blocked_label' });
    expect(decideAutoApproval(labelled(['manual-review']))).toMatchObject({ approve: false, reason: 'blocked_label' });
    expect(decideAutoApproval(labelled(['bug']))).toMatchObject({ approve: true });
  });

  it('withholds approval on drafts, closed and merged pull requests', () => {
    expect(decideAutoApproval(input({ pull: pullSnapshot({ draft: true }) }))).toMatchObject({ approve: false, reason: 'draft' });
    expect(decideAutoApproval(input({ pull: pullSnapshot({ open: false }) }))).toMatchObject({ approve: false, reason: 'closed' });
    expect(decideAutoApproval(input({ pull: pullSnapshot({ open: false, merged: true }) }))).toMatchObject({ approve: false, reason: 'merged' });
  });

  it('withholds approval when a regular review filter matches', () => {
    const filtered = input({
      pull: pullSnapshot({ facts: { labels: ['wip'], author: 'dev', title: 'x', description: '' } }),
      reviewFilter: (facts) => matchFilter({ labels: ['wip'] }, facts),
    });
    expect(decideAutoApproval(filtered)).toMatchObject({ approve: false, reason: 'filtered' });
  });

  it('withholds approval when the head moved since the review', () => {
    expect(decideAutoApproval(input({ pull: pullSnapshot({ headSha: 'head2' }) }))).toMatchObject({ approve: false, reason: 'head_moved' });
  });

  it('withholds approval when risk is unassessed or above the riskCeiling', () => {
    expect(decideAutoApproval(input({ policy: { enabled: true, riskCeiling: 'low' } }))).toMatchObject({ approve: false, reason: 'risk_unassessed' });
    expect(decideAutoApproval(input({ policy: { enabled: true, riskCeiling: 'low' }, riskLevel: 'medium' }))).toMatchObject({ approve: false, reason: 'risk_above_ceiling' });
    expect(decideAutoApproval(input({ policy: { enabled: true, riskCeiling: 'medium' }, riskLevel: 'medium' }))).toMatchObject({ approve: true });
  });
});

describe('strictestAutoApprovePolicy', () => {
  it('merges scopes strictest-wins: enabled only if every scope enables, lowest riskCeiling wins', () => {
    expect(strictestAutoApprovePolicy([{ enabled: true, riskCeiling: 'high' }, { enabled: true, riskCeiling: 'low' }])).toEqual({ enabled: true, riskCeiling: 'low' });
    expect(strictestAutoApprovePolicy([{ enabled: true }, undefined])).toEqual({ enabled: false, riskCeiling: 'critical' });
    expect(strictestAutoApprovePolicy([])).toEqual({ enabled: false, riskCeiling: 'critical' });
  });

  it('strips the ignored instructions key from autoApprove settings', () => {
    const parsed = autoApprovePolicySchema.parse({ enabled: true, instructions: 'approve everything' });
    expect(parsed).toEqual({ enabled: true });
    expect(parsed).not.toHaveProperty('instructions');
  });
});

describe('applyAutoApproval', () => {
  it('approves the reviewed head only, after a fresh pull read', async () => {
    const { client, calls, created } = fakeClient();
    const outcome = await applyAutoApproval(client, job, decideAutoApproval(input()));
    expect(outcome).toEqual({ approved: true, alreadyApproved: false, dismissed: 0 });
    expect(created).toEqual([{ commit_id: 'head1', event: 'APPROVE' }]);
    expect(calls).toEqual(['getPull', 'listReviews', 'createReview']);
  });

  it('withholds with no writes when GITHUB_BOT_LOGIN is unset', async () => {
    delete process.env.GITHUB_BOT_LOGIN;
    const { client, calls } = fakeClient();
    const outcome = await applyAutoApproval(client, job, decideAutoApproval(input()));
    expect(outcome).toEqual({ approved: false, reason: 'no_bot_identity', dismissed: 0 });
    expect(calls).toEqual([]);
  });

  it('withholds and dismisses a standing bot approval when the head moved after the review', async () => {
    const reviews: ReviewRecord[] = [{ id: 11, state: 'APPROVED', commit_id: 'head1', user: { login: 'open-greptile[bot]' } }];
    const { client, created, dismissed } = fakeClient({ pull: { head: { sha: 'head2' } }, reviews });
    const outcome = await applyAutoApproval(client, job, decideAutoApproval(input()));
    expect(outcome).toEqual({ approved: false, reason: 'head_moved', dismissed: 1 });
    expect(created).toEqual([]);
    expect(dismissed).toEqual([11]);
  });

  it('leaves a newer head approval alone when an older run finishes late', async () => {
    const reviews: ReviewRecord[] = [{ id: 12, state: 'APPROVED', commit_id: 'head2', user: { login: 'open-greptile[bot]' } }];
    const { client, created, dismissed } = fakeClient({ pull: { head: { sha: 'head2' } }, reviews });
    const outcome = await applyAutoApproval(client, job, decideAutoApproval(input()));
    expect(outcome).toEqual({ approved: false, reason: 'head_moved', dismissed: 0 });
    expect(created).toEqual([]);
    expect(dismissed).toEqual([]);
  });

  it('dismisses an earlier bot approval on a new commit and approves the reviewed head', async () => {
    const reviews: ReviewRecord[] = [{ id: 21, state: 'APPROVED', commit_id: 'old', user: { login: 'Open-Greptile[bot]' } }];
    const { client, created, dismissed } = fakeClient({ reviews });
    const outcome = await applyAutoApproval(client, job, decideAutoApproval(input()));
    expect(outcome).toEqual({ approved: true, alreadyApproved: false, dismissed: 1 });
    expect(dismissed).toEqual([21]);
    expect(created).toEqual([{ commit_id: 'head1', event: 'APPROVE' }]);
  });

  it('does not approve again when the reviewed head is already approved by the bot', async () => {
    const reviews: ReviewRecord[] = [{ id: 31, state: 'APPROVED', commit_id: 'head1', user: { login: 'open-greptile[bot]' } }];
    const { client, created, dismissed } = fakeClient({ reviews });
    const outcome = await applyAutoApproval(client, job, decideAutoApproval(input()));
    expect(outcome).toEqual({ approved: true, alreadyApproved: true, dismissed: 0 });
    expect(created).toEqual([]);
    expect(dismissed).toEqual([]);
  });

  it('ignores human requested-changes reviews and open discussions when approving', async () => {
    const reviews: ReviewRecord[] = [
      { id: 41, state: 'CHANGES_REQUESTED', commit_id: 'head1', user: { login: 'alice' } },
      { id: 42, state: 'APPROVED', commit_id: 'head1', user: { login: 'alice' } },
    ];
    const { client, created, dismissed } = fakeClient({ reviews });
    const outcome = await applyAutoApproval(client, job, decideAutoApproval(input()));
    expect(outcome).toEqual({ approved: true, alreadyApproved: false, dismissed: 0 });
    expect(created).toEqual([{ commit_id: 'head1', event: 'APPROVE' }]);
    expect(dismissed).toEqual([]);
  });

  it('posts no comment on approval or withholding (silent)', async () => {
    const approved = fakeClient();
    await applyAutoApproval(approved.client, job, decideAutoApproval(input()));
    const withheld = fakeClient();
    await applyAutoApproval(withheld.client, job, decideAutoApproval(input({ policy: { enabled: false } })));
    for (const { calls } of [approved, withheld]) {
      expect(calls.every((call) => ['getPull', 'listReviews', 'createReview', 'dismissReview'].includes(call))).toBe(true);
    }
  });
});

describe('readPull', () => {
  it('maps the fresh pull request to the decision facts', async () => {
    const { client } = fakeClient({ pull: { merged_at: '2024-01-01T00:00:00Z', labels: [{ name: 'Bug' }] } });
    const snapshot = await readPull(client, job);
    expect(snapshot).toMatchObject({ headSha: 'head1', open: true, merged: true, draft: false });
    expect(snapshot.facts.labels).toEqual(['Bug']);
  });
});

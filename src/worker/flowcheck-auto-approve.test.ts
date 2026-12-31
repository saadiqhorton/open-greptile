import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyAutoApproval,
  decideAutoApproval,
  gateApprovalOnFlowcheck,
  readPull,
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

type FlowcheckStatus = 'passed' | 'failed' | 'error' | 'skipped';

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

/** A fake GitHub client that records the reviews it is asked to create. */
function fakeClient() {
  const created: Array<{ commit_id: string; event: string }> = [];
  const client: AutoApproveClient = {
    async getPull(): Promise<PullResponse> {
      return { data: { ...openPullData } };
    },
    async listReviews(): Promise<ReviewRecord[]> {
      return [];
    },
    async createReview(query) {
      created.push({ commit_id: query.commit_id, event: query.event });
      return {};
    },
    async dismissReview() {
      return {};
    },
  };
  return { client, created };
}

/** The gate as jobs.ts applies it: gated policy -> decision -> apply against GitHub. */
async function runApproval(flowcheckAutoApprove: boolean, status: FlowcheckStatus | undefined) {
  const policy = gateApprovalOnFlowcheck({ enabled: true }, flowcheckAutoApprove, status);
  const { client, created } = fakeClient();
  const pull = await readPull(client, job);
  const decision = decideAutoApproval(input({ policy, pull }));
  const outcome = await applyAutoApproval(client, job, decision);
  return { outcome, created };
}

describe('Flowcheck gate on auto-approval (FLOW-1)', () => {
  it('approves when autoApprove is on and the Flowcheck run passed', async () => {
    const { outcome, created } = await runApproval(true, 'passed');
    expect(outcome).toMatchObject({ approved: true });
    expect(created).toEqual([{ commit_id: 'head1', event: 'APPROVE' }]);
  });

  it.each<[string, FlowcheckStatus | undefined]>([
    ['failed', 'failed'],
    ['error', 'error'],
    ['skipped', 'skipped'],
    ['no result', undefined],
  ])('withholds approval when autoApprove is on and the Flowcheck run is %s', async (_label, status) => {
    const { outcome, created } = await runApproval(true, status);
    expect(outcome).toMatchObject({ approved: false, reason: 'disabled' });
    expect(created).toEqual([]);
  });

  it('ignores the Flowcheck run when autoApprove is off', async () => {
    const policy = { enabled: true };
    expect(gateApprovalOnFlowcheck(policy, false, 'failed')).toBe(policy);
    expect(gateApprovalOnFlowcheck(policy, false, undefined)).toBe(policy);
    for (const status of ['passed', 'failed', 'error', 'skipped'] as const) {
      const { outcome, created } = await runApproval(false, status);
      expect(outcome).toMatchObject({ approved: true });
      expect(created).toEqual([{ commit_id: 'head1', event: 'APPROVE' }]);
    }
  });

  it('leaves a policy that is already off off, whatever the run says', () => {
    expect(gateApprovalOnFlowcheck(undefined, true, 'passed')).toBeUndefined();
    expect(gateApprovalOnFlowcheck({ enabled: false }, true, 'passed')).toEqual({ enabled: false });
  });
});

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFlowcheckStore, type FlowcheckStore } from './store.ts';
import type { Flow, FlowApproval, SandboxResults, FlowcheckRun } from './types.ts';

let dir: string;
let store: FlowcheckStore | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'flowcheck-store-'));
});

afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function open(name = 'flowcheck.sqlite'): FlowcheckStore {
  store = openFlowcheckStore(join(dir, name));
  return store;
}

const results: SandboxResults = {
  setup: { status: 'passed' },
  flows: [
    {
      flowId: 'billing-upgrade',
      title: 'Upgrade the plan',
      status: 'failed',
      attempts: [{ attempt: 1, status: 'failed', failedStep: 2, message: 'Expected text "Plan"', artifacts: ['billing-upgrade-1-screen.png'] }],
      durationMs: 4200,
    },
  ],
};

function run(overrides: Partial<FlowcheckRun> = {}): FlowcheckRun {
  return {
    id: 'run-1',
    owner: 'acme',
    repo: 'web',
    number: 7,
    head: 'abc123',
    status: 'running',
    flowCount: 1,
    passedCount: 0,
    failedCount: 0,
    startedAt: 1000,
    trigger: 'pull_request',
    ...overrides,
  };
}

function approval(overrides: Partial<FlowApproval> = {}): FlowApproval {
  return {
    owner: 'acme',
    repo: 'web',
    flowId: 'billing-upgrade',
    contentHash: 'hash-1',
    approvedBy: 'saadiq',
    approvedAt: 2000,
    ...overrides,
  };
}

describe('openFlowcheckStore', () => {
  it('creates the parent directory with mode 0o700', () => {
    open(join('nested', 'deeper', 'flowcheck.sqlite'));
    const mode = statSync(join(dir, 'nested', 'deeper')).mode & 0o777;
    expect(mode).toBe(0o700);
  });

  it('keeps data across close and reopen', () => {
    open();
    store!.saveRun(run());
    store!.close();
    store = undefined;

    const reopened = open();
    expect(reopened.loadRun('run-1')).toEqual(run());
  });
});

describe('runs', () => {
  it('round-trips a run with results', () => {
    const full = run({ status: 'failed', reason: 'flow_failed', passedCount: 0, failedCount: 1, finishedAt: 5000, results });
    open().saveRun(full);
    expect(store!.loadRun('run-1')).toEqual(full);
  });

  it('omits optional fields that are NULL in the database', () => {
    open().saveRun(run());
    const loaded = store!.loadRun('run-1')!;
    expect(loaded).toEqual(run());
    expect(loaded).not.toHaveProperty('reason');
    expect(loaded).not.toHaveProperty('finishedAt');
    expect(loaded).not.toHaveProperty('results');
  });

  it('returns undefined for an unknown id', () => {
    expect(open().loadRun('missing')).toBeUndefined();
  });

  it('upserts by id', () => {
    open().saveRun(run());
    store!.saveRun(run({ status: 'passed', passedCount: 1, finishedAt: 3000, results }));

    expect(store!.loadRun('run-1')).toEqual(run({ status: 'passed', passedCount: 1, finishedAt: 3000, results }));
    expect(store!.listRuns({ owner: 'acme', repo: 'web' })).toHaveLength(1);
  });

  it('lists runs newest first, scoped to the repository', () => {
    open().saveRun(run({ id: 'old', startedAt: 1000 }));
    store!.saveRun(run({ id: 'new', startedAt: 3000 }));
    store!.saveRun(run({ id: 'mid', startedAt: 2000 }));
    store!.saveRun(run({ id: 'other-repo', repo: 'api', startedAt: 4000 }));

    expect(store!.listRuns({ owner: 'acme', repo: 'web' }).map((r) => r.id)).toEqual(['new', 'mid', 'old']);
  });

  it('filters by pull request number', () => {
    open().saveRun(run({ id: 'pr7', number: 7, startedAt: 1000 }));
    store!.saveRun(run({ id: 'pr8', number: 8, startedAt: 2000 }));

    expect(store!.listRuns({ owner: 'acme', repo: 'web', number: 8 }).map((r) => r.id)).toEqual(['pr8']);
  });

  it('defaults to 20 runs and caps the limit at 100', () => {
    open();
    for (let i = 0; i < 105; i++) store!.saveRun(run({ id: `run-${i}`, startedAt: i }));

    expect(store!.listRuns({ owner: 'acme', repo: 'web' })).toHaveLength(20);
    expect(store!.listRuns({ owner: 'acme', repo: 'web', limit: 500 })).toHaveLength(100);
    expect(store!.listRuns({ owner: 'acme', repo: 'web', limit: 3 }).map((r) => r.id)).toEqual(['run-104', 'run-103', 'run-102']);
  });

  it('treats a non-positive limit as 1 instead of returning every row', () => {
    open();
    store!.saveRun(run({ id: 'a', startedAt: 1 }));
    store!.saveRun(run({ id: 'b', startedAt: 2 }));

    expect(store!.listRuns({ owner: 'acme', repo: 'web', limit: 0 })).toHaveLength(1);
  });
});

describe('approvals', () => {
  it('approves a flow and returns it', () => {
    open().approveFlow(approval());
    expect(store!.getApproval('acme', 'web', 'billing-upgrade')).toEqual(approval());
  });

  it('returns undefined when a flow has no approval', () => {
    expect(open().getApproval('acme', 'web', 'billing-upgrade')).toBeUndefined();
  });

  it('upserts an approval for the same flow', () => {
    open().approveFlow(approval());
    store!.approveFlow(approval({ contentHash: 'hash-2', approvedBy: 'sam', approvedAt: 9000 }));

    expect(store!.getApproval('acme', 'web', 'billing-upgrade')).toEqual(approval({ contentHash: 'hash-2', approvedBy: 'sam', approvedAt: 9000 }));
    expect(store!.listApprovals('acme', 'web')).toHaveLength(1);
  });

  it('isApproved is true only for the approved content hash', () => {
    open().approveFlow(approval());

    expect(store!.isApproved('acme', 'web', 'billing-upgrade', 'hash-1')).toBe(true);
    expect(store!.isApproved('acme', 'web', 'billing-upgrade', 'hash-edited')).toBe(false);
    expect(store!.isApproved('acme', 'web', 'other-flow', 'hash-1')).toBe(false);
    expect(store!.isApproved('acme', 'api', 'billing-upgrade', 'hash-1')).toBe(false);
  });

  it('revokeFlow removes the approval', () => {
    open().approveFlow(approval());
    store!.revokeFlow('acme', 'web', 'billing-upgrade');

    expect(store!.getApproval('acme', 'web', 'billing-upgrade')).toBeUndefined();
    expect(store!.isApproved('acme', 'web', 'billing-upgrade', 'hash-1')).toBe(false);
  });

  it('listApprovals returns only the repository approvals, ordered by flow id', () => {
    open();
    store!.approveFlow(approval({ flowId: 'zeta' }));
    store!.approveFlow(approval({ flowId: 'alpha' }));
    store!.approveFlow(approval({ flowId: 'beta', repo: 'api' }));

    expect(store!.listApprovals('acme', 'web').map((a) => a.flowId)).toEqual(['alpha', 'zeta']);
  });
});

describe('candidates', () => {
  function candidateFlow(id: string, title: string): Flow {
    return {
      id,
      title,
      persona: 'Workspace owner',
      mode: 'browser',
      preconditions: [],
      surfaces: ['src/billing/**'],
      steps: [{ kind: 'goto', path: '/billing' }, { kind: 'expect_text', text: 'Billing' }],
    };
  }

  it('round-trips a candidate with its flow, hash and PR context', () => {
    const flow = candidateFlow('billing-pro', 'Billing pro');
    open().saveCandidates('acme', 'web', 7, 'c'.repeat(40), [{ flow, hash: 'hash-pro' }], 4000);

    expect(store!.listCandidates('acme', 'web')).toEqual([
      {
        flowId: 'billing-pro',
        title: 'Billing pro',
        contentHash: 'hash-pro',
        prNumber: 7,
        head: 'c'.repeat(40),
        seenAt: 4000,
        flow,
      },
    ]);
  });

  it('lists candidates newest seen first, scoped to the repository', () => {
    open();
    store!.saveCandidates('acme', 'web', 7, 'h1', [{ flow: candidateFlow('old-flow', 'Old'), hash: 'h-old' }], 1000);
    store!.saveCandidates('acme', 'web', 8, 'h2', [{ flow: candidateFlow('new-flow', 'New'), hash: 'h-new' }], 3000);
    store!.saveCandidates('acme', 'web', 9, 'h3', [{ flow: candidateFlow('mid-flow', 'Mid'), hash: 'h-mid' }], 2000);
    store!.saveCandidates('acme', 'api', 1, 'h4', [{ flow: candidateFlow('other-repo', 'Other'), hash: 'h-other' }], 9000);

    expect(store!.listCandidates('acme', 'web').map((c) => c.flowId)).toEqual(['new-flow', 'mid-flow', 'old-flow']);
  });

  it('upserts by flow id so the latest head wins', () => {
    open();
    store!.saveCandidates('acme', 'web', 7, 'head-a', [{ flow: candidateFlow('billing-pro', 'Billing pro'), hash: 'hash-a' }], 1000);
    store!.saveCandidates('acme', 'web', 7, 'head-b', [{ flow: candidateFlow('billing-pro', 'Billing pro v2'), hash: 'hash-b' }], 2000);

    const listed = store!.listCandidates('acme', 'web');
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ title: 'Billing pro v2', contentHash: 'hash-b', head: 'head-b', seenAt: 2000 });
    expect(store!.findCandidateHash('acme', 'web', 'billing-pro')).toBe('hash-b');
  });

  it('findCandidateHash returns the stored hash, or undefined for an unknown flow', () => {
    open().saveCandidates('acme', 'web', 7, 'head', [{ flow: candidateFlow('billing-pro', 'Billing pro'), hash: 'hash-pro' }], 1000);

    expect(store!.findCandidateHash('acme', 'web', 'billing-pro')).toBe('hash-pro');
    expect(store!.findCandidateHash('acme', 'web', 'unknown-flow')).toBeUndefined();
    expect(store!.findCandidateHash('acme', 'api', 'billing-pro')).toBeUndefined();
  });
});


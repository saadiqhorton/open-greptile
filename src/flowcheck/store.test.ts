import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openFlowcheckStore, type FlowcheckStore } from './store.ts';
import type { Flow, FlowApproval, SandboxResults, FlowcheckRun, JourneyReport } from './types.ts';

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

  it('matches owner and repo without case', () => {
    open().saveRun(run({ id: 'r1', owner: 'Acme', repo: 'Web' }));

    expect(store!.listRuns({ owner: 'acme', repo: 'web' }).map((r) => r.id)).toEqual(['r1']);
    expect(store!.listRuns({ owner: 'ACME', repo: 'WEB' }).map((r) => r.id)).toEqual(['r1']);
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

describe('evidence retention', () => {
  it('lists finished runs that finished before the cutoff and still have evidence, oldest first', () => {
    open().saveRun(run({ id: 'b', status: 'passed', startedAt: 1, finishedAt: 500 }));
    store!.saveRun(run({ id: 'a', status: 'failed', startedAt: 1, finishedAt: 100 }));
    store!.saveRun(run({ id: 'late', status: 'passed', startedAt: 1, finishedAt: 900 }));
    store!.saveRun(run({ id: 'running', status: 'running', startedAt: 1 }));

    expect(store!.finishedRunsWithEvidence(600)).toEqual(['a', 'b']);
  });

  it('does not list a run that finished exactly at the cutoff', () => {
    open().saveRun(run({ id: 'a', status: 'passed', startedAt: 1, finishedAt: 100 }));
    store!.saveRun(run({ id: 'edge', status: 'passed', startedAt: 1, finishedAt: 500 }));

    expect(store!.finishedRunsWithEvidence(500)).toEqual(['a']);
  });

  it('stops listing a run once its evidence is marked removed, and keeps the run record', () => {
    open().saveRun(run({ id: 'a', status: 'passed', startedAt: 1, finishedAt: 100 }));
    store!.markEvidenceRemoved('a', 700);

    expect(store!.finishedRunsWithEvidence(600)).toEqual([]);
    expect(store!.loadRun('a')).toMatchObject({ id: 'a', status: 'passed', finishedAt: 100 });
  });

  it('adds evidence_removed_at to a database created before it', () => {
    const path = join(dir, 'legacy.sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE flowcheck_runs (
        id TEXT PRIMARY KEY, owner TEXT, repo TEXT, number INTEGER, head TEXT, status TEXT, reason TEXT,
        flow_count INTEGER, passed_count INTEGER, failed_count INTEGER, started_at INTEGER, finished_at INTEGER,
        trigger TEXT, results_json TEXT
      );
      INSERT INTO flowcheck_runs VALUES ('legacy-run-01', 'acme', 'web', 7, 'abc123', 'passed', NULL, 1, 1, 0, 1000, 500, 'pull_request', NULL);
    `);
    legacy.close();

    open('legacy.sqlite').close();
    store = openFlowcheckStore(path);

    expect(store.finishedRunsWithEvidence(600)).toEqual(['legacy-run-01']);
    store.markEvidenceRemoved('legacy-run-01', 700);
    expect(store.finishedRunsWithEvidence(600)).toEqual([]);
  });
});


describe('reports', () => {
  const report: JourneyReport = {
    journeys: [
      {
        journeyId: 'billing-upgrade',
        title: 'Upgrade the plan',
        origin: 'custom',
        status: 'failed',
        steps: [{ action: 'Open billing', checks: [{ text: 'Plan is visible', status: 'failed', severity: 'P1', observed: 'Plan was hidden' }] }],
        captions: [{ atMs: 500, text: 'Opening billing' }],
        durationMs: 4200,
      },
    ],
    findings: [
      { journeyId: 'billing-upgrade', step: 0, check: 0, severity: 'P1', title: 'Plan is hidden', detail: 'The plan list never rendered.', path: 'src/settings.ts', line: 4 },
    ],
    blockers: [{ kind: 'login', message: 'Sign-in page did not load' }],
    attempts: 2,
    retryReason: 'The app did not start on the first attempt.',
  };

  it('keeps the report across close and reopen', () => {
    open().saveRun(run({ id: 'with-report', status: 'failed', finishedAt: 5000, results, report }));
    store!.close();
    store = undefined;

    expect(open().loadRun('with-report')).toEqual(
      run({ id: 'with-report', status: 'failed', finishedAt: 5000, results, report }),
    );
  });

  it('keeps a run without a report free of the property', () => {
    open().saveRun(run({ id: 'no-report', status: 'passed', finishedAt: 5000, results }));

    expect(store!.loadRun('no-report')).not.toHaveProperty('report');
  });

  it('keeps a saved report when the run is saved again without one', () => {
    open().saveRun(run({ id: 'kept', status: 'failed', startedAt: 1000, report }));
    store!.saveRun(run({ id: 'kept', status: 'failed', startedAt: 1000, finishedAt: 5000 }));

    expect(store!.loadRun('kept')?.report).toEqual(report);
    expect(store!.loadRun('kept')?.finishedAt).toBe(5000);
  });

  it('reads a run stored in a database created before report_json existed', () => {
    const path = join(dir, 'legacy-report.sqlite');
    const legacy = new DatabaseSync(path);
    legacy.exec(`
      CREATE TABLE flowcheck_runs (
        id TEXT PRIMARY KEY, owner TEXT, repo TEXT, number INTEGER, head TEXT, status TEXT, reason TEXT,
        flow_count INTEGER, passed_count INTEGER, failed_count INTEGER, started_at INTEGER, finished_at INTEGER,
        trigger TEXT, results_json TEXT
      );
      INSERT INTO flowcheck_runs VALUES ('legacy-run-01', 'acme', 'web', 7, 'abc123', 'passed', NULL, 1, 1, 0, 1000, 500, 'pull_request', NULL);
    `);
    legacy.close();

    store = openFlowcheckStore(path);
    expect(store.loadRun('legacy-run-01')).toEqual({
      id: 'legacy-run-01',
      owner: 'acme',
      repo: 'web',
      number: 7,
      head: 'abc123',
      status: 'passed',
      flowCount: 1,
      passedCount: 1,
      failedCount: 0,
      startedAt: 1000,
      finishedAt: 500,
      trigger: 'pull_request',
    });
  });
});

describe('simulations', () => {
  function simulation(overrides: Partial<FlowcheckRun> = {}): FlowcheckRun {
    return run({ trigger: 'simulation', simulationConfigHash: 'sim-hash', ...overrides });
  }

  it('lists simulation runs for one config hash, newest first, running reservations included', () => {
    open().saveRun(simulation({ id: 'old', startedAt: 1000 }));
    store!.saveRun(simulation({ id: 'new', status: 'passed', startedAt: 4000, finishedAt: 4500 }));
    store!.saveRun(simulation({ id: 'running', startedAt: 5000 }));
    store!.saveRun(simulation({ id: 'other-hash', simulationConfigHash: 'other', startedAt: 9000 }));
    store!.saveRun(run({ id: 'pull-request-run', startedAt: 9500 }));

    expect(store!.listSimulations('acme', 'web', 'sim-hash').map((item) => item.id)).toEqual(['running', 'new', 'old']);
  });

  it('matches owner and repo without case', () => {
    open().saveRun(simulation({ id: 'run-one' }));

    expect(store!.listSimulations('ACME', 'Web', 'sim-hash').map((item) => item.id)).toEqual(['run-one']);
  });

  it('ignores a simulation run that carries no config hash', () => {
    open().saveRun(run({ id: 'unhashed', trigger: 'simulation' }));

    expect(store!.listSimulations('acme', 'web', 'sim-hash')).toEqual([]);
  });

  it('reserves up to the limit and reports the quota as used', () => {
    open();
    const first = store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'a', startedAt: 1 }),
      simulation({ id: 'b', startedAt: 2 }),
    ]);
    const second = store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'c', startedAt: 3 }),
      simulation({ id: 'd', startedAt: 4 }),
      simulation({ id: 'e', startedAt: 5 }),
    ]);

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(store!.listSimulations('acme', 'web', 'sim-hash')).toHaveLength(5);
  });

  it('refuses an over-quota reservation without inserting any of its runs', () => {
    open();
    store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'a', startedAt: 1 }),
      simulation({ id: 'b', startedAt: 2 }),
      simulation({ id: 'c', startedAt: 3 }),
    ]);

    const reserved = store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'd', startedAt: 4 }),
      simulation({ id: 'e', startedAt: 5 }),
      simulation({ id: 'f', startedAt: 6 }),
    ]);

    expect(reserved).toBe(false);
    expect(store!.listSimulations('acme', 'web', 'sim-hash').map((item) => item.id)).toEqual(['c', 'b', 'a']);
    expect(store!.loadRun('d')).toBeUndefined();
    expect(store!.loadRun('e')).toBeUndefined();
    expect(store!.loadRun('f')).toBeUndefined();
  });

  it('keeps the quota per config hash, so other hashes do not count', () => {
    open();
    store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'a', startedAt: 1 }),
      simulation({ id: 'b', startedAt: 2 }),
      simulation({ id: 'c', startedAt: 3 }),
      simulation({ id: 'd', startedAt: 4 }),
      simulation({ id: 'e', startedAt: 5 }),
    ]);

    expect(store!.reserveSimulations('acme', 'web', 'sim-hash', [simulation({ id: 'f', startedAt: 6 })])).toBe(false);
    expect(store!.reserveSimulations('acme', 'web', 'next-hash', [
      simulation({ id: 'g', simulationConfigHash: 'next-hash', startedAt: 7 }),
    ])).toBe(true);
  });

  it('counts reservations made through another connection, so parallel starters cannot exceed the quota', () => {
    open();
    store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'a', startedAt: 1 }),
      simulation({ id: 'b', startedAt: 2 }),
      simulation({ id: 'c', startedAt: 3 }),
      simulation({ id: 'd', startedAt: 4 }),
    ]);

    const second = openFlowcheckStore(join(dir, 'flowcheck.sqlite'));
    try {
      expect(second.reserveSimulations('acme', 'web', 'sim-hash', [
        simulation({ id: 'e', startedAt: 5 }),
        simulation({ id: 'f', startedAt: 6 }),
      ])).toBe(false);
      expect(second.reserveSimulations('acme', 'web', 'sim-hash', [simulation({ id: 'g', startedAt: 7 })])).toBe(true);
    } finally {
      second.close();
    }
    expect(store!.listSimulations('acme', 'web', 'sim-hash')).toHaveLength(5);
  });

  it('keeps the reservation hash when the run is saved again without it', () => {
    open();
    store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'a', startedAt: 1 }),
      simulation({ id: 'b', startedAt: 2 }),
      simulation({ id: 'c', startedAt: 3 }),
      simulation({ id: 'd', startedAt: 4 }),
    ]);

    store!.saveRun(run({ id: 'a', status: 'passed', trigger: 'simulation', startedAt: 1, finishedAt: 2000 }));

    expect(store!.loadRun('a')).toMatchObject({ status: 'passed', simulationConfigHash: 'sim-hash' });
    expect(store!.listSimulations('acme', 'web', 'sim-hash')).toHaveLength(4);
    expect(store!.reserveSimulations('acme', 'web', 'sim-hash', [
      simulation({ id: 'e', startedAt: 5 }),
      simulation({ id: 'f', startedAt: 6 }),
    ])).toBe(false);
    expect(store!.reserveSimulations('acme', 'web', 'sim-hash', [simulation({ id: 'g', startedAt: 7 })])).toBe(true);
  });

  it('refuses more than the limit of runs in one request', () => {
    open();
    const six = Array.from({ length: 6 }, (_, index) => simulation({ id: `run-${index}`, startedAt: index }));

    expect(store!.reserveSimulations('acme', 'web', 'sim-hash', six)).toBe(false);
    expect(store!.listSimulations('acme', 'web', 'sim-hash')).toEqual([]);
  });

  it('refuses runs that are not simulation runs, carry another hash or belong elsewhere', () => {
    open();
    expect(() => store!.reserveSimulations('acme', 'web', 'sim-hash', [run({ id: 'pr-run' })])).toThrow(TypeError);
    expect(() => store!.reserveSimulations('acme', 'web', 'sim-hash', [simulation({ id: 'other', simulationConfigHash: 'other' })])).toThrow(TypeError);
    expect(() => store!.reserveSimulations('acme', 'web', 'sim-hash', [simulation({ id: 'elsewhere', repo: 'api' })])).toThrow(TypeError);
    expect(() => store!.reserveSimulations('acme', 'web', 'sim-hash', [simulation({ id: 'twice' }), simulation({ id: 'twice' })])).toThrow(TypeError);
    expect(() => store!.reserveSimulations('acme', 'web', 'sim-hash', [])).toThrow(RangeError);
    expect(store!.listSimulations('acme', 'web', 'sim-hash')).toEqual([]);
  });
});

describe('recovery', () => {
  it('marks stranded running runs as errors and leaves finished rows alone', () => {
    open();
    store!.saveRun(run({ id: 'stranded', status: 'running', startedAt: 1000 }));
    store!.saveRun(run({ id: 'finished', status: 'passed', startedAt: 900, finishedAt: 950 }));
    store!.saveRun(run({ id: 'failed', status: 'failed', reason: 'flow_failed', startedAt: 800, finishedAt: 850 }));

    expect(store!.recoverRunningRuns(2000)).toBe(1);
    expect(store!.loadRun('stranded')).toMatchObject({ status: 'error', reason: 'worker_restarted', finishedAt: 2000 });
    expect(store!.loadRun('finished')).toEqual(run({ id: 'finished', status: 'passed', startedAt: 900, finishedAt: 950 }));
    expect(store!.loadRun('failed')).toEqual(
      run({ id: 'failed', status: 'failed', reason: 'flow_failed', startedAt: 800, finishedAt: 850 }),
    );
    expect(store!.recoverRunningRuns(3000)).toBe(0);
  });

  it('recovers a simulation reservation so the quota still counts it', () => {
    open();
    store!.reserveSimulations('acme', 'web', 'sim-hash', [
      run({ id: 'reserved', trigger: 'simulation', simulationConfigHash: 'sim-hash', startedAt: 1000 }),
    ]);

    store!.recoverRunningRuns(2000);

    const [reserved] = store!.listSimulations('acme', 'web', 'sim-hash');
    expect(reserved).toMatchObject({ id: 'reserved', status: 'error', reason: 'worker_restarted' });
  });
});

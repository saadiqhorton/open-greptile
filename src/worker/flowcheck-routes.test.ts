import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvidenceStore } from '../flowcheck/evidence.ts';
import { FlowcheckStore } from '../flowcheck/store.ts';
import type { Flow, FlowcheckRun } from '../flowcheck/types.ts';
import {
  approvalsHandler, approveHandler, artifactHandler, listCandidatesHandler, listRunsHandler, manualRunHandler, revokeHandler, runHandler,
  flowcheckRouteFor, sandboxBuildHandler, sandboxStatusHandler, type FlowcheckRoutesDeps,
} from './flowcheck-routes.ts';

const HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const HEAD = 'c'.repeat(40);
const BASE = 'd'.repeat(40);
const RUN_ID = 'run-20260101';

let root: string;
let deps: FlowcheckRoutesDeps;
let drafts: Map<string, string>;
let startRun: ReturnType<typeof vi.fn>;

function makeRun(overrides: Partial<FlowcheckRun>): FlowcheckRun {
  return {
    id: RUN_ID,
    owner: 'acme',
    repo: 'widgets',
    number: 7,
    head: HEAD,
    status: 'passed',
    flowCount: 2,
    passedCount: 2,
    failedCount: 0,
    startedAt: 1000,
    trigger: 'pull_request',
    ...overrides,
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'flowcheck-routes-'));
  drafts = new Map([['acme/widgets/billing-upgrade', HASH]]);
  startRun = vi.fn(async () => 'run-manual-1');
  deps = {
    store: new FlowcheckStore(new DatabaseSync(':memory:')),
    evidence: new EvidenceStore(root),
    startRun: startRun as FlowcheckRoutesDeps['startRun'],
    startOnDemandRun: vi.fn(async () => 'run-on-demand-1') as FlowcheckRoutesDeps['startOnDemandRun'],
    findDraftHash: async (owner, repo, flowId) => drafts.get(`${owner}/${repo}/${flowId}`),
    sandbox: {
      status: async () => ({ docker: { available: true, version: '29.0.0' }, image: { name: 'open-greptile-flowcheck:local', state: 'missing' } }),
      startBuild: () => true,
    },
  };
});

afterEach(async () => {
  deps.store.close();
  await rm(root, { recursive: true, force: true });
});

describe('listRunsHandler', () => {
  it('returns the runs for a repository, newest first, with an optional number filter', async () => {
    deps.store.saveRun(makeRun({ id: 'run-old-0001', startedAt: 1000 }));
    deps.store.saveRun(makeRun({ id: 'run-new-0002', startedAt: 2000 }));
    deps.store.saveRun(makeRun({ id: 'run-other-03', number: 8, startedAt: 3000 }));

    const all = await listRunsHandler(deps, { owner: 'acme', repo: 'widgets' });
    expect(all.status).toBe(200);
    const runs = (all.body as { runs: FlowcheckRun[] }).runs;
    expect(runs.map((run) => run.id)).toEqual(['run-other-03', 'run-new-0002', 'run-old-0001']);
    expect(runs[1]).toMatchObject({ owner: 'acme', repo: 'widgets', number: 7, status: 'passed', flowCount: 2, trigger: 'pull_request' });

    const filtered = await listRunsHandler(deps, { owner: 'acme', repo: 'widgets', number: '7', limit: '1' });
    expect(filtered.status).toBe(200);
    expect((filtered.body as { runs: FlowcheckRun[] }).runs.map((run) => run.id)).toEqual(['run-new-0002']);
  });

  it('rejects a missing owner with invalid_request and does not echo the input', async () => {
    const result = await listRunsHandler(deps, { repo: 'widgets' });
    expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
  });

  it('rejects a limit out of range', async () => {
    for (const limit of ['0', '101', '-1', 'abc', '1.5']) {
      const result = await listRunsHandler(deps, { owner: 'acme', repo: 'widgets', limit });
      expect(result.status).toBe(400);
      expect(result.body).toEqual({ error: 'invalid_request' });
    }
  });

  it('rejects a number that is not a positive integer', async () => {
    const result = await listRunsHandler(deps, { owner: 'acme', repo: 'widgets', number: '0' });
    expect(result.status).toBe(400);
  });
});

describe('runHandler', () => {
  it('returns the run and its artifacts', async () => {
    deps.store.saveRun(makeRun({}));
    await deps.evidence.saveArtifact(RUN_ID, 'billing-1-screen.png', new Uint8Array([1, 2, 3]));

    const result = await runHandler(deps, RUN_ID);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      run: { id: RUN_ID, status: 'passed' },
      artifacts: [{ name: 'billing-1-screen.png', bytes: 3, contentType: 'image/png' }],
    });
  });

  it('returns 404 when the run does not exist', async () => {
    const result = await runHandler(deps, 'run-missing-1');
    expect(result).toEqual({ status: 404, body: { error: 'run_not_found' } });
  });
});

describe('artifactHandler', () => {
  it('returns the absolute file path and content type', async () => {
    await deps.evidence.saveArtifact(RUN_ID, 'billing-1-video.webm', new Uint8Array([9]));

    const result = await artifactHandler(deps, RUN_ID, 'billing-1-video.webm');
    expect(result.status).toBe(200);
    const body = result.body as { file: string; contentType: string };
    expect(body.file).toBe(join(root, RUN_ID, 'billing-1-video.webm'));
    expect(body.file.startsWith('/')).toBe(true);
    expect(body.contentType).toBe('video/webm');
  });

  it('returns 404 for a traversal name', async () => {
    await deps.evidence.saveArtifact(RUN_ID, 'secret.txt', new Uint8Array([1]));
    for (const name of ['..', '../secret.txt', '..%2Fsecret.txt', 'a/../secret.txt']) {
      const result = await artifactHandler(deps, RUN_ID, name);
      expect(result).toEqual({ status: 404, body: { error: 'artifact_not_found' } });
    }
  });

  it('returns 404 for a missing artifact', async () => {
    const result = await artifactHandler(deps, RUN_ID, 'missing.png');
    expect(result).toEqual({ status: 404, body: { error: 'artifact_not_found' } });
  });

  it('serves evidence through day 30, then reports expiry without deleting the result', async () => {
    const finishedAt = 1_000;
    const day30 = finishedAt + 30 * 24 * 60 * 60 * 1_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(day30);
    try {
      deps.store.saveRun(makeRun({ finishedAt }));
      await deps.evidence.saveArtifact(RUN_ID, 'journey.webm', new Uint8Array([9]));
      expect((await artifactHandler(deps, RUN_ID, 'journey.webm')).status).toBe(200);
      clock.mockReturnValue(day30 + 1);
      expect(await artifactHandler(deps, RUN_ID, 'journey.webm')).toEqual({
        status: 410, body: { error: 'artifact_expired' },
      });
      expect(deps.store.loadRun(RUN_ID)).toMatchObject({ status: 'passed', finishedAt });
      deps.store.saveRun(makeRun({ status: 'running', finishedAt }));
      expect((await artifactHandler(deps, RUN_ID, 'journey.webm')).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });
});

describe('approveHandler', () => {
  const body = { owner: 'acme', repo: 'widgets', flowId: 'billing-upgrade', contentHash: HASH };

  it('stores an approval when the hash matches the current draft', async () => {
    const before = Date.now();
    const result = await approveHandler(deps, body, 'reviewer');
    expect(result.status).toBe(200);
    const approval = (result.body as { approval: { approvedAt: number; approvedBy: string; flowId: string; contentHash: string } }).approval;
    expect(approval).toMatchObject({ owner: 'acme', repo: 'widgets', flowId: 'billing-upgrade', contentHash: HASH, approvedBy: 'reviewer' });
    expect(approval.approvedAt).toBeGreaterThanOrEqual(before);
    expect(deps.store.isApproved('acme', 'widgets', 'billing-upgrade', HASH)).toBe(true);
  });

  it('rejects a malformed hash with invalid_request', async () => {
    for (const contentHash of ['a'.repeat(63), 'z'.repeat(64), 42]) {
      const result = await approveHandler(deps, { ...body, contentHash }, 'reviewer');
      expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
    }
    expect(deps.store.listApprovals('acme', 'widgets')).toEqual([]);
  });

  it('rejects a bad flowId with invalid_request', async () => {
    const result = await approveHandler(deps, { ...body, flowId: '../etc' }, 'reviewer');
    expect(result.status).toBe(400);
  });

  it('returns 409 and stores nothing when the hash does not match the draft', async () => {
    const result = await approveHandler(deps, { ...body, contentHash: OTHER_HASH }, 'reviewer');
    expect(result).toEqual({ status: 409, body: { error: 'draft_mismatch' } });
    expect(deps.store.listApprovals('acme', 'widgets')).toEqual([]);
  });

  it('returns 409 when there is no draft with that id', async () => {
    const result = await approveHandler(deps, { ...body, flowId: 'missing-flow' }, 'reviewer');
    expect(result.status).toBe(409);
  });
});

describe('revokeHandler', () => {
  it('removes an approval', async () => {
    deps.store.approveFlow({ owner: 'acme', repo: 'widgets', flowId: 'billing-upgrade', contentHash: HASH, approvedBy: 'reviewer', approvedAt: 1 });
    const result = await revokeHandler(deps, { owner: 'acme', repo: 'widgets', flowId: 'billing-upgrade' });
    expect(result).toEqual({ status: 200, body: { ok: true } });
    expect(deps.store.getApproval('acme', 'widgets', 'billing-upgrade')).toBeUndefined();
  });

  it('rejects a missing owner with invalid_request', async () => {
    const result = await revokeHandler(deps, { repo: 'widgets', flowId: 'billing-upgrade' });
    expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
  });
});

describe('manualRunHandler', () => {
  const body = { owner: 'acme', repo: 'widgets', number: 7, head: HEAD };

  it('starts a manual run and returns 202 with the runId', async () => {
    const result = await manualRunHandler(deps, body);
    expect(result).toEqual({ status: 202, body: { runId: 'run-manual-1' } });
    expect(startRun).toHaveBeenCalledWith({ owner: 'acme', repo: 'widgets', number: 7, head: HEAD, trigger: 'manual' });
  });

  it('rejects a bad head sha without starting a run', async () => {
    for (const head of ['C'.repeat(40), 'c'.repeat(39), 'g'.repeat(40), undefined]) {
      const result = await manualRunHandler(deps, { ...body, head });
      expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
    }
    expect(startRun).not.toHaveBeenCalled();
  });

  it('rejects a number that is not a positive integer', async () => {
    for (const number of [0, -3, 1.5, '7']) {
      const result = await manualRunHandler(deps, { ...body, number });
      expect(result.status).toBe(400);
    }
    expect(startRun).not.toHaveBeenCalled();
  });
});

describe('approvalsHandler', () => {
  it('lists the approvals of a repository', async () => {
    deps.store.approveFlow({ owner: 'acme', repo: 'widgets', flowId: 'billing-upgrade', contentHash: HASH, approvedBy: 'reviewer', approvedAt: 5 });
    const result = await approvalsHandler(deps, { owner: 'acme', repo: 'widgets' });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      approvals: [{ owner: 'acme', repo: 'widgets', flowId: 'billing-upgrade', contentHash: HASH, approvedBy: 'reviewer', approvedAt: 5 }],
    });
  });

  it('rejects a missing repo with invalid_request', async () => {
    const result = await approvalsHandler(deps, { owner: 'acme' });
    expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
  });
});

describe('listCandidatesHandler', () => {
  const flow: Flow = {
    id: 'billing-pro',
    title: 'Billing pro',
    persona: 'Workspace owner',
    mode: 'browser',
    preconditions: [],
    surfaces: ['src/billing/**'],
    steps: [{ kind: 'goto', path: '/billing' }],
  };

  it('returns the candidates of a repository with hash, PR context and flow', async () => {
    deps.store.saveCandidates('acme', 'widgets', 7, HEAD, [{ flow, hash: HASH }], 4000);
    deps.store.saveCandidates('acme', 'other', 1, HEAD, [{ flow, hash: OTHER_HASH }], 5000);

    const result = await listCandidatesHandler(deps, { owner: 'acme', repo: 'widgets' });
    expect(result).toEqual({
      status: 200,
      body: {
        candidates: [{ flowId: 'billing-pro', title: 'Billing pro', contentHash: HASH, prNumber: 7, head: HEAD, seenAt: 4000, flow }],
      },
    });
  });

  it('returns an empty list when the repository has no candidates', async () => {
    const result = await listCandidatesHandler(deps, { owner: 'acme', repo: 'widgets' });
    expect(result).toEqual({ status: 200, body: { candidates: [] } });
  });

  it('rejects a missing or malformed owner or repo with invalid_request', async () => {
    for (const query of [{ repo: 'widgets' }, { owner: 'acme' }, { owner: '../acme', repo: 'widgets' }, { owner: 'acme', repo: '..' }]) {
      const result = await listCandidatesHandler(deps, query);
      expect(result).toEqual({ status: 400, body: { error: 'invalid_request' } });
    }
  });

  it('lets an approval succeed for a candidate hash when findDraftHash reads the candidates', async () => {
    deps.store.saveCandidates('acme', 'widgets', 7, HEAD, [{ flow, hash: HASH }], 4000);
    deps.findDraftHash = async (owner, repo, flowId) => deps.store.findCandidateHash(owner, repo, flowId);

    const approved = await approveHandler(deps, { owner: 'acme', repo: 'widgets', flowId: 'billing-pro', contentHash: HASH }, 'reviewer');
    expect(approved.status).toBe(200);
    expect(deps.store.isApproved('acme', 'widgets', 'billing-pro', HASH)).toBe(true);

    const unknown = await approveHandler(deps, { owner: 'acme', repo: 'widgets', flowId: 'unknown-flow', contentHash: HASH }, 'reviewer');
    expect(unknown.status).toBe(409);
  });
});

describe('sandbox handlers', () => {
  it('returns the sandbox status as the worker reports it', async () => {
    expect(await sandboxStatusHandler(deps)).toEqual({
      status: 200,
      body: { docker: { available: true, version: '29.0.0' }, image: { name: 'open-greptile-flowcheck:local', state: 'missing' } },
    });
  });

  it('answers 202 when a build starts and 409 when this worker cannot build', () => {
    expect(sandboxBuildHandler(deps)).toEqual({ status: 202, body: { state: 'building' } });
    deps.sandbox.startBuild = () => false;
    expect(sandboxBuildHandler(deps)).toEqual({ status: 409, body: { error: 'build_unavailable' } });
  });
});

describe('flowcheckRouteFor', () => {
  it('maps each route of the table', () => {
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs')).toEqual({ handler: 'listRunsHandler', params: {} });
    expect(flowcheckRouteFor('POST', '/api/flowcheck/runs')).toEqual({ handler: 'manualRunHandler', params: {} });
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run-20260101')).toEqual({ handler: 'runHandler', params: { id: 'run-20260101' } });
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run-20260101/artifacts/billing-1-screen.png')).toEqual({
      handler: 'artifactHandler',
      params: { id: 'run-20260101', name: 'billing-1-screen.png' },
    });
    expect(flowcheckRouteFor('POST', '/api/flowcheck/flows/approve')).toEqual({ handler: 'approveHandler', params: {} });
    expect(flowcheckRouteFor('POST', '/api/flowcheck/flows/revoke')).toEqual({ handler: 'revokeHandler', params: {} });
    expect(flowcheckRouteFor('GET', '/api/flowcheck/approvals')).toEqual({ handler: 'approvalsHandler', params: {} });
    expect(flowcheckRouteFor('GET', '/api/flowcheck/candidates')).toEqual({ handler: 'listCandidatesHandler', params: {} });
    expect(flowcheckRouteFor('GET', '/api/flowcheck/sandbox')).toEqual({ handler: 'sandboxStatusHandler', params: {} });
    expect(flowcheckRouteFor('POST', '/api/flowcheck/sandbox/build')).toEqual({ handler: 'sandboxBuildHandler', params: {} });
  });

  it('decodes percent-encoded params', () => {
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run%2D1/artifacts/a%20b.png')?.params).toEqual({ id: 'run-1', name: 'a b.png' });
  });

  it('does not match a wrong method', () => {
    expect(flowcheckRouteFor('DELETE', '/api/flowcheck/runs')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/flows/approve')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run-1/artifacts/a.png')).toBeDefined();
    expect(flowcheckRouteFor('POST', '/api/flowcheck/runs/run-1')).toBeUndefined();
  });

  it('does not match a missing segment, an extra segment or a trailing slash', () => {
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs//artifacts/a.png')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run-1/artifacts/')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run-1/artifacts')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run-1/extra')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/run-1/')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck/approvals/')).toBeUndefined();
    expect(flowcheckRouteFor('POST', '/api/flowcheck/flows/approve/extra')).toBeUndefined();
    expect(flowcheckRouteFor('GET', '/api/flowcheck')).toBeUndefined();
  });

  it('returns undefined for a malformed percent-encoding', () => {
    expect(flowcheckRouteFor('GET', '/api/flowcheck/runs/%E0%A4%A')).toBeUndefined();
  });
});

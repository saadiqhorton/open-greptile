import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EvidenceStore } from './evidence.ts';
import { isEvidenceExpired, purgeExpiredEvidence } from './retention.ts';
import { openFlowcheckStore, type FlowcheckStore } from './store.ts';
import type { FlowcheckRun } from './types.ts';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 25);

let dir: string;
let store: FlowcheckStore;
let evidence: EvidenceStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'flowcheck-retention-'));
  store = openFlowcheckStore(join(dir, 'flowcheck.sqlite'));
  evidence = new EvidenceStore(join(dir, 'evidence'));
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function finishedRun(id: string, finishedAt: number, overrides: Partial<FlowcheckRun> = {}): FlowcheckRun {
  return {
    id,
    owner: 'acme',
    repo: 'web',
    number: 7,
    head: 'abc123',
    status: 'passed',
    flowCount: 1,
    passedCount: 1,
    failedCount: 0,
    startedAt: finishedAt - 1000,
    finishedAt,
    trigger: 'pull_request',
    ...overrides,
  };
}

async function saveEvidence(runId: string): Promise<void> {
  await evidence.saveArtifact(runId, 'flow-1.png', new Uint8Array([1, 2, 3]));
}

async function hasEvidence(runId: string): Promise<boolean> {
  return (await evidence.listArtifacts(runId)).length > 0;
}

class FailingEvidence extends EvidenceStore {
  override async removeRun(runId: string): Promise<void> {
    if (runId === 'run-bad-0001') throw new Error('disk busy');
    return super.removeRun(runId);
  }
}

describe('purgeExpiredEvidence', () => {
  it('deletes the evidence of a run finished more than 30 days ago and keeps its record', async () => {
    const old = finishedRun('run-old-0001', NOW - 31 * DAY);
    store.saveRun(old);
    await saveEvidence(old.id);

    expect(await purgeExpiredEvidence({ store, evidence, now: () => NOW })).toEqual({ removed: 1, failed: 0 });
    expect(await hasEvidence(old.id)).toBe(false);
    expect(store.loadRun(old.id)).toEqual(old);
  });

  it('keeps evidence of recent runs, of a run finished exactly 30 days ago, and of running runs', async () => {
    const recent = finishedRun('run-new-0001', NOW - 2 * DAY);
    const edge = finishedRun('run-edge-0001', NOW - 30 * DAY);
    const running = finishedRun('run-run-0001', NOW - 40 * DAY, { status: 'running', finishedAt: undefined });
    for (const run of [recent, edge, running]) {
      store.saveRun(run);
      await saveEvidence(run.id);
    }

    expect(await purgeExpiredEvidence({ store, evidence, now: () => NOW })).toEqual({ removed: 0, failed: 0 });
    expect(await hasEvidence(recent.id)).toBe(true);
    expect(await hasEvidence(edge.id)).toBe(true);
    expect(await hasEvidence(running.id)).toBe(true);
  });

  it('removes nothing the second time it runs', async () => {
    const old = finishedRun('run-old-0002', NOW - 45 * DAY);
    store.saveRun(old);
    await saveEvidence(old.id);

    expect(await purgeExpiredEvidence({ store, evidence, now: () => NOW })).toEqual({ removed: 1, failed: 0 });
    expect(await purgeExpiredEvidence({ store, evidence, now: () => NOW })).toEqual({ removed: 0, failed: 0 });
  });

  it('continues past a failed deletion, counts it, and retries it on the next sweep', async () => {
    const bad = finishedRun('run-bad-0001', NOW - 40 * DAY);
    const good = finishedRun('run-good-0001', NOW - 40 * DAY);
    store.saveRun(bad);
    store.saveRun(good);
    await saveEvidence(bad.id);
    await saveEvidence(good.id);

    const failing = new FailingEvidence(join(dir, 'evidence'));
    expect(await purgeExpiredEvidence({ store, evidence: failing, now: () => NOW })).toEqual({ removed: 1, failed: 1 });
    expect(await hasEvidence(good.id)).toBe(false);
    expect(await hasEvidence(bad.id)).toBe(true);

    expect(await purgeExpiredEvidence({ store, evidence, now: () => NOW })).toEqual({ removed: 1, failed: 0 });
    expect(await hasEvidence(bad.id)).toBe(false);
  });

  it('uses the given number of days instead of 30', async () => {
    const tenDaysOld = finishedRun('run-ten-0001', NOW - 10 * DAY);
    store.saveRun(tenDaysOld);
    await saveEvidence(tenDaysOld.id);

    expect(await purgeExpiredEvidence({ store, evidence, now: () => NOW })).toEqual({ removed: 0, failed: 0 });
    expect(await purgeExpiredEvidence({ store, evidence, now: () => NOW, days: 7 })).toEqual({ removed: 1, failed: 0 });
    expect(await hasEvidence(tenDaysOld.id)).toBe(false);
  });
});

describe('isEvidenceExpired', () => {
  it('is true for a finished run older than 30 days', () => {
    expect(isEvidenceExpired(finishedRun('run-old-0003', NOW - 31 * DAY), NOW)).toBe(true);
  });

  it('is false at exactly 30 days and for a recent run', () => {
    expect(isEvidenceExpired(finishedRun('run-edge-0002', NOW - 30 * DAY), NOW)).toBe(false);
    expect(isEvidenceExpired(finishedRun('run-new-0002', NOW - DAY), NOW)).toBe(false);
  });

  it('is false for a run that is still running or has no finish time', () => {
    expect(isEvidenceExpired(finishedRun('run-run-0002', NOW - 60 * DAY, { status: 'running', finishedAt: undefined }), NOW)).toBe(false);
    expect(isEvidenceExpired(finishedRun('run-nof-0001', NOW - 60 * DAY, { finishedAt: undefined }), NOW)).toBe(false);
  });

  it('honours a custom number of days', () => {
    const run = finishedRun('run-ten-0002', NOW - 10 * DAY);
    expect(isEvidenceExpired(run, NOW, 7)).toBe(true);
    expect(isEvidenceExpired(run, NOW, 30)).toBe(false);
  });
});

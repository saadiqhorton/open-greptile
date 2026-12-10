import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// timings.ts persists through store.ts, which opens its database from the worker config at import.
const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join: joinPath } = await import('node:path');
  state.dataDir = mkdtempSync(joinPath(tmpdir(), 'timings-'));
  return { dataDir: state.dataDir };
});

const { percentile, recordReviewTimings, slowReviewMs, stageSum, stageTimer, summarizeTimings, timingStats } = await import('./timings.ts');
const { DatabaseSync } = await import('node:sqlite');

afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

const job = {
  id: 'job-1', generation: 1, owner: 'acme', repo: 'app', number: 7, head: 'a'.repeat(40),
  installationId: 1, status: 'running', createdAt: 0,
};

describe('stage timings (P2-01)', () => {
  it('reports nearest-rank percentiles, so every number is a measured sample', () => {
    const samples = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(samples, 0.5)).toBe(50);
    expect(percentile(samples, 0.95)).toBe(100);
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([], 0.5)).toBeUndefined();
    // The input is not reordered in place.
    expect(samples[0]).toBe(10);
  });

  it('summarises each stage and the total, and counts reviews over the budget', () => {
    const summary = summarizeTimings([
      { fetch: 1_000, index: 2_000, model: 30_000, publish: 1_000 },
      { fetch: 3_000, index: 4_000, model: 50_000, publish: 3_000 },
      { fetch: 5_000, index: 6_000, model: 200_000, publish: 5_000 },
      { fetch: 7_000 },
    ]);
    expect(summary.reviews).toBe(4);
    expect(summary.stages.fetch).toEqual({ p50: 3_000, p95: 7_000 });
    expect(summary.stages.model).toEqual({ p50: 50_000, p95: 200_000 });
    // A stage only one review reported still gets a percentile.
    expect(summary.stages.publish).toEqual({ p50: 3_000, p95: 5_000 });
    expect(summary.stages.total).toEqual({ p50: 34_000, p95: 216_000 });
    expect(summary.slowReviews).toBe(1);
  });

  it('does not double-count the engine stages in the publish stage or the total', () => {
    // A controllable clock, so the boundary reset is tested exactly.
    let clock = 0;
    const timer = stageTimer(() => clock);
    clock = 100;
    timer.lap('fetch');                 // fetch = 100
    clock = 150;
    timer.record('index', 50);          // the engine reported it, so the mark did not move
    clock = 350;
    timer.record('model', 200);
    clock = 380;
    timer.mark();                       // the boundary is reset before publication
    clock = 390;
    timer.lap('publish');               // publish = 10, not 290
    timer.timings.total = timer.elapsed();
    expect(timer.timings).toEqual({ fetch: 100, index: 50, model: 200, publish: 10, total: 390 });
    // A row without a wall clock falls back to the stage sum; one with it wins.
    expect(stageSum(timer.timings)).toBe(360);
    expect(summarizeTimings([{ fetch: 100, publish: 10, total: 390 }]).stages.total).toEqual({ p50: 390, p95: 390 });
    expect(summarizeTimings([{ fetch: 100, publish: 10 }]).stages.total).toEqual({ p50: 110, p95: 110 });
  });

  it('records a review and warns past three minutes without any source in the line', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    recordReviewTimings(job, { fetch: 4_000, index: 2_000, model: 120_000, publish: 2_000 });
    expect(warn).not.toHaveBeenCalled();

    recordReviewTimings({ ...job, id: 'job-2' }, { fetch: 9_000, index: 30_000, model: 150_000, publish: 4_000 });
    expect(warn).toHaveBeenCalledOnce();
    const line = String(warn.mock.calls[0][0]);
    expect(line).toContain('acme/app#7');
    expect(line).toContain('193s');
    expect(line).toContain(String(slowReviewMs / 1000));
    expect(line).not.toContain('src/');

    const stats = timingStats();
    expect(stats.reviews).toBe(2);
    expect(stats.slowReviews).toBe(1);
    expect(stats.stages.total?.p95).toBe(193_000);
    warn.mockRestore();
  });

  it('keeps timings on the worker with no diff, path or finding', () => {
    const db = new DatabaseSync(join(state.dataDir, 'worker.sqlite'));
    const rows = db.prepare('SELECT * FROM timings').all();
    db.close();
    expect(rows).toHaveLength(2);
    const stored = JSON.stringify(rows);
    expect(stored).not.toMatch(/diff --git|findings|src\//);
    expect(JSON.parse(String(rows[0].stages))).toEqual({ fetch: 4_000, index: 2_000, model: 120_000, publish: 2_000, total: 128_000 });
  });
});

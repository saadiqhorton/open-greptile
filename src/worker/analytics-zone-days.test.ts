import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { analyticsReport } from './analytics.ts';
import type { Job } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const now = new Date('2026-12-30T12:00:00Z');
const review = { findings: [{ path: 'src/a.ts', line: 1, side: 'RIGHT' as const, severity: 'P1' as const, title: 'Bug', body: 'A bug.' }], outsideDiff: [] };
const load = () => review;

function job(id: string, number: number, createdAt: string): Job {
  return {
    id, generation: 1, owner: 'acme', repo: 'app', number, status: 'completed', pullState: 'open', createdAt: Date.parse(createdAt),
    head: 'f'.repeat(40), installationId: 1, title: `PR ${number}`, author: 'ada',
  } as Job;
}

beforeAll(() => { state.dataDir = mkdtempSync(join(tmpdir(), 'og-zone-days-')); });
afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

describe('analytics time zone days (STAT-11)', () => {
  // 2026-11-30T16:00Z is 01:00 on December 1 in Tokyo; 2026-12-01T16:00Z is 01:00 on December 2.
  const early = job('early', 1, '2026-11-30T16:00:00Z');
  const late = job('late', 2, '2026-12-01T16:00:00Z');

  it('STAT-11 counts a review on the local day it was created in the requested zone', () => {
    const report = analyticsReport([early, late], { startTime: '2026-12-01T00:00:00+09:00', endTime: '2026-12-01T23:00:00+09:00', timeZone: 'Asia/Tokyo' }, now, load);
    expect(report.from).toBe('2026-12-01');
    expect(report.to).toBe('2026-12-01');
    expect(report.summary.reviews).toBe(1);
    expect(report.days).toEqual([{ date: '2026-12-01', reviews: 1, findings: { P0: 0, P1: 1, P2: 0 } }]);
    expect(report.findings.map((finding) => finding.number)).toEqual([1]);
  });

  it('STAT-11 leaves out a review that falls on the next local day', () => {
    const report = analyticsReport([early, late], { startTime: '2026-12-01T00:00:00+09:00', endTime: '2026-12-02T23:00:00+09:00', timeZone: 'Asia/Tokyo' }, now, load);
    expect(report.days.map((day) => [day.date, day.reviews])).toEqual([['2026-12-01', 1], ['2026-12-02', 1]]);
  });

  it('STAT-11 keeps UTC days when no time zone is given', () => {
    const report = analyticsReport([early, late], { from: '2026-11-30', to: '2026-12-01' }, now, load);
    expect(report.days.map((day) => [day.date, day.reviews])).toEqual([['2026-11-30', 1], ['2026-12-01', 1]]);
  });

  it('STAT-11 ends a default range on the local today in the requested zone', () => {
    // 20:00 UTC on December 30 is already December 31 in Tokyo.
    const evening = new Date('2026-12-30T20:00:00Z');
    expect(analyticsReport([], { timeZone: 'Asia/Tokyo' }, evening, load).to).toBe('2026-12-31');
    expect(analyticsReport([], {}, evening, load).to).toBe('2026-12-30');
  });

  it('STAT-11 starts an all-time range on the earliest review local day', () => {
    // 2026-11-30T16:00Z is December 1 in Tokyo, and 2026-11-30T16:00Z is November 30 in Los Angeles.
    const report = analyticsReport([early], { all: 'true', timeZone: 'Asia/Tokyo' }, now, load);
    expect(report.from).toBe('2026-12-01');
    expect(report.summary.reviews).toBe(1);
    expect(analyticsReport([early], { all: 'true', timeZone: 'America/Los_Angeles' }, now, load).from).toBe('2026-11-30');
  });
});

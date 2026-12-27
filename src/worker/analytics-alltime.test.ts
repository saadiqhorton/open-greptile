import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { analyticsReport } from './analytics.ts';
import { saveReview } from './store.ts';
import type { Job, StoredReview } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const at = (date: string) => Date.parse(`${date}T10:00:00Z`);
const now = new Date('2026-06-30T12:00:00Z');

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'owner' | 'repo' | 'number' | 'createdAt'>): Job {
  return { generation: 1, head: 'f'.repeat(40), installationId: 1, status: 'completed', ...overrides } as Job;
}

function review(title: string): StoredReview {
  const finding = { path: 'src/app.ts', line: 3, side: 'RIGHT', severity: 'P1', title, body: 'body' };
  return { summary: 'summary', verdict: 'findings', confidence: 3, findings: [finding], outsideDiff: [], filesReviewed: 1 } as unknown as StoredReview;
}

// `old` is 166 days before `now`, well outside the 30-day default; `recent` is inside it.
const jobs: Job[] = [
  job({ id: 'old1', owner: 'acme', repo: 'app', number: 3, author: 'carol', createdAt: at('2026-01-15') }),
  job({ id: 'recent1', owner: 'acme', repo: 'app', number: 9, author: 'bob', createdAt: at('2026-06-20') }),
];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-analytics-alltime-'));
  saveReview('old1:1', review('Old race condition'));
  saveReview('recent1:1', review('Recent null check'));
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('STAT-9 all time preset', () => {
  it('keeps the 30-day default when no range or all-time value is sent', () => {
    const report = analyticsReport(jobs, {}, now);
    expect(report.from).toBe('2026-06-01');
    expect(report.summary).toMatchObject({ pullRequests: 1, reviews: 1, findings: 1 });
    expect(report.findings.map((item) => item.title)).toEqual(['Recent null check']);
  });

  it('starts an all-time range at the earliest job, older than 30 days', () => {
    const report = analyticsReport(jobs, { all: 'true' }, now);
    expect(report.from).toBe('2026-01-15');
    expect(report.to).toBe('2026-06-30');
    expect(report.days[0].date).toBe('2026-01-15');
    expect(report.days[report.days.length - 1].date).toBe('2026-06-30');
    expect(report.summary).toMatchObject({ pullRequests: 2, reviews: 2, findings: 2 });
    expect(report.findings.map((item) => item.title)).toContain('Old race condition');
  });

  it('lets an explicit from override the all-time start', () => {
    const report = analyticsReport(jobs, { all: 'true', from: '2026-06-01' }, now);
    expect(report.from).toBe('2026-06-01');
    expect(report.summary).toMatchObject({ reviews: 1, findings: 1 });
  });

  it('collapses to the end day when there are no jobs', () => {
    const report = analyticsReport([], { all: 'true' }, now);
    expect(report).toMatchObject({ from: '2026-06-30', to: '2026-06-30' });
  });

  it('rejects an unknown all value', () => {
    expect(() => analyticsReport(jobs, { all: 'yes' }, now)).toThrow();
  });
});

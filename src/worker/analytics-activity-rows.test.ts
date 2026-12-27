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

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'owner' | 'repo' | 'number' | 'createdAt'>): Job {
  return { generation: 1, head: 'f'.repeat(40), installationId: 1, status: 'completed', ...overrides } as Job;
}

function review(findings: Array<{ path: string; line: number; side: 'RIGHT'; severity: 'P0' | 'P1' | 'P2'; title: string; body: string }>): StoredReview {
  return { summary: 'summary', verdict: 'findings', confidence: 3, findings, outsideDiff: [], filesReviewed: 1 } as unknown as StoredReview;
}

const finding = (severity: 'P0' | 'P1' | 'P2', title: string, category?: string) => ({
  path: 'src/app.ts', line: 3, side: 'RIGHT' as const, severity, title, body: 'body', ...(category ? { category } : {}),
});

// acme/app #7 is merged and reviewed twice; acme/app #8 is open; acme/tools #2 is closed with no findings.
const jobs: Job[] = [
  job({ id: 'a1', owner: 'acme', repo: 'app', number: 7, pullState: 'merged', author: 'alice', title: 'Ship it', createdAt: at('2026-06-02') }),
  job({ id: 'b1', owner: 'acme', repo: 'app', number: 8, pullState: 'open', author: 'bob', title: 'Fix retries', createdAt: at('2026-06-03') }),
  job({ id: 'c1', owner: 'acme', repo: 'tools', number: 2, pullState: 'closed', author: 'alice', createdAt: at('2026-06-03') }),
  job({ id: 'd1', owner: 'acme', repo: 'app', number: 7, pullState: 'merged', author: 'alice', title: 'Ship it', createdAt: at('2026-06-03') }),
  job({ id: 'e1', owner: 'acme', repo: 'app', number: 9, pullState: 'merged', author: 'carol', createdAt: at('2026-05-20') }),
];

const range = { from: '2026-06-01', to: '2026-06-03' };

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-analytics-activity-'));
  saveReview('a1:1', review([finding('P0', 'Token leaks into logs', 'security'), finding('P1', 'Null value')]));
  saveReview('b1:1', review([finding('P1', 'Retry double charges')]));
  saveReview('c1:1', review([]));
  saveReview('d1:1', review([]));
  saveReview('e1:1', review([finding('P2', 'Old nit')]));
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('analytics activity rows', () => {
  it('STAT-20 Total PRs counts reviewed pull requests merged in the selected period', () => {
    const report = analyticsReport(jobs, range, new Date('2026-06-03T12:00:00Z'));
    expect(report.activity.mergedPullRequests).toBe(1);
    expect(analyticsReport(jobs, { from: '2026-05-01', to: '2026-05-31' }).activity.mergedPullRequests).toBe(1);
    expect(analyticsReport(jobs, { from: '2026-04-01', to: '2026-04-30' }).activity.mergedPullRequests).toBe(0);
  });

  it('STAT-17 PRs reviewed per day counts distinct pull requests and one comment count per pull request', () => {
    const { days } = analyticsReport(jobs, range).activity;
    expect(days.map((day) => day.date)).toEqual(['2026-06-01', '2026-06-02', '2026-06-03']);
    expect(days[0]).toEqual({ date: '2026-06-01', pullRequests: 0, reviews: 0, comments: [] });
    expect(days[1]).toEqual({ date: '2026-06-02', pullRequests: 1, reviews: 1, comments: [2] });
    expect(days[2]).toEqual({ date: '2026-06-03', pullRequests: 3, reviews: 3, comments: [1, 0, 0] });
  });

  it('STAT-17 PRs with most comments ranks each pull request across its reviews in the period', () => {
    const { pullRequests } = analyticsReport(jobs, range).activity;
    expect(pullRequests).toEqual([
      { repository: 'acme/app', number: 7, title: 'Ship it', reviews: 2, comments: 2 },
      { repository: 'acme/app', number: 8, title: 'Fix retries', reviews: 1, comments: 1 },
      { repository: 'acme/tools', number: 2, title: '', reviews: 1, comments: 0 },
    ]);
  });

  it('STAT-3 repositories with most bugs rank by findings in the period', () => {
    const { repositories } = analyticsReport(jobs, range);
    expect(repositories[0]).toEqual({ repository: 'acme/app', reviews: 3, findings: 3 });
    expect(repositories.map((row) => row.repository)).toEqual(['acme/app', 'acme/tools']);
  });

  it('STAT-16 stat cards count all bugs, security issues and each severity in the period', () => {
    const { bugs } = analyticsReport(jobs, range);
    expect(bugs).toHaveLength(3);
    expect(bugs.filter((bug) => bug.security)).toHaveLength(1);
    expect(bugs.filter((bug) => bug.severity === 'P0')).toHaveLength(1);
    expect(bugs.filter((bug) => bug.severity === 'P1')).toHaveLength(2);
    expect(bugs.filter((bug) => bug.severity === 'P2')).toHaveLength(0);
  });

  it('STAT-10 the bugs list and the review summary come from the same report', () => {
    const report = analyticsReport(jobs, range);
    expect(report.summary.reviews).toBe(4);
    expect(report.bugs.map((bug) => bug.title)).toEqual(['Retry double charges', 'Token leaks into logs', 'Null value']);
  });
});

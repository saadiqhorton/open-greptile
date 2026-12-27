import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { analyticsReport } from './analytics.ts';
import { saveFindingStates, saveReview } from './store.ts';
import type { Job, StoredReview } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

interface Finding {
  path: string;
  line: number;
  side: 'RIGHT';
  severity: 'P0' | 'P1' | 'P2';
  title: string;
  body: string;
}

const at = (date: string) => Date.parse(`${date}T10:00:00Z`);

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'owner' | 'repo' | 'number' | 'createdAt'>): Job {
  return { generation: 1, head: 'f'.repeat(40), installationId: 1, status: 'completed', ...overrides } as Job;
}

function finding(severity: Finding['severity'], title: string, path = 'src/app.ts', line = 3): Finding {
  return { path, line, side: 'RIGHT', severity, title, body: 'body' };
}

function review(findings: Finding[]): StoredReview {
  return { summary: 'summary', verdict: 'findings', confidence: 3, findings, outsideDiff: [], filesReviewed: 1 } as unknown as StoredReview;
}

// The same shape as analytics.test.ts: acme/app PR #7 (merged, alice), #8 (open, bob); acme/tools #2 (closed, alice).
const jobs: Job[] = [
  job({ id: 'a1', owner: 'acme', repo: 'app', number: 7, pullState: 'merged', author: 'alice', createdAt: at('2026-06-02') }),
  job({ id: 'b1', owner: 'acme', repo: 'app', number: 8, pullState: 'open', author: 'bob', createdAt: at('2026-06-03') }),
  job({ id: 'c1', owner: 'acme', repo: 'tools', number: 2, pullState: 'closed', author: 'alice', createdAt: at('2026-06-03') }),
];

const range = { from: '2026-06-01', to: '2026-06-03' };

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-analytics-rows-'));
  saveReview('a1:1', review([finding('P0', 'Token leaks into logs'), finding('P1', 'Null, "unchecked" value')]));
  saveReview('b1:1', review([finding('P1', 'Retry double charges')]));
  saveReview('c1:1', review([]));
  saveFindingStates('acme/app', [
    { url: 'https://github.com/acme/app/pull/7#discussion_r1', path: 'src/app.ts', title: 'Token leaks into logs', severity: 'P0', resolved: true, lineChanged: false, state: 'addressed' },
    { url: 'https://github.com/acme/app/pull/7#discussion_r2', path: 'src/app.ts', title: 'Null, "unchecked" value', severity: 'P1', resolved: false, lineChanged: false, state: 'open' },
    { url: 'https://github.com/acme/app/pull/8#discussion_r3', path: 'src/app.ts', title: 'Retry double charges', severity: 'P1', resolved: true, lineChanged: false, state: 'addressed' },
  ]);
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('analytics parity rows', () => {
  it('STAT-6 and STAT-7 multi-select repositories and authors narrow the report to every listed name', () => {
    const repositories = analyticsReport(jobs, { ...range, repository: 'acme/tools,acme/missing' });
    expect(repositories.summary.pullRequests).toBe(1);
    expect(repositories.summary.reviews).toBe(1);

    const both = analyticsReport(jobs, { ...range, author: 'alice,bob' });
    expect(both.summary.pullRequests).toBe(3);

    const bobOnly = analyticsReport(jobs, { ...range, author: 'bob' });
    expect(bobOnly.summary.pullRequests).toBe(1);
    expect(bobOnly.contributors).toEqual([]);

    const merged = analyticsReport(jobs, { ...range, author: 'alice,bob', repository: 'acme/app' });
    expect(merged.contributors).toEqual([{ author: 'alice', pullRequests: 1, repositories: ['acme/app'] }]);
  });

  it('STAT-15 status and security filters narrow the bugs list', () => {
    const addressed = analyticsReport(jobs, { ...range, status: 'addressed' });
    expect(addressed.bugs.map((bug) => bug.title)).toEqual(['Retry double charges', 'Token leaks into logs']);

    const open = analyticsReport(jobs, { ...range, status: 'open' });
    expect(open.bugs.map((bug) => bug.title)).toEqual(['Null, "unchecked" value']);

    const security = analyticsReport(jobs, { ...range, security: 'true' });
    expect(security.bugs).toEqual([]);
  });

  it('STAT-14 each bug links to its pull request and carries its status', () => {
    const { bugs } = analyticsReport(jobs, range);
    expect(bugs.map((bug) => bug.title)).toEqual(['Retry double charges', 'Token leaks into logs', 'Null, "unchecked" value']);
    expect(bugs[0]).toMatchObject({ pullRequest: 'https://github.com/acme/app/pull/8', status: 'addressed' });
    expect(bugs[1]).toMatchObject({ pullRequest: 'https://github.com/acme/app/pull/7', status: 'addressed' });
    expect(bugs[2]).toMatchObject({ pullRequest: 'https://github.com/acme/app/pull/7', status: 'open' });
  });

  it('STAT-1 the addressed rate is reported per day and per repository', () => {
    const report = analyticsReport(jobs, range);
    expect(report.addressedRepositories).toEqual([{ repository: 'acme/app', tracked: 2, addressed: 1, rate: 0.5 }]);
    expect(report.addressedDays).toEqual([
      { date: '2026-06-01', tracked: 0, addressed: 0 },
      { date: '2026-06-02', tracked: 2, addressed: 1 },
      { date: '2026-06-03', tracked: 0, addressed: 0 },
    ]);
    expect(report.summary.addressedRate).toBe(0.5);
  });

  it('STAT-2 the severity filter narrows the bugs over time to that severity', () => {
    const p0 = analyticsReport(jobs, { ...range, severity: 'P0' });
    expect(p0.bugs.map((bug) => bug.title)).toEqual(['Token leaks into logs']);
    expect(p0.bugs.every((bug) => bug.severity === 'P0')).toBe(true);
    expect(p0.days.reduce((sum, day) => sum + day.findings.P1, 0)).toBe(0);
  });

  it('STAT-19 the bugs span the repositories that have them', () => {
    const report = analyticsReport(jobs, range);
    expect(new Set(report.bugs.map((bug) => bug.repository)).size).toBe(1);
  });
});

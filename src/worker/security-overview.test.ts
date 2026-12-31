import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { securityOverviewReport } from './analytics.ts';
import { saveFindingStates } from './store.ts';
import type { Job, FindingStateRow } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const now = new Date('2026-12-30T12:00:00Z');
const finding = (path: string, line: number, severity: 'P0' | 'P1' | 'P2', title: string, body: string, category?: string) => ({
  path, line, side: 'RIGHT' as const, severity, title, body, ...(category === undefined ? {} : { category }),
});

function job(id: string, owner: string, repo: string, number: number, createdAt: string, pullState: 'open' | 'merged' = 'open'): Job {
  return {
    id, generation: 1, owner, repo, number, status: 'completed', pullState, createdAt: Date.parse(createdAt),
    head: 'f'.repeat(40), installationId: 1, title: `PR ${number} in ${repo}`, author: 'ada',
  } as Job;
}

const jobs: Job[] = [
  job('a', 'acme', 'app', 7, '2026-12-29T10:00:00Z'),
  job('b', 'acme', 'app', 7, '2026-12-20T10:00:00Z'),
  job('c', 'acme', 'api', 3, '2026-12-28T10:00:00Z'),
  job('d', 'acme', 'app', 9, '2026-12-29T10:00:00Z', 'merged'),
  job('e', 'acme', 'api', 4, '2026-11-01T10:00:00Z'),
];

const reviews: Record<string, { findings: ReturnType<typeof finding>[]; outsideDiff: [] }> = {
  a: {
    findings: [
      finding('src/auth.ts', 12, 'P0', 'Token leaks into logs', 'The login path logs the bearer token.', 'security'),
      finding('src/x.ts', 3, 'P1', 'Resolved leak', 'Already fixed by a follow-up change.', 'security'),
      finding('src/cache.ts', 8, 'P2', 'Unused cache key', 'A key is never read.'),
    ],
    outsideDiff: [],
  },
  b: { findings: [finding('src/auth.ts', 12, 'P0', 'Token leaks into logs', 'Older wording of the same leak.', 'security')], outsideDiff: [] },
  c: { findings: [finding('src/sql.ts', 5, 'P1', 'SQL built from request input', 'The query string concatenates the id.', 'Security')], outsideDiff: [] },
  d: { findings: [finding('src/merged.ts', 1, 'P0', 'Merged leak', 'Merged pull request.', 'security')], outsideDiff: [] },
  e: { findings: [finding('src/old.ts', 2, 'P1', 'Old finding', 'Posted before the window.', 'security')], outsideDiff: [] },
};
const load = (job: Job) => reviews[job.id];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-security-overview-'));
  const row = (url: string, title: string, path: string, state: FindingStateRow['state']): Omit<FindingStateRow, 'observedAt'> => ({
    url, title, path, severity: 'P1', category: 'security', resolved: state === 'addressed', lineChanged: false, state,
  });
  saveFindingStates('acme/app', [row('https://github.com/acme/app/pull/7#discussion_r9', 'Resolved leak', 'src/x.ts', 'addressed')]);
});

afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

describe('Security Overview data', () => {
  it('SEC-10 lists only open security findings on open pull requests', () => {
    const report = securityOverviewReport(jobs, now, load);
    expect(report.findings.map((entry) => entry.title)).toEqual(['Token leaks into logs', 'SQL built from request input', 'Old finding']);
    expect(report.findings.every((entry) => entry.repository !== 'acme/app' || entry.number !== 9)).toBe(true);
    expect(report.generatedAt).toBe(now.toISOString());
  });

  it('SEC-13 counts open security findings and affected pull requests by severity, with repositories ranked by findings', () => {
    const report = securityOverviewReport(jobs, now, load);
    expect(report.findingCount).toBe(3);
    expect(report.pullRequestCount).toBe(3);
    expect(report.severities).toEqual([
      { severity: 'P0', findings: 1, pullRequests: 1 },
      { severity: 'P1', findings: 2, pullRequests: 2 },
      { severity: 'P2', findings: 0, pullRequests: 0 },
    ]);
    expect(report.repositories).toEqual([{ repository: 'acme/api', findings: 2 }, { repository: 'acme/app', findings: 1 }]);
    expect(report.pullRequests[0]).toMatchObject({ repository: 'acme/app', number: 7, findings: 1, worst: 'P0', title: 'PR 7 in app' });
  });

  it('SEC-14 counts findings first posted in the last 14 days by day and severity', () => {
    const report = securityOverviewReport(jobs, now, load);
    expect(report.newByDay).toHaveLength(14);
    expect(report.newByDay[0]).toEqual({ date: '2026-12-17', P0: 0, P1: 0, P2: 0 });
    expect(report.newByDay.find((day) => day.date === '2026-12-20')).toEqual({ date: '2026-12-20', P0: 1, P1: 0, P2: 0 });
    expect(report.newByDay.find((day) => day.date === '2026-12-28')).toEqual({ date: '2026-12-28', P0: 0, P1: 1, P2: 0 });
    expect(report.newByDay.at(-1)?.date).toBe('2026-12-30');
  });

  it('SEC-15 explains each finding with the reviewer body and the category it was flagged under', () => {
    const report = securityOverviewReport(jobs, now, load);
    const leak = report.findings.find((entry) => entry.title === 'Token leaks into logs');
    expect(leak).toMatchObject({
      severity: 'P0', body: 'The login path logs the bearer token.', category: 'security', firstSeenAt: '2026-12-20T10:00:00.000Z', path: 'src/auth.ts', line: 12,
    });
  });

  it('SEC-16 points each finding at its newest review for the in-dashboard review link', () => {
    const report = securityOverviewReport(jobs, now, load);
    expect(report.findings.find((entry) => entry.title === 'Token leaks into logs')?.reviewId).toBe('a');
    expect(report.findings.find((entry) => entry.title === 'SQL built from request input')?.reviewId).toBe('c');
  });
});

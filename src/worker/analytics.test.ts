import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { analyticsCsv, analyticsReport } from './analytics.ts';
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

function review(findings: Finding[], outsideDiff: Finding[] = []): StoredReview {
  return { summary: 'summary', verdict: 'findings', confidence: 3, findings, outsideDiff, filesReviewed: 1 } as unknown as StoredReview;
}

// Two reviewed PRs on acme/app (one merged, one still open), one closed PR on acme/tools,
// a running job that must not count, and a merged PR from before the range.
const jobs: Job[] = [
  job({ id: 'a1', owner: 'acme', repo: 'app', number: 7, pullState: 'merged', author: 'alice', createdAt: at('2026-06-02') }),
  job({ id: 'b1', owner: 'acme', repo: 'app', number: 8, pullState: 'open', author: 'bob', createdAt: at('2026-06-03') }),
  job({ id: 'c1', owner: 'acme', repo: 'tools', number: 2, pullState: 'closed', author: 'alice', createdAt: at('2026-06-03') }),
  job({ id: 'd1', owner: 'acme', repo: 'app', number: 9, status: 'running', author: 'alice', createdAt: at('2026-06-03') }),
  job({ id: 'e1', owner: 'acme', repo: 'app', number: 10, pullState: 'merged', author: 'bob', createdAt: at('2026-05-30') }),
];

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-analytics-'));
  saveReview('a1:1', review(
    [finding('P0', 'Token leaks into logs'), finding('P1', 'Null, "unchecked" value')],
    [finding('P2', 'Typo in comment', 'docs/a.md', 9)],
  ));
  saveReview('b1:1', review([finding('P1', 'Retry double charges')]));
  saveReview('c1:1', review([]));
  saveReview('d1:1', review([finding('P0', 'Still running')]));
  saveReview('e1:1', review([finding('P1', 'Outside the range')]));
  // Finding states the bot recorded on PR #7 (merged) and PR #8 (still open).
  saveFindingStates('acme/app', [
    { url: 'https://github.com/acme/app/pull/7#discussion_r1', path: 'src/app.ts', title: 'Token leaks into logs', severity: 'P0', resolved: true, lineChanged: false, state: 'addressed' },
    { url: 'https://github.com/acme/app/pull/7#discussion_r2', path: 'src/app.ts', title: 'Null, "unchecked" value', severity: 'P1', resolved: false, lineChanged: false, state: 'open' },
    { url: 'https://github.com/acme/app/pull/8#discussion_r3', path: 'src/app.ts', title: 'Retry double charges', severity: 'P1', resolved: true, lineChanged: false, state: 'addressed' },
  ]);
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

const range = { from: '2026-06-01', to: '2026-06-03' };

describe('analyticsReport', () => {
  it('counts reviews, pull requests, findings and repositories in the range', () => {
    const report = analyticsReport(jobs, range);
    expect(report.summary).toEqual({
      pullRequests: 3, reviews: 3, findings: 4, repositories: 2, addressed: 1, addressedRate: 0.5,
    });
  });

  it('returns one day per date in the range, oldest first, with per-severity counts', () => {
    const report = analyticsReport(jobs, range);
    expect(report.days.map((entry) => entry.date)).toEqual(['2026-06-01', '2026-06-02', '2026-06-03']);
    expect(report.days[0]).toEqual({ date: '2026-06-01', reviews: 0, findings: { P0: 0, P1: 0, P2: 0 } });
    expect(report.days[1]).toEqual({ date: '2026-06-02', reviews: 1, findings: { P0: 1, P1: 1, P2: 1 } });
    expect(report.days[2]).toEqual({ date: '2026-06-03', reviews: 2, findings: { P0: 0, P1: 1, P2: 0 } });
  });

  it('ranks repositories by findings, then reviews', () => {
    const report = analyticsReport(jobs, range);
    expect(report.repositories).toEqual([
      { repository: 'acme/app', reviews: 2, findings: 4 },
      { repository: 'acme/tools', reviews: 1, findings: 0 },
    ]);
  });

  it('lists merged pull requests per contributor', () => {
    const report = analyticsReport(jobs, range);
    expect(report.contributors).toEqual([{ author: 'alice', pullRequests: 1, repositories: ['acme/app'] }]);
  });

  it('lists findings newest first with their repository, path and author', () => {
    const report = analyticsReport(jobs, range);
    expect(report.findings).toHaveLength(4);
    expect(report.findings[0]).toEqual({
      repository: 'acme/app', number: 8, path: 'src/app.ts', line: 3, severity: 'P1', title: 'Retry double charges',
      author: 'bob', createdAt: new Date(at('2026-06-03')).toISOString(),
    });
    expect(report.findings.map((item) => item.title)).toContain('Typo in comment');
  });

  it('scopes every figure to one severity', () => {
    const report = analyticsReport(jobs, { ...range, severity: 'P0' });
    expect(report.summary).toMatchObject({ findings: 1, addressed: 1, addressedRate: 1 });
    expect(report.findings.map((item) => item.title)).toEqual(['Token leaks into logs']);
  });

  it('scopes to one repository and reports no addressed rate without finding states', () => {
    const report = analyticsReport(jobs, { ...range, repository: 'acme/tools' });
    expect(report.summary).toMatchObject({ pullRequests: 1, reviews: 1, findings: 0, addressedRate: null });
  });

  it('scopes to one author, case-insensitively', () => {
    const report = analyticsReport(jobs, { ...range, author: 'BOB' });
    expect(report.summary).toMatchObject({ pullRequests: 1, reviews: 1, findings: 1 });
  });

  it('offers filter choices from all jobs, not only the filtered range', () => {
    const report = analyticsReport(jobs, { author: 'alice' });
    expect(report.options).toEqual({ repositories: ['acme/app', 'acme/tools'], authors: ['alice', 'bob'] });
  });

  it('defaults to the 30 days ending today when no range is given', () => {
    const report = analyticsReport(jobs, {}, new Date('2026-06-30T12:00:00Z'));
    expect(report.from).toBe('2026-06-01');
    expect(report.to).toBe('2026-06-30');
    expect(report.days).toHaveLength(30);
    expect(report.summary.reviews).toBe(3);
  });

  it('fills an omitted bound from the default window', () => {
    const report = analyticsReport(jobs, { to: '2026-06-03' }, new Date('2026-06-30T12:00:00Z'));
    expect(report).toMatchObject({ from: '2026-05-05', to: '2026-06-03' });
  });

  it('rejects an inverted range', () => {
    expect(() => analyticsReport(jobs, { from: '2026-06-04', to: '2026-06-03' })).toThrow(RangeError);
  });

  it('rejects malformed, impossible or unknown query values', () => {
    expect(() => analyticsReport(jobs, { from: '06/01/2026' })).toThrow(z.ZodError);
    expect(() => analyticsReport(jobs, { to: '2026-02-30' })).toThrow(z.ZodError);
    expect(() => analyticsReport(jobs, { severity: 'P3' })).toThrow(z.ZodError);
    expect(() => analyticsReport(jobs, { repository: '  ' })).toThrow(z.ZodError);
    expect(() => analyticsReport(jobs, { team: 'core' })).toThrow(z.ZodError);
  });
});

describe('analyticsCsv', () => {
  it('writes a header and one quoted row per finding', () => {
    const csv = analyticsCsv(analyticsReport(jobs, range));
    const lines = csv.trimEnd().split('\n');
    expect(lines[0]).toBe('repository,number,path,line,severity,title,author,createdAt');
    expect(lines).toHaveLength(5);
    expect(lines).toContain(`acme/app,7,src/app.ts,3,P1,"Null, ""unchecked"" value",alice,${new Date(at('2026-06-02')).toISOString()}`);
  });

  it('neutralises spreadsheet formulas', () => {
    const report = analyticsReport([], range);
    const formula = { ...report, findings: [{ repository: 'a/b', number: 1, path: 'x', line: 1, severity: 'P2' as const, title: '=HYPERLINK("x")', author: '', createdAt: '' }] };
    expect(analyticsCsv(formula).split('\n')[1]).toBe(`a/b,1,x,1,P2,"'=HYPERLINK(""x"")",,`);
  });
});

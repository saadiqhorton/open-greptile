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

interface Finding {
  path: string;
  line: number;
  side: 'RIGHT';
  severity: 'P0' | 'P1' | 'P2';
  title: string;
  body: string;
  category?: string;
}

const at = (date: string) => Date.parse(`${date}T10:00:00Z`);

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'owner' | 'repo' | 'number' | 'createdAt'>): Job {
  return { generation: 1, head: 'f'.repeat(40), installationId: 1, status: 'completed', ...overrides } as Job;
}

function finding(severity: Finding['severity'], title: string, category?: string): Finding {
  return { path: 'src/auth.ts', line: 3, side: 'RIGHT', severity, title, body: 'body', ...(category ? { category } : {}) };
}

function review(findings: Finding[]): StoredReview {
  return { summary: 'summary', verdict: 'findings', confidence: 3, findings, outsideDiff: [], filesReviewed: 1 } as unknown as StoredReview;
}

// Security findings are the ones whose category is security. They sit on the Analytics findings list, which is where
// the Security checkbox narrows the list and the repository, author and severity filters apply on top of it.
const jobs: Job[] = [
  job({ id: 'a1', owner: 'acme', repo: 'app', number: 7, pullState: 'merged', author: 'alice', createdAt: at('2026-06-02') }),
  job({ id: 'b1', owner: 'acme', repo: 'app', number: 8, pullState: 'open', author: 'bob', createdAt: at('2026-06-03') }),
  job({ id: 'c1', owner: 'acme', repo: 'tools', number: 2, pullState: 'open', author: 'alice', createdAt: at('2026-06-03') }),
];

const range = { from: '2026-06-01', to: '2026-06-03' };

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-security-filters-'));
  saveReview('a1:1', review([finding('P0', 'Token leaks into logs', 'security'), finding('P1', 'Null value')]));
  saveReview('b1:1', review([finding('P2', 'Injected SQL in search', 'security'), finding('P1', 'Unused retry')]));
  saveReview('c1:1', review([finding('P0', 'Secret in build log', 'security')]));
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('security findings filters on the Analytics findings list', () => {
  it('SEC-11 security findings can be filtered by repository, author and severity', () => {
    const security = analyticsReport(jobs, { ...range, security: 'true' });
    expect(security.bugs.map((bug) => bug.title).sort()).toEqual([
      'Injected SQL in search',
      'Secret in build log',
      'Token leaks into logs',
    ]);
    expect(security.bugs.every((bug) => bug.security)).toBe(true);

    const byRepository = analyticsReport(jobs, { ...range, security: 'true', repository: 'acme/tools' });
    expect(byRepository.bugs.map((bug) => bug.title)).toEqual(['Secret in build log']);

    const byAuthor = analyticsReport(jobs, { ...range, security: 'true', author: 'bob' });
    expect(byAuthor.bugs.map((bug) => bug.title)).toEqual(['Injected SQL in search']);

    const bySeverity = analyticsReport(jobs, { ...range, security: 'true', severity: 'P0' });
    expect(bySeverity.bugs.map((bug) => bug.title).sort()).toEqual(['Secret in build log', 'Token leaks into logs']);

    const combined = analyticsReport(jobs, { ...range, security: 'true', repository: 'acme/app', severity: 'P1' });
    expect(combined.bugs).toEqual([]);
  });

  it('SEC-12 each security finding carries the title, pull request, file and author the search matches on', () => {
    const { bugs } = analyticsReport(jobs, { ...range, security: 'true' });
    const sql = bugs.find((bug) => bug.title === 'Injected SQL in search');
    expect(sql).toMatchObject({
      repository: 'acme/app',
      number: 8,
      pullRequest: 'https://github.com/acme/app/pull/8',
      path: 'src/auth.ts',
      author: 'bob',
      security: true,
    });
  });
});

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

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'analytics-merge-time-'));
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

const at = (date: string) => Date.parse(`${date}T10:00:00Z`);

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'owner' | 'repo' | 'number' | 'createdAt'>): Job {
  return { generation: 1, head: 'f'.repeat(40), installationId: 1, status: 'completed', ...overrides } as Job;
}

const noFindings = () => undefined;

describe('merge time', () => {
  // acme/app #7 was reviewed in May and merged in June; acme/app #9 was reviewed and merged in July.
  const jobs: Job[] = [
    job({ id: 'a1', owner: 'acme', repo: 'app', number: 7, pullState: 'merged', author: 'alice', createdAt: at('2026-05-20'), mergedAt: at('2026-06-02') }),
    job({ id: 'b1', owner: 'acme', repo: 'app', number: 9, pullState: 'merged', author: 'bob', createdAt: at('2026-06-10'), mergedAt: at('2026-07-05') }),
    job({ id: 'c1', owner: 'acme', repo: 'tools', number: 2, pullState: 'merged', author: 'alice', createdAt: at('2026-06-03'), mergedAt: at('2026-06-03') }),
  ];

  it('STAT-20 Total PRs counts a pull request on the day it merged, not the day it was reviewed', () => {
    const june = analyticsReport(jobs, { from: '2026-06-01', to: '2026-06-30' }, new Date('2026-06-30T12:00:00Z'), noFindings);
    expect(june.activity.mergedPullRequests).toBe(2);
    const may = analyticsReport(jobs, { from: '2026-05-01', to: '2026-05-31' }, new Date('2026-05-31T12:00:00Z'), noFindings);
    expect(may.activity.mergedPullRequests).toBe(0);
  });

  it('STAT-20 Total PRs counts a pull request merged in the period even when its review was before the period', () => {
    const report = analyticsReport(jobs, { from: '2026-06-01', to: '2026-06-02' }, new Date('2026-06-02T12:00:00Z'), noFindings);
    expect(report.activity.mergedPullRequests).toBe(1);
  });

  it('STAT-20 Total PRs excludes a pull request merged after the period even when it was reviewed in the period', () => {
    const report = analyticsReport(jobs, { from: '2026-06-10', to: '2026-06-30' }, new Date('2026-06-30T12:00:00Z'), noFindings);
    expect(report.activity.mergedPullRequests).toBe(0);
  });

  it('STAT-20 Total PRs applies the repository filter to merge-time counts', () => {
    const report = analyticsReport(jobs, { from: '2026-06-01', to: '2026-06-30', repository: 'acme/tools' }, new Date('2026-06-30T12:00:00Z'), noFindings);
    expect(report.activity.mergedPullRequests).toBe(1);
  });
});

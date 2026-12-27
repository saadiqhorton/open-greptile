import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { analyticsReport } from './analytics.ts';
import { reviewFeedback, saveFindingStates } from './store.ts';
import type { Job } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const url = (id: number) => `https://github.com/acme/app/pull/7#discussion_r${id}`;
const finding = (id: number, findingState: 'open' | 'addressed' | 'outdated' | 'dismissed') => ({
  url: url(id), path: 'src/app.ts', title: `Finding ${id}`, severity: 'P1' as const,
  resolved: findingState === 'addressed' || findingState === 'dismissed', lineChanged: findingState === 'outdated', state: findingState,
});

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-analytics-addressed-'));
  saveFindingStates('acme/app', [finding(1, 'addressed'), finding(2, 'outdated'), finding(3, 'open'), finding(4, 'open'), finding(5, 'dismissed')]);
  reviewFeedback('acme', 'app', [{ url: url(3), path: 'src/app.ts', title: 'Finding 3', up: 1, down: 0 }]);
});

afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

describe('addressed rate (STAT-1)', () => {
  it('STAT-1 counts resolved threads, changed lines and thumbs-up as addressed, but not untouched or dismissed ones', () => {
    const jobs = [{ id: 'a', generation: 1, owner: 'acme', repo: 'app', number: 7, status: 'completed', pullState: 'merged', createdAt: Date.parse('2026-06-02T10:00:00Z') } as unknown as Job];
    const report = analyticsReport(jobs, { from: '2026-06-01', to: '2026-06-03' }, new Date('2026-06-03T12:00:00Z'), () => undefined);
    expect(report.summary.addressedRate).toBe(3 / 5);
  });
});

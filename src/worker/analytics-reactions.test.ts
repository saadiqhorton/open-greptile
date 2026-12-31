import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { analyticsReport } from './analytics.ts';
import { reviewFeedback } from './store.ts';
import type { Job } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('./config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const url = (id: number) => `https://github.com/acme/app/pull/7#discussion_r${id}`;
const job = (owner: string, repo: string): Job => ({
  id: `${owner}-${repo}`, generation: 1, owner, repo, number: 7, status: 'completed', pullState: 'open',
  createdAt: Date.parse('2026-06-02T10:00:00Z'), head: 'f'.repeat(40), installationId: 1,
} as Job);

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-analytics-reactions-'));
  reviewFeedback('acme', 'app', [
    { url: url(1), title: 'Use a constant', path: 'src/a.ts', up: 3, down: 1 },
    { url: url(2), title: 'Rename this', path: 'src/b.ts', up: 0, down: 2 },
  ]);
});

afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

describe('comment reactions (STAT-12)', () => {
  it('STAT-12 totals thumbs over the repositories in scope and gives the upvote ratio and most upvoted comments', () => {
    const report = analyticsReport([job('acme', 'app')], { from: '2026-06-01', to: '2026-06-03' }, new Date('2026-06-03T12:00:00Z'), () => undefined);
    expect(report.reactions.upvotes).toBe(3);
    expect(report.reactions.downvotes).toBe(3);
    expect(report.reactions.ratio).toBe(0.5);
    expect(report.reactions.mostUpvoted.map((comment) => comment.title)).toEqual(['Use a constant']);
  });

  it('STAT-12 reports a null upvote ratio when no comment in scope has been voted on', () => {
    const report = analyticsReport([job('acme', 'other')], { from: '2026-06-01', to: '2026-06-03' }, new Date('2026-06-03T12:00:00Z'), () => undefined);
    expect(report.reactions).toEqual({ upvotes: 0, downvotes: 0, ratio: null, mostUpvoted: [] });
  });
});

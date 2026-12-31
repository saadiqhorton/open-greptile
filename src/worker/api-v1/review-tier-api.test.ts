import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { reviewCreateRoutes, viewCreatedReview, type ReviewCreateDeps } from './review-create.ts';
import type { CreatedReviewRecord } from './review-create-store.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-review-tier-api-'));
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

const createRoute = reviewCreateRoutes({} as ReviewCreateDeps).find((route) => route.method === 'POST' && route.path === '/v1/code-reviews');

/** The tier issues a body fails on; other fields may be missing from these probe bodies. */
function tierIssues(tier: unknown): string[] {
  const result = createRoute!.body!.safeParse({ changeType: 'COMMITS', tier });
  return (result.success ? [] : result.error.issues)
    .filter((issue) => issue.path[0] === 'tier')
    .map((issue) => issue.message);
}

const record: CreatedReviewRecord = {
  id: 'rev-1',
  changeType: 'COMMITS',
  repositoryId: '4242',
  owner: 'acme',
  repo: 'web',
  mergeRequestKey: null,
  baseCommitKey: 'abc1234',
  headCommitKey: 'def5678',
  sourceBranch: 'feature',
  targetBranch: 'main',
  instructions: null,
  status: 'PENDING',
  skipReason: null,
  summary: null,
  headSha: null,
  confidence: null,
  findings: [],
  outsideDiff: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('POST /v1/code-reviews tier field', () => {
  it('TIER-8 the tier field accepts BASE, PLUS, APEX and AUTO', () => {
    for (const tier of ['BASE', 'PLUS', 'APEX', 'AUTO']) {
      expect(tierIssues(tier)).toEqual([]);
    }
  });

  it('TIER-8 the tier field refuses a value outside BASE, PLUS, APEX and AUTO', () => {
    expect(tierIssues('ULTRA')).not.toEqual([]);
    expect(tierIssues('')).not.toEqual([]);
  });
});

describe('review view tier', () => {
  it('TIER-8 a PENDING review shows BASE as its tier', () => {
    expect(viewCreatedReview(record).tier).toBe('BASE');
  });

  it('TIER-8 a COMPLETED review shows the tier it ran at', () => {
    expect(viewCreatedReview({ ...record, status: 'COMPLETED', tier: 'PLUS' }).tier).toBe('PLUS');
  });

  it('TIER-8 a COMPLETED review with no stored tier shows BASE', () => {
    expect(viewCreatedReview({ ...record, status: 'COMPLETED' }).tier).toBe('BASE');
  });
});

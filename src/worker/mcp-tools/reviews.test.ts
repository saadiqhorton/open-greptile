import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ReviewResult } from '../../review/types.ts';
import { saveReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { reviewTools } from './reviews.ts';
import type { McpTool } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));
const runKey = (job: Job) => `${job.id}:${job.generation}`;

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'number'>): Job {
  return {
    generation: 1,
    owner: 'Acme',
    repo: 'Widgets',
    head: 'a'.repeat(40),
    installationId: 7,
    status: 'completed',
    createdAt: 1_000,
    ...overrides,
  };
}

function review(findings: ReviewResult['findings'], outsideDiff: ReviewResult['outsideDiff'] = []): StoredReview {
  return {
    summary: 'Summary text',
    verdict: findings.length > 0 ? 'findings' : 'clean',
    confidence: 4,
    findings,
    outsideDiff,
    filesReviewed: 1,
  };
}

const finding = (path: string, title: string, body: string, suggestion?: string) => ({
  path,
  line: 12,
  severity: 'P1' as const,
  title,
  body,
  side: 'RIGHT' as const,
  ...(suggestion === undefined ? {} : { suggestion }),
});

function toolNamed(tools: McpTool[], name: string): McpTool {
  const tool = tools.find((entry) => entry.name === name);
  if (!tool) throw new Error(`missing tool ${name}`);
  return tool;
}

/** Applies the same zod defaults the MCP server applies before calling the handler. */
function parsed(tool: McpTool, args: Record<string, unknown>) {
  return z.object(tool.input).parse(args);
}

const completedA = job({ id: 'job-completed-a', number: 1, createdAt: 3_000, status: 'completed', findingCount: 1, reviewId: 91 });
const completedB = job({ id: 'job-completed-b', number: 2, owner: 'Other', repo: 'Lib', createdAt: 2_000, status: 'completed' });
const failed = job({ id: 'job-failed', number: 3, createdAt: 4_000, status: 'failed', failureReason: 'model timeout' });
const filtered = job({ id: 'job-filtered', number: 4, createdAt: 1_500, status: 'filtered' });
const pendingNoReview = job({ id: 'job-pending', number: 5, createdAt: 5_000, status: 'pending' });
const jobs = [completedA, completedB, failed, filtered, pendingNoReview];

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-reviews-'));
  state.dataDir = dataDir;
  saveReview(runKey(completedA), review([
    finding('src/cache.ts', 'Cache never expires', 'The cache keeps entries forever.', 'ttlMs: 60_000'),
  ]), { repo: 'acme/widgets', number: 1 });
  saveReview(runKey(completedB), review(
    [finding('lib/parse.ts', 'Unchecked input', 'Parser trusts Input length.')],
    [{ path: 'docs/readme.md', line: 3, severity: 'P2', title: 'Stale example', body: 'Example uses the old CACHE api.' }],
  ), { repo: 'other/lib', number: 2 });
  saveReview(runKey(failed), review([finding('src/none.ts', 'Should not appear', 'failed job review')]), { repo: 'acme/widgets', number: 3 });
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('reviewTools', () => {
  it('exposes list_code_reviews and search_opengreptile_comments as read-only tools', () => {
    const tools = reviewTools({ repositories: async () => [], jobs: async () => jobs });
    expect(tools.map((tool) => tool.name).sort()).toEqual(['list_code_reviews', 'search_opengreptile_comments']);
    expect(tools.every((tool) => tool.readOnly)).toBe(true);
  });
});

describe('list_code_reviews', () => {
  const tools = () => reviewTools({ repositories: async () => [], jobs: async () => jobs });

  it('lists every job newest first, defaulting to a page of 20', async () => {
    const tool = toolNamed(tools(), 'list_code_reviews');
    const result = await tool.handler(parsed(tool, {})) as { reviews: Array<{ id: string }> };
    expect(result.reviews.map((entry) => entry.id)).toEqual([
      'job-pending', 'job-failed', 'job-completed-a', 'job-completed-b', 'job-filtered',
    ]);
  });

  it('filters COMPLETED, FAILED and SKIPPED onto the worker job statuses', async () => {
    const tool = toolNamed(tools(), 'list_code_reviews');
    const completed = await tool.handler(parsed(tool, { status: 'COMPLETED' })) as { reviews: Array<{ id: string; status: string }> };
    expect(completed.reviews.map((entry) => entry.id)).toEqual(['job-completed-a', 'job-completed-b']);
    expect(completed.reviews.every((entry) => entry.status === 'completed')).toBe(true);

    const failedOnly = await tool.handler(parsed(tool, { status: 'FAILED' })) as { reviews: Array<{ id: string; failureReason?: string }> };
    expect(failedOnly.reviews).toEqual([expect.objectContaining({ id: 'job-failed', failureReason: 'model timeout' })]);

    const skipped = await tool.handler(parsed(tool, { status: 'SKIPPED' })) as { reviews: Array<{ id: string }> };
    expect(skipped.reviews.map((entry) => entry.id)).toEqual(['job-filtered']);
  });

  it('honours pageSize and rejects values outside 1 to 100', async () => {
    const tool = toolNamed(tools(), 'list_code_reviews');
    const page = await tool.handler(parsed(tool, { status: 'COMPLETED', pageSize: 1 })) as { reviews: Array<{ id: string }> };
    expect(page.reviews.map((entry) => entry.id)).toEqual(['job-completed-a']);
    expect(() => parsed(tool, { pageSize: 0 })).toThrow();
    expect(() => parsed(tool, { pageSize: 101 })).toThrow();
    expect(() => parsed(tool, { status: 'PENDING' })).toThrow();
  });
});

describe('search_opengreptile_comments', () => {
  const tools = () => reviewTools({ repositories: async () => [], jobs: async () => jobs });

  it('finds findings across repositories, case-insensitively, including outside-diff comments', async () => {
    const tool = toolNamed(tools(), 'search_opengreptile_comments');
    const result = await tool.handler(parsed(tool, { query: 'cache' })) as {
      matches: Array<{ owner: string; repo: string; number: number; kind: string; path: string; title: string; suggestion?: string }>;
      truncated: boolean;
    };
    expect(result.truncated).toBe(false);
    expect(result.matches).toEqual([
      expect.objectContaining({ owner: 'Acme', repo: 'Widgets', number: 1, kind: 'inline', path: 'src/cache.ts', title: 'Cache never expires', suggestion: 'ttlMs: 60_000' }),
      expect.objectContaining({ owner: 'Other', repo: 'Lib', number: 2, kind: 'outside_diff', path: 'docs/readme.md', title: 'Stale example' }),
    ]);
  });

  it('does not search a stored review whose job is no longer listed', async () => {
    const unlisted = toolNamed(
      reviewTools({ repositories: async () => [], jobs: async () => [completedA, completedB] }),
      'search_opengreptile_comments',
    );
    expect(await unlisted.handler(parsed(unlisted, { query: 'should not appear' }))).toEqual({ matches: [], truncated: false });
  });

  it('does not search a job whose review was never stored', async () => {
    const tool = toolNamed(tools(), 'search_opengreptile_comments');
    const result = await tool.handler(parsed(tool, { query: 'no review stored for this one' })) as { matches: unknown[] };
    expect(result.matches).toEqual([]);

    const onlyPending = toolNamed(
      reviewTools({ repositories: async () => [], jobs: async () => [pendingNoReview] }),
      'search_opengreptile_comments',
    );
    expect(await onlyPending.handler(parsed(onlyPending, { query: 'anything' }))).toEqual({ matches: [], truncated: false });
  });

  it('returns no matches for text that appears nowhere', async () => {
    const tool = toolNamed(tools(), 'search_opengreptile_comments');
    expect(await tool.handler(parsed(tool, { query: 'no-such-phrase-xyz' }))).toEqual({ matches: [], truncated: false });
  });

  it('MCP-63 summarizes every match by addressed, unaddressed and with suggestions, whatever the limit', async () => {
    const noted = job({ id: 'job-counted', number: 12, createdAt: 9_500 });
    saveReview(runKey(noted), review([finding('src/g.ts', 'Counted one', 'zzsummary'), finding('src/h.ts', 'Counted two', 'zzsummary')]), { repo: 'acme/widgets', number: 12 });
    const tool = toolNamed(reviewTools({ repositories: async () => [], jobs: async () => [noted] }), 'search_opengreptile_comments');
    const result = await tool.handler(parsed(tool, { query: 'zzsummary', limit: 1 })) as { matches: unknown[]; summary: Record<string, number> };
    expect(result.matches).toHaveLength(1);
    expect(result.summary).toMatchObject({ addressed: 0, unaddressed: 2, withSuggestions: 0 });
  });

  it('MCP-63 returns 10 matches by default, takes a limit up to 50 and reports truncation', async () => {
    const many = Array.from({ length: 105 }, (_, index) => finding(`src/f${index}.ts`, `Repeated note ${index}`, 'needle body'));
    const bulk = job({ id: 'job-bulk', number: 9, createdAt: 9_000 });
    saveReview(runKey(bulk), review(many), { repo: 'acme/widgets', number: 9 });
    const tool = toolNamed(
      reviewTools({ repositories: async () => [], jobs: async () => [bulk] }),
      'search_opengreptile_comments',
    );
    const result = await tool.handler(parsed(tool, { query: 'needle' })) as { matches: unknown[]; truncated: boolean };
    expect(result.matches).toHaveLength(10);
    expect(result.truncated).toBe(true);
    const widest = await tool.handler(parsed(tool, { query: 'needle', limit: 50 })) as { matches: unknown[] };
    expect(widest.matches).toHaveLength(50);
    expect(() => parsed(tool, { query: 'needle', limit: 51 })).toThrow();
  });

  it('rejects an empty query', () => {
    const tool = toolNamed(tools(), 'search_opengreptile_comments');
    expect(() => parsed(tool, { query: '' })).toThrow();
  });
});

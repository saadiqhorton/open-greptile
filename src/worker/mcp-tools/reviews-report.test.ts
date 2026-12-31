import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ReviewResult } from '../../review/types.ts';
import { saveFindingStates, saveReview } from '../store.ts';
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

function review(findings: ReviewResult['findings']): StoredReview {
  return {
    summary: 'Summary text',
    verdict: 'findings',
    confidence: 4,
    findings,
    outsideDiff: [],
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

const widgets = job({ id: 'job-report-widgets', number: 1, createdAt: 3_000 });
const api = job({ id: 'job-report-api', number: 2, owner: 'Acme', repo: 'API', createdAt: 2_000 });
const jobs = [widgets, api];

let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-reviews-report-'));
  state.dataDir = dataDir;
  saveReview(runKey(widgets), review([
    finding('src/cache.ts', 'Cache never expires', 'Entries live forever.', 'ttlMs: 60_000'),
    finding('src/cache.ts', 'Cache lacks limit', 'The cache is unbounded.'),
    finding('src/parse.ts', 'Cache parse', 'Parser caches input.', '   '),
  ]), { repo: 'acme/widgets', number: 1 });
  saveReview(runKey(api), review([
    finding('src/cache.ts', 'Stale cache key', 'The key ignores the tenant.', 'key: tenant'),
  ]), { repo: 'acme/api', number: 2 });
  saveFindingStates('acme/widgets', [
    { url: 'https://github.com/acme/widgets/pull/1#discussion_r1', path: 'src/cache.ts', title: 'Cache never expires', resolved: true, lineChanged: false, state: 'addressed' },
    { url: 'https://github.com/acme/widgets/pull/1#discussion_r2', path: 'src/cache.ts', title: 'Cache lacks limit', resolved: false, lineChanged: false, state: 'open' },
  ]);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function searchTool(): McpTool {
  const tool = reviewTools({ repositories: async () => [], jobs: async () => jobs })
    .find((candidate) => candidate.name === 'search_opengreptile_comments');
  if (!tool) throw new Error('search tool missing');
  return tool;
}

/** Applies the zod defaults the MCP server applies before calling the handler. */
const search = (args: Record<string, unknown>) => {
  const tool = searchTool();
  return tool.handler(z.object(tool.input).parse(args)) as Promise<{
    matches: Array<{ title: string; addressed: boolean; owner: string | null; repo: string | null; path: string }>;
    truncated: boolean;
    summary?: {
      total: number;
      addressed: number;
      unaddressed: number;
      withSuggestions: number;
      unaddressedByFile: Array<{ filePath: string; unaddressed: number }>;
      unaddressedByRepository: Array<{ repository: string | null; unaddressed: number }>;
    };
  }>;
};

describe('search_opengreptile_comments reports', () => {
  it('MCP-32 counts withSuggestions as unaddressed matches that carry a suggested fix', async () => {
    const result = await search({ query: 'cache' });
    expect(result.matches.map((match) => match.title)).toEqual(['Cache lacks limit', 'Cache parse', 'Stale cache key']);
    expect(result.summary?.total).toBe(4);
    expect(result.summary?.addressed).toBe(1);
    expect(result.summary?.unaddressed).toBe(3);
    // The addressed finding has a suggestion and the whitespace-only suggestion does not count.
    expect(result.summary?.withSuggestions).toBe(1);
  });

  it('MCP-33 groups unaddressed comments by filePath with the most first', async () => {
    const result = await search({ query: 'cache' });
    expect(result.summary?.unaddressedByFile).toEqual([
      { filePath: 'src/cache.ts', unaddressed: 2 },
      { filePath: 'src/parse.ts', unaddressed: 1 },
    ]);
  });

  it('MCP-34 counts unaddressed comments per repository', async () => {
    const result = await search({ query: 'cache' });
    expect(result.summary?.unaddressedByRepository).toEqual([
      { repository: 'acme/widgets', unaddressed: 2 },
      { repository: 'acme/api', unaddressed: 1 },
    ]);
    const perRepository = result.summary?.unaddressedByRepository.reduce((sum, entry) => sum + entry.unaddressed, 0);
    expect(perRepository).toBe(result.summary?.unaddressed);
  });

  it('MCP-63 hides addressed findings unless includeAddressed or addressed is set', async () => {
    const hidden = await search({ query: 'cache' });
    expect(hidden.matches.some((match) => match.addressed)).toBe(false);
    const included = await search({ query: 'cache', includeAddressed: true });
    expect(included.matches.map((match) => match.title)).toEqual(['Cache never expires', 'Cache lacks limit', 'Cache parse', 'Stale cache key']);
    const onlyAddressed = await search({ query: 'cache', addressed: true });
    expect(onlyAddressed.matches.map((match) => match.title)).toEqual(['Cache never expires']);
    const onlyOpen = await search({ query: 'cache', addressed: false });
    expect(onlyOpen.matches.map((match) => match.title)).toEqual(['Cache lacks limit', 'Cache parse', 'Stale cache key']);
  });

  it('MCP-63 filters matches by filePath and hasSuggestion', async () => {
    const byFile = await search({ query: 'cache', filePath: 'src/cache.ts', includeAddressed: true });
    expect(byFile.matches.map((match) => match.title)).toEqual(['Cache never expires', 'Cache lacks limit', 'Stale cache key']);
    const withFix = await search({ query: 'cache', hasSuggestion: true, includeAddressed: true });
    expect(withFix.matches.map((match) => match.title)).toEqual(['Cache never expires', 'Stale cache key']);
    const withoutFix = await search({ query: 'cache', hasSuggestion: false });
    expect(withoutFix.matches.map((match) => match.title)).toEqual(['Cache lacks limit', 'Cache parse']);
  });

  it('MCP-63 filters by createdAfter and omits the summary when nothing matches', async () => {
    const earlier = await search({ query: 'cache', createdAfter: '2000-01-01T00:00:00.000Z' });
    expect(earlier.summary?.total).toBe(4);
    const later = await search({ query: 'cache', createdAfter: '2999-01-01T00:00:00.000Z' });
    expect(later).toEqual({ matches: [], truncated: false });
  });

  it('MCP-63 rejects a createdAfter that is not ISO 8601', () => {
    const tool = searchTool();
    expect(() => z.object(tool.input).parse({ query: 'cache', createdAfter: 'yesterday' })).toThrow();
  });
});

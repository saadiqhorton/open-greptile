import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { saveReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { reviewTools } from './reviews.ts';
import type { McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

let search: (args: Record<string, unknown>) => Promise<{ matches: Array<{ jobId: string; owner: string | null; repo: string | null; number: number | null }>; truncated: boolean }>;

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-search-'));
  // A review saved for a pull request whose job has aged off the coordinator's full list of newest jobs.
  saveReview('gone-job:1', {
    findings: [{ path: 'src/a.ts', line: 4, severity: 'high', title: 'Token leaks into logs', body: 'The token is printed.' }],
    outsideDiff: [],
  } as unknown as StoredReview, { repo: 'acme/app', number: 7 });
  const newest = Array.from({ length: 100 }, (_, index) => ({ id: `job-${index}`, generation: 1, status: 'completed' }) as unknown as Job);
  const deps = { jobs: async () => newest } as unknown as McpDeps;
  const tool = reviewTools(deps).find((candidate) => candidate.name === 'search_opengreptile_comments');
  if (!tool) throw new Error('search tool missing');
  search = (args) => tool.handler(args) as ReturnType<typeof search>;
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('MCP-30 search_opengreptile_comments covers every stored review', () => {
  it('MCP-30 finds a finding in a stored review whose job is no longer among the coordinator jobs', async () => {
    const result = await search({ query: 'token leaks' });
    expect(result.truncated).toBe(false);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]).toMatchObject({ jobId: 'gone-job:1', owner: 'acme', repo: 'app', number: 7 });
  });
});

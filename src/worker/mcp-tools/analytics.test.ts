import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ReviewResult } from '../../review/types.ts';
import { initializeStore, saveReview } from '../store.ts';
import type { Job, PullRequestState } from '../types.ts';
import { analyticsTools } from './analytics.ts';
import { McpToolError, type McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-analytics-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

type Seed = { id: string; repo: string; number: number; author: string; pullState: PullRequestState; createdAt: string; severities: Array<'P0' | 'P1' | 'P2'> };

/** Stores a completed review job and its stored result, keyed the way the worker keys reviews (`id:generation`). */
function seed({ id, repo, number, author, pullState, createdAt, severities }: Seed): Job {
  const [owner, name] = repo.split('/') as [string, string];
  const job: Job = {
    id,
    generation: 1,
    owner,
    repo: name,
    number,
    head: `${id}-head`,
    installationId: 1,
    status: 'completed',
    pullState,
    createdAt: Date.parse(createdAt),
    author,
    title: `PR ${number}`,
  };
  const result = {
    summary: 'Seeded.',
    verdict: severities.length > 0 ? 'findings' : 'clean',
    confidence: 1,
    filesReviewed: 1,
    outsideDiff: [],
    findings: severities.map((severity, index) => ({
      path: 'src/app.ts',
      line: index + 1,
      side: 'RIGHT' as const,
      severity,
      title: `Finding ${index + 1} on ${id}`,
      body: 'Seeded finding.',
    })),
  } satisfies ReviewResult;
  saveReview(`${job.id}:${job.generation}`, result, { repo, number });
  return job;
}

const deps: McpDeps = { repositories: async () => [], jobs: async () => jobs };
let jobs: Job[] = [];

async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = analyticsTools(deps).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(z.object(tool.input).parse(args));
}

describe('analyticsTools', () => {
  it('MCP-21 get_analytics_overview returns summary with period-over-period change, chart series and rankings', async () => {
    jobs = [
      // Previous window (2026-12-13 to 2026-12-16): one review with one P2 finding.
      seed({ id: 'prev-1', repo: 'acme/app', number: 6, author: 'bob', pullState: 'open', createdAt: '2026-12-14T09:00:00Z', severities: ['P2'] }),
      // Window (2026-12-17 to 2026-12-20): two reviews, three findings, one merged pull request.
      seed({ id: 'cur-1', repo: 'acme/app', number: 8, author: 'bob', pullState: 'open', createdAt: '2026-12-20T10:00:00Z', severities: ['P1'] }),
      seed({ id: 'cur-2', repo: 'acme/tools', number: 2, author: 'alice', pullState: 'merged', createdAt: '2026-12-18T10:00:00Z', severities: ['P0', 'P2'] }),
      // Outside both windows.
      seed({ id: 'old-1', repo: 'acme/app', number: 1, author: 'carol', pullState: 'merged', createdAt: '2026-11-01T10:00:00Z', severities: ['P1'] }),
    ];

    const overview = await call('get_analytics_overview', { from: '2026-12-17', to: '2026-12-20' }) as {
      from: string;
      to: string;
      previousPeriod: { from: string; to: string };
      summary: Record<string, { current: number | null; previous: number | null; change: number | null }>;
      chart: { days: Array<{ date: string; reviews: number; findings: Record<string, number> }> };
      rankings: {
        repositories: Array<{ repository: string; reviews: number; findings: number }>;
        contributors: Array<{ author: string; pullRequests: number }>;
        pullRequests: Array<{ repository: string; number: number; findings: number }>;
      };
    };

    expect(overview.from).toBe('2026-12-17');
    expect(overview.to).toBe('2026-12-20');
    expect(overview.previousPeriod).toEqual({ from: '2026-12-13', to: '2026-12-16' });
    expect(overview.summary.reviews).toEqual({ current: 2, previous: 1, change: 1 });
    expect(overview.summary.findings).toEqual({ current: 3, previous: 1, change: 2 });
    expect(overview.summary.pullRequests).toEqual({ current: 2, previous: 1, change: 1 });
    expect(overview.summary.repositories).toEqual({ current: 2, previous: 1, change: 1 });

    expect(overview.chart.days.map((day) => day.date)).toEqual(['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
    expect(overview.chart.days[1]!.findings).toEqual({ P0: 1, P1: 0, P2: 1 });
    expect(overview.chart.days[3]!.findings).toEqual({ P0: 0, P1: 1, P2: 0 });

    // Ranked by findings, most first: acme/tools has two findings, acme/app one.
    expect(overview.rankings.repositories.map((row) => row.repository)).toEqual(['acme/tools', 'acme/app']);
    expect(overview.rankings.contributors).toEqual([{ author: 'alice', pullRequests: 1, repositories: ['acme/tools'] }]);
    expect(overview.rankings.pullRequests.map((row) => [row.repository, row.number, row.findings])).toEqual([
      ['acme/tools', 2, 2],
      ['acme/app', 8, 1],
    ]);
  });

  it('MCP-21 get_analytics_overview rejects a range whose start is after its end', async () => {
    try {
      await call('get_analytics_overview', { from: '2026-12-20', to: '2026-12-17' });
      throw new Error('did not fail');
    } catch (error) {
      expect(error).toBeInstanceOf(McpToolError);
      expect((error as McpToolError).code).toBe('bad_request');
    }
  });
});

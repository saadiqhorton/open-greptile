import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ReviewResult } from '../../review/types.ts';
import { initializeStore, saveReview } from '../store.ts';
import type { Job, PullRequestState } from '../types.ts';
import { analyticsTools } from './analytics.ts';
import type { McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-analytics-filters-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

interface Seed {
  id: string;
  repo: string;
  number: number;
  author: string;
  pullState: PullRequestState;
  createdAt: string;
  findings: Array<{ severity: 'P0' | 'P1' | 'P2'; category?: string }>;
}

/** Stores a completed review job and its stored findings, keyed the way the worker keys reviews (`id:generation`). */
function seed({ id, repo, number, author, pullState, createdAt, findings }: Seed): Job {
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
    verdict: 'findings',
    confidence: 1,
    filesReviewed: 1,
    outsideDiff: [],
    findings: findings.map((finding, index) => ({
      path: 'src/app.ts',
      line: index + 1,
      side: 'RIGHT' as const,
      severity: finding.severity,
      ...(finding.category === undefined ? {} : { category: finding.category }),
      title: `Finding ${index + 1} on ${id}`,
      body: 'Seeded finding.',
    })),
  } satisfies ReviewResult;
  saveReview(`${job.id}:${job.generation}`, result, { repo, number });
  return job;
}

const jobs: Job[] = [
  seed({ id: 'filters-web-1', repo: 'acme/web', number: 1, author: 'alice', pullState: 'open', createdAt: '2026-12-18T10:00:00Z', findings: [{ severity: 'P0', category: 'security' }, { severity: 'P2' }] }),
  seed({ id: 'filters-api-2', repo: 'acme/api', number: 2, author: 'bob', pullState: 'merged', createdAt: '2026-12-19T10:00:00Z', findings: [{ severity: 'P1' }] }),
];

const deps: McpDeps = { repositories: async () => [], jobs: async () => jobs };

async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = analyticsTools(deps).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(z.object(tool.input).parse(args));
}

describe('list_analytics_filter_options', () => {
  it('MCP-22 list_analytics_filter_options lists the repositories and authors in the stored data and matches a query', async () => {
    const repositories = await call('list_analytics_filter_options', { filter: 'repository' });
    expect(repositories).toMatchObject({ filter: 'repository', options: ['acme/api', 'acme/web'], total: 2 });
    expect(await call('list_analytics_filter_options', { filter: 'author', query: 'AL' })).toMatchObject({ options: ['alice'], total: 1 });
  });

  it('MCP-48 list_analytics_filter_options pages repositories with limit and offset and returns no teams', async () => {
    expect(await call('list_analytics_filter_options', { filter: 'repository', limit: 1, offset: 1 })).toMatchObject({ options: ['acme/web'], total: 2, limit: 1, offset: 1 });
    expect(await call('list_analytics_filter_options', { filter: 'team' })).toMatchObject({ filter: 'team', options: [], total: 0 });
  });
});

describe('list_analytics_findings', () => {
  it('MCP-23 list_analytics_findings totals P0, P1 and P2 and security findings with a daily trend', async () => {
    const result = await call('list_analytics_findings', { from: '2026-12-17', to: '2026-12-20' }) as {
      totals: unknown;
      trend: Array<{ date: string; P0: number; P1: number; P2: number; security: number }>;
    };
    expect(result.totals).toEqual({ findings: 3, severities: { P0: 1, P1: 1, P2: 1 }, security: 1, open: 3, addressed: 0 });
    expect(result.trend.find((day) => day.date === '2026-12-18')).toMatchObject({ P0: 1, P1: 0, P2: 1, security: 1 });
    expect(result.trend.find((day) => day.date === '2026-12-19')).toMatchObject({ P1: 1 });
  });

  it('filters findings by severities, security, repository and search', async () => {
    expect(await call('list_analytics_findings', { from: '2026-12-17', to: '2026-12-20', severities: ['P0', 'P1'] }))
      .toMatchObject({ total: 2, totals: { findings: 2 } });
    expect(await call('list_analytics_findings', { from: '2026-12-17', to: '2026-12-20', security: true }))
      .toMatchObject({ total: 1, findings: [{ repository: 'acme/web', severity: 'P0', security: true }] });
    expect(await call('list_analytics_findings', { from: '2026-12-17', to: '2026-12-20', repositoryNames: ['acme/api'] }))
      .toMatchObject({ total: 1 });
    expect(await call('list_analytics_findings', { from: '2026-12-17', to: '2026-12-20', statuses: ['addressed'] }))
      .toMatchObject({ total: 0 });
    expect(await call('list_analytics_findings', { from: '2026-12-17', to: '2026-12-20', search: 'filters-api' }))
      .toMatchObject({ total: 1 });
  });

  it('rejects an empty severities list at the input schema', () => {
    const tool = analyticsTools(deps).find((candidate) => candidate.name === 'list_analytics_findings');
    expect(z.object(tool!.input).safeParse({ severities: [] }).success).toBe(false);
  });
});

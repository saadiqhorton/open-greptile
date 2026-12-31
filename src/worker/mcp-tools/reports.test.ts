import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ReviewResult } from '../../review/types.ts';
import { saveFindingStates, saveReview } from '../store.ts';
import type { Job, PullRequestState } from '../types.ts';
import { reportTools } from './reports.ts';
import type { McpDeps, McpTool } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const DAY_MS = 24 * 60 * 60 * 1000;
const runKey = (job: Job) => `${job.id}:${job.generation}`;

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'number' | 'owner' | 'repo'>): Job {
  return {
    generation: 1,
    head: 'a'.repeat(40),
    installationId: 7,
    status: 'completed',
    pullState: 'open',
    createdAt: Date.now(),
    author: 'alice',
    title: `PR ${overrides.number}`,
    ...overrides,
  };
}

const finding = (title: string) => ({ path: 'src/app.ts', line: 12, severity: 'P1' as const, title, body: 'Seeded.', side: 'RIGHT' as const });

function review(findings: ReviewResult['findings']): ReviewResult {
  return { summary: 'Summary', verdict: 'findings', confidence: 4, findings, outsideDiff: [], filesReviewed: 1 };
}

// Open and old: two of three comments unaddressed.
const webOld = job({ id: 'report-web-1', owner: 'Acme', repo: 'Web', number: 1, createdAt: Date.now() - 30 * DAY_MS });
// Open and recent: one comment, unaddressed.
const apiRecent = job({ id: 'report-api-2', owner: 'Acme', repo: 'API', number: 2, createdAt: Date.now() - 2 * DAY_MS });
// Open and old, but every comment is addressed.
const webClean = job({ id: 'report-web-4', owner: 'Acme', repo: 'Web', number: 4, createdAt: Date.now() - 40 * DAY_MS });
// Merged: left out of every open-PR report.
const apiMerged = job({ id: 'report-api-3', owner: 'Acme', repo: 'API', number: 3, pullState: 'merged', createdAt: Date.now() - 50 * DAY_MS });
const jobs = [webOld, apiRecent, webClean, apiMerged];

const deps: McpDeps = { repositories: async () => [], jobs: async () => jobs };
let dataDir: string;

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-reports-'));
  state.dataDir = dataDir;
  saveReview(runKey(webOld), review([finding('Old addressed'), finding('Old open one'), finding('Old open two')]), { repo: 'acme/web', number: 1 });
  saveReview(runKey(apiRecent), review([finding('Recent open')]), { repo: 'acme/api', number: 2 });
  saveReview(runKey(webClean), review([finding('Clean addressed')]), { repo: 'acme/web', number: 4 });
  saveReview(runKey(apiMerged), review([finding('Merged open')]), { repo: 'acme/api', number: 3 });
  saveFindingStates('acme/web', [
    { url: 'https://github.com/acme/web/pull/1#discussion_r1', path: 'src/app.ts', title: 'Old addressed', resolved: true, lineChanged: false, state: 'addressed' },
    { url: 'https://github.com/acme/web/pull/1#discussion_r2', path: 'src/app.ts', title: 'Old open one', resolved: false, lineChanged: false, state: 'open' },
    { url: 'https://github.com/acme/web/pull/4#discussion_r3', path: 'src/app.ts', title: 'Clean addressed', resolved: true, lineChanged: false, state: 'addressed' },
  ]);
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function tool(name: string): McpTool {
  const found = reportTools(deps).find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const parsed = z.object(tool(name).input).parse(args);
  return tool(name).handler(parsed);
}

describe('report tools', () => {
  it('MCP-35 review_completion_rate counts addressed OpenGreptile comments across open pull requests', async () => {
    const report = await call('review_completion_rate') as { openPullRequests: number; comments: number; addressed: number; unaddressed: number; completionRate: number };
    expect(report).toMatchObject({ openPullRequests: 3, comments: 5, addressed: 2, unaddressed: 3, completionRate: 0.4 });
  });

  it('MCP-36 list_stale_pull_requests lists open pull requests older than the age that still have unaddressed comments', async () => {
    const stale = await call('list_stale_pull_requests') as { olderThanDays: number; total: number; pullRequests: Array<{ owner: string; repo: string; number: number; ageDays: number; unaddressed: number }> };
    expect(stale.olderThanDays).toBe(14);
    expect(stale.total).toBe(1);
    expect(stale.pullRequests).toMatchObject([{ owner: 'Acme', repo: 'Web', number: 1, ageDays: 30, unaddressed: 2 }]);
    expect(await call('list_stale_pull_requests', { olderThanDays: 1 })).toMatchObject({ total: 2 });
  });

  it('MCP-37 weekly_open_pr_summary lists every open pull request with age, review status and unaddressed count', async () => {
    const summary = await call('weekly_open_pr_summary') as { openPullRequests: number; pullRequests: Array<{ number: number; title: string; author: string; ageDays: number; reviewStatus: string; unaddressed: number }> };
    expect(summary.openPullRequests).toBe(3);
    expect(summary.pullRequests.map((pull) => pull.number)).toEqual([1, 2, 4]);
    expect(summary.pullRequests[0]).toMatchObject({ title: 'PR 1', author: 'alice', ageDays: 30, reviewStatus: 'completed', unaddressed: 2 });
  });
});

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Job } from '../types.ts';
import { pullRequestTools } from './pull-requests.ts';
import type { McpDeps, McpTool } from './types.ts';

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'number' | 'createdAt'>): Job {
  return {
    generation: 1,
    owner: 'acme',
    repo: 'api',
    head: `${overrides.id}-sha`,
    installationId: 1,
    status: 'completed',
    ...overrides,
  };
}

const jobs: Job[] = [
  job({ id: 'j1', number: 1, createdAt: 100, title: 'Add cache', author: 'alice', pullState: 'open', baseBranch: 'main' }),
  job({ id: 'j2', number: 1, createdAt: 300, title: 'Add cache', author: 'alice', pullState: 'merged', baseBranch: 'main' }),
  job({ id: 'j3', number: 2, createdAt: 200, title: 'Fix login', author: 'bob-dev', pullState: 'closed', baseBranch: 'release' }),
  job({ id: 'j4', number: 3, createdAt: 50, owner: 'other', repo: 'web', title: 'Refresh UI', author: 'alice', pullState: 'open', baseBranch: 'main' }),
];

const deps = { repositories: async () => [], jobs: async () => jobs } as unknown as McpDeps;

function tool(name: string): McpTool {
  const found = pullRequestTools(deps).find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found;
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const found = tool(name);
  return found.handler(z.object(found.input).parse(args));
}

type Listed = { pullRequests: Array<{ owner: string; repo: string; number: number; state: string | null; authorLogin: string | null; defaultBranch: string | null }>; total: number };

describe('list_pull_requests and list_merge_requests', () => {
  it('exposes list_merge_requests as an alias of list_pull_requests', async () => {
    expect(pullRequestTools(deps).map((candidate) => candidate.name)).toEqual(['list_pull_requests', 'list_merge_requests']);
    expect(await call('list_merge_requests')).toEqual(await call('list_pull_requests'));
    expect(tool('list_pull_requests').readOnly).toBe(true);
  });

  it('MCP-28 lists one row per pull request using its newest job and filters by author and state', async () => {
    const all = await call('list_pull_requests') as Listed;
    expect(all.total).toBe(3);
    expect(all.pullRequests.map((row) => `${row.owner}/${row.repo}#${row.number}`)).toEqual(['acme/api#1', 'acme/api#2', 'other/web#3']);
    expect(all.pullRequests[0]).toMatchObject({ state: 'merged', authorLogin: 'alice', defaultBranch: 'main' });
    const byAuthor = await call('list_pull_requests', { authorLogin: 'BOB' }) as Listed;
    expect(byAuthor.pullRequests.map((row) => row.number)).toEqual([2]);
    const merged = await call('list_pull_requests', { state: 'merged' }) as Listed;
    expect(merged.pullRequests.map((row) => row.number)).toEqual([1]);
  });

  it('MCP-56 filters by name remoteUrl and defaultBranch and pages with limit and offset', async () => {
    const byName = await call('list_merge_requests', { name: 'acme/api' }) as Listed;
    expect(byName.total).toBe(2);
    const byUrl = await call('list_pull_requests', { remoteUrl: 'https://github.com/other/web.git' }) as Listed;
    expect(byUrl.pullRequests.map((row) => row.repo)).toEqual(['web']);
    const byBranch = await call('list_pull_requests', { defaultBranch: 'release' }) as Listed;
    expect(byBranch.pullRequests.map((row) => row.number)).toEqual([2]);
    const page = await call('list_pull_requests', { limit: 1, offset: 1 }) as Listed;
    expect(page.total).toBe(3);
    expect(page.pullRequests.map((row) => row.number)).toEqual([2]);
  });

  it('rejects a remoteUrl that is not a GitHub repository URL', async () => {
    expect(await call('list_pull_requests', { remoteUrl: 'gitlab.com/acme/api' })).toEqual({ error: 'remoteUrl must look like github.com/owner/repo' });
  });

  it('caps the page size at 100 and defaults it to 20', async () => {
    expect(z.object(tool('list_pull_requests').input).safeParse({ limit: 101 }).success).toBe(false);
    const page = await call('list_pull_requests') as Listed & { limit: number };
    expect(page.limit).toBe(20);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Job } from '../types.ts';
import { reviewTools } from './reviews.ts';
import { McpToolError, type McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

function job(overrides: Partial<Job> & Pick<Job, 'id' | 'number' | 'owner' | 'repo' | 'status' | 'createdAt'>): Job {
  return { generation: 1, head: 'a'.repeat(40), installationId: 7, ...overrides };
}

const jobs: Job[] = [
  job({ id: 'list-web-1', owner: 'Acme', repo: 'Web', number: 1, status: 'running', createdAt: 4_000 }),
  job({ id: 'list-web-2', owner: 'Acme', repo: 'Web', number: 2, status: 'completed', createdAt: 3_000 }),
  job({ id: 'list-api-2', owner: 'Acme', repo: 'API', number: 2, status: 'failed', createdAt: 2_000 }),
  job({ id: 'list-web-3', owner: 'Acme', repo: 'Web', number: 3, status: 'queued', createdAt: 1_000 }),
];

const deps: McpDeps = { repositories: async () => [], jobs: async () => jobs };

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-review-filters-'));
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

async function call(args: Record<string, unknown>) {
  const tool = reviewTools(deps).find((candidate) => candidate.name === 'list_code_reviews');
  if (!tool) throw new Error('no list_code_reviews');
  return tool.handler(z.object(tool.input).parse(args));
}

describe('list_code_reviews filters', () => {
  it('filters by remoteUrl and mergeRequestKey, and requires a repository with mergeRequestKey', async () => {
    expect(await call({ remoteUrl: 'github.com/acme/web', mergeRequestKey: '2' })).toMatchObject({ reviews: [{ id: 'list-web-2' }] });
    expect(await call({ remoteUrl: 'github.com/acme/web' })).toMatchObject({ reviews: [{ id: 'list-web-1' }, { id: 'list-web-2' }, { id: 'list-web-3' }] });
    await expect(call({ mergeRequestKey: '2' })).rejects.toBeInstanceOf(McpToolError);
    await expect(call({ remoteUrl: 'gitlab.com/acme/web' })).rejects.toMatchObject({ code: 'bad_request' });
  });

  it('pages with a numeric cursor and returns nextCursor until the last page', async () => {
    const first = await call({ pageSize: 2 }) as { reviews: Array<{ id: string }>; nextCursor: string | null };
    expect(first.reviews.map((review) => review.id)).toEqual(['list-web-1', 'list-web-2']);
    expect(first.nextCursor).toBe('2');
    const second = await call({ pageSize: 2, cursor: first.nextCursor ?? undefined }) as { reviews: Array<{ id: string }>; nextCursor: string | null };
    expect(second.reviews.map((review) => review.id)).toEqual(['list-api-2', 'list-web-3']);
    expect(second.nextCursor).toBeNull();
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { saveReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { commentTools, type CommentDeps, type PullComment } from './comments.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() {
    return state.dataDir;
  },
}));

const T1 = Date.parse('2026-01-10T00:00:00Z');
const job = { id: 'job-1', generation: 1, owner: 'acme', repo: 'app', number: 5, head: 'b'.repeat(40), installationId: 1, status: 'completed', createdAt: T1, title: 'Add login', author: 'ana', baseBranch: 'main', pullState: 'open' } as unknown as Job;
const reviewedSha = 'a'.repeat(40);
const stored = (commit?: { sha: string; url: string; message: string }) => ({
  findings: [
    { path: 'src/a.ts', line: 4, severity: 'high', title: 'Token leaks', body: 'body' },
    { path: 'src/a.ts', line: 9, severity: 'high', title: 'Second finding', body: 'body' },
  ],
  outsideDiff: [],
  ...(commit ? { commit } : {}),
}) as unknown as StoredReview;

async function addressed(fileChangedSince: CommentDeps['fileChangedSince']): Promise<boolean | undefined> {
  const deps = { repositories: async () => [], jobs: async () => [job], commitFiles: async () => [], fileChangedSince } as unknown as CommentDeps;
  const tool = commentTools(deps).find((entry) => entry.name === 'list_merge_request_comments')!;
  const { comments } = await tool.handler({ name: 'acme/app', remote: 'github', defaultBranch: 'main', prNumber: 5 }) as { comments: PullComment[] };
  return comments[0]?.addressed;
}

describe('a fix amended into the reviewed commit', () => {
  beforeAll(() => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-amend-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T1);
    saveReview('job-1:1', stored({ sha: reviewedSha, url: 'u', message: 'm' }), { repo: 'acme/app', number: 5 });
    vi.useRealTimers();
  });

  afterAll(() => {
    rmSync(state.dataDir, { recursive: true, force: true });
  });

  it('marks the comment addressed when its file differs from the reviewed commit', async () => {
    const compare = vi.fn(async () => true);
    expect(await addressed(compare)).toBe(true);
    expect(compare).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-1' }), 'src/a.ts', reviewedSha);
    // Two comments on one file at one commit make one comparison.
    expect(compare).toHaveBeenCalledTimes(1);
  });

  it('keeps the comment as it was when GitHub cannot answer, and still lists it', async () => {
    expect(await addressed(async () => { throw new Error('token request failed'); })).toBe(false);
  });

  it('keeps the comment open when the file is the same, as after a rebase', async () => {
    expect(await addressed(async () => false)).toBe(false);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { saveReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { commentTools, type CommentDeps, type PullComment } from '../mcp-tools/comments.ts';
import { parseRemoteUrl } from './routes.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({ get dataDir() { return state.dataDir; } }));

const finding = (line: number) => ({ path: 'src/a.ts', line, severity: 'P1', title: 'Missing check', body: 'No guard.' });

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-findings-runs-'));
  saveReview('job-1:1', { findings: [finding(3), finding(9)], outsideDiff: [] } as unknown as StoredReview, { repo: 'acme/app', number: 4 });
});

afterAll(() => rmSync(state.dataDir, { recursive: true, force: true }));

describe('comment and remote regressions', () => {
  it('lists both of two same-titled findings from one run', async () => {
    const jobs = [{ id: 'job-1', generation: 1, owner: 'acme', repo: 'app', number: 4, head: 'a'.repeat(40), status: 'completed', createdAt: 1 }] as unknown as Job[];
    const deps = { repositories: async () => [], jobs: async () => jobs, commitFiles: async () => [] } as unknown as CommentDeps;
    const list = commentTools(deps).find((tool) => tool.name === 'list_merge_request_comments')!;
    const result = (await list.handler({ name: 'acme/app', remote: 'github', defaultBranch: 'main', prNumber: 4 })) as { comments: PullComment[] };
    expect(result.comments.map((comment) => comment.lineStart)).toEqual([3, 9]);
  });

  it.each(['git@github.com:Acme/App.git', 'ssh://git@github.com/acme/app', 'https://github.com/acme/app.git', 'github.com/acme/app'])(
    'API-32 reads the git remote form %s',
    (remote) => expect(parseRemoteUrl(remote)).toEqual({ owner: 'acme', repo: 'app' }),
  );
});

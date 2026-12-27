import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { saveFindingStates, saveReview } from '../store.ts';
import type { Job, StoredReview } from '../types.ts';
import { commentTools, type CommentDeps, type PullComment } from './comments.ts';
import type { McpTool } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() {
    return state.dataDir;
  },
}));

const T1 = Date.parse('2026-01-10T00:00:00Z');
const T2 = Date.parse('2026-01-20T00:00:00Z');
const DAY = 86_400_000;
const head = 'a'.repeat(40);

const job = (id: string, number: number, overrides: Record<string, unknown> = {}) => ({
  id,
  generation: 1,
  owner: 'acme',
  repo: 'app',
  number,
  head,
  installationId: 1,
  status: 'completed',
  createdAt: T1,
  title: 'Add login',
  author: 'ana',
  baseBranch: 'main',
  pullState: 'open',
  ...overrides,
}) as unknown as Job;

const finding = (path: string, line: number, title: string, extra: Record<string, unknown> = {}) => ({
  path,
  line,
  severity: 'high',
  title,
  body: `${title} body`,
  ...extra,
});

const review = (inline: unknown[], outsideDiff: unknown[]) => ({ findings: inline, outsideDiff }) as unknown as StoredReview;

const pr7 = { name: 'acme/app', remote: 'github', defaultBranch: 'main', prNumber: 7 };

const commits = [{ sha: 'c1', committedAt: T1 + DAY, files: ['src/b.ts'] }];
const commitFiles = vi.fn(async (_job: Job, sinceMs: number) => commits.filter((commit) => commit.committedAt > sinceMs));

const jobs = [job('job-7', 7), job('job-9', 7, { createdAt: T2 }), job('job-10', 8)];
const deps = { repositories: async () => [], jobs: async () => jobs, commitFiles } as unknown as CommentDeps;

const tool = (name: string): McpTool => {
  const found = commentTools(deps).find((entry) => entry.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found;
};

const list = async (extra: Record<string, unknown> = {}) =>
  (await tool('list_merge_request_comments').handler({ ...pr7, ...extra })) as { comments: PullComment[] };

const byTitle = (comments: PullComment[], title: string, reviewId?: string) =>
  comments.find((comment) => comment.title === title && (reviewId === undefined || comment.reviewId === reviewId));

describe('comment tools', () => {
  beforeAll(() => {
    state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-comments-'));
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T1);
    saveReview('job-7:1', review([
      finding('src/a.ts', 4, 'Token leaks into logs', { suggestion: 'const token = redact(t);' }),
      finding('src/b.ts', 9, 'Unused import'),
      finding('src/c.ts', 2, 'Race', { suggestion: 'return 1;' }),
    ], [finding('src/d.ts', 0, 'Docs gap')]), { repo: 'acme/app', number: 7 });
    saveReview('job-10:1', review([finding('src/z.ts', 1, 'Other PR')], []), { repo: 'acme/app', number: 8 });
    saveFindingStates('acme/app', [{
      url: 'https://github.com/acme/app/pull/7#discussion_r1',
      path: 'src/a.ts',
      title: 'Token leaks into logs',
      resolved: true,
      lineChanged: false,
      state: 'addressed',
    }]);
    vi.setSystemTime(T2);
    saveReview('job-9:1', review([
      finding('src/b.ts', 9, 'Unused import', { suggestion: '   ' }),
    ], [finding('', 0, 'Summary nit')]), { repo: 'acme/app', number: 7 });
    vi.useRealTimers();
  });

  afterAll(() => {
    rmSync(state.dataDir, { recursive: true, force: true });
  });

  it('MCP-29 returns every comment on the named pull request and none from another', async () => {
    const { comments } = await list();
    expect(comments).toHaveLength(6);
    expect(comments.some((comment) => comment.title === 'Other PR')).toBe(false);
  });

  it('keeps the state of each of two same-titled threads by line', async () => {
    saveReview('job-30:1', review([finding('src/t.ts', 3, 'Same title'), finding('src/t.ts', 30, 'Same title')], []), { repo: 'acme/threads', number: 1 });
    const thread = { path: 'src/t.ts', title: 'Same title', lineChanged: false };
    saveFindingStates('acme/threads', [
      { ...thread, url: 'https://github.com/acme/threads/pull/1#discussion_r1', line: 3, resolved: true, state: 'addressed' },
      { ...thread, url: 'https://github.com/acme/threads/pull/1#discussion_r2', line: 30, resolved: false, state: 'open' },
    ]);
    const { comments } = await list({ name: 'acme/threads', prNumber: 1 });
    expect(comments.map((comment) => [comment.lineStart, comment.state])).toEqual([[3, 'addressed'], [30, 'open']]);
  });

  it('OUT-45 compares the reviewed head with the current head after a force push back', async () => {
    const returned = 'd'.repeat(40);
    const rows = [
      job('job-31', 2, { repo: 'pushed', head: returned, pullHead: returned, createdAt: T1 }),
      job('job-32', 2, { repo: 'pushed', head: 'e'.repeat(40), pullHead: returned, createdAt: T2 }),
    ];
    saveReview('job-31:1', { findings: [], outsideDiff: [], commit: { sha: returned, url: '', message: '' } } as unknown as StoredReview, { repo: 'acme/pushed', number: 2 });
    const found = commentTools({ ...deps, jobs: async () => rows }).find((entry) => entry.name === 'get_merge_request')!;
    const result = await found.handler({ ...pr7, name: 'acme/pushed', prNumber: 2 }) as { headSha: string; hasNewCommitsSinceReview: boolean };
    expect(result).toMatchObject({ headSha: returned, hasNewCommitsSinceReview: false });
  });

  it('MCP-57 filters openGreptileGenerated false to an empty list', async () => {
    expect((await list({ openGreptileGenerated: false })).comments).toEqual([]);
  });

  it('MCP-57 filters addressed true to the comments that are addressed', async () => {
    const { comments } = await list({ addressed: true });
    expect(comments.map((comment) => comment.title).sort()).toEqual(['Token leaks into logs', 'Unused import']);
    expect(comments.every((comment) => comment.addressed)).toBe(true);
  });

  it('MCP-57 createdAfter and createdBefore split the comments by the review that posted them', async () => {
    expect((await list({ createdAfter: '2026-01-15T00:00:00Z' })).comments).toHaveLength(2);
    expect((await list({ createdBefore: '2026-01-15T00:00:00Z' })).comments).toHaveLength(4);
  });

  it('MCP-57 rejects a remoteUrl that is not a GitHub repository', async () => {
    await expect(tool('list_merge_request_comments').handler({ ...pr7, remoteUrl: 'gitlab.com/acme/app' }))
      .rejects.toMatchObject({ code: 'bad_request' });
  });

  it('MCP-57 reports not_found for a pull request with no job or review', async () => {
    await expect(tool('list_merge_request_comments').handler({ ...pr7, prNumber: 99 }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it('MCP-55 reports not_found when defaultBranch is not the branch the pull request targets', async () => {
    await expect(tool('get_merge_request').handler({ ...pr7, defaultBranch: 'develop' }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it('OUT-1 marks a comment addressed when a later commit modified its file', async () => {
    const { comments } = await list();
    expect(byTitle(comments, 'Unused import', 'job-7')?.addressed).toBe(true);
  });

  it('OUT-1 keeps a comment unaddressed when the only commit touching its file came before it', async () => {
    const { comments } = await list();
    expect(byTitle(comments, 'Unused import', 'job-9')?.addressed).toBe(false);
  });

  it('OUT-1 marks a comment addressed when its finding was resolved', async () => {
    const { comments } = await list();
    const token = byTitle(comments, 'Token leaks into logs');
    expect(token?.addressed).toBe(true);
    expect(token?.state).toBe('addressed');
  });

  it('OUT-2 gives an inline comment its file path and line range', async () => {
    const { comments } = await list();
    const race = byTitle(comments, 'Race');
    expect(race).toMatchObject({ filePath: 'src/c.ts', lineStart: 2, lineEnd: 2 });
  });

  it('OUT-2 gives a PR-level comment a null filePath and null line range', async () => {
    const { comments } = await list();
    expect(byTitle(comments, 'Summary nit')).toMatchObject({ filePath: null, lineStart: null, lineEnd: null });
  });

  it('OUT-2 gives an outside-diff comment with no line a null line range', async () => {
    const { comments } = await list();
    expect(byTitle(comments, 'Docs gap')).toMatchObject({ filePath: 'src/d.ts', lineStart: null, lineEnd: null });
  });

  it('OUT-3 sets hasSuggestion only where the finding carries a non-blank fix', async () => {
    const { comments } = await list();
    expect(byTitle(comments, 'Token leaks into logs')?.hasSuggestion).toBe(true);
    expect(byTitle(comments, 'Race')?.hasSuggestion).toBe(true);
    expect(byTitle(comments, 'Unused import', 'job-9')?.hasSuggestion).toBe(false);
  });

  it('OUT-4 marks every comment isOpenGreptileComment true', async () => {
    const { comments } = await list();
    expect(comments.every((comment) => comment.isOpenGreptileComment === true)).toBe(true);
  });

  it('MCP-55 returns the pull request with comments, code reviews and reviewAnalysis', async () => {
    const result = (await tool('get_merge_request').handler(pr7)) as {
      title: string;
      remoteUrl: string;
      comments: PullComment[];
      codeReviews: Array<{ id: string }>;
      reviewAnalysis: { total: number; addressed: number; unaddressed: number; withSuggestions: number };
    };
    expect(result.title).toBe('Add login');
    expect(result.remoteUrl).toBe('github.com/acme/app');
    expect(result.comments).toHaveLength(6);
    expect(result.codeReviews.map((entry) => entry.id)).toEqual(['job-9', 'job-7']);
    expect(result.reviewAnalysis).toEqual({ total: 6, addressed: 2, unaddressed: 4, withSuggestions: 1 });
  });

  it('OUT-1 keeps the comments of earlier runs after a rerun, without repeats and with unique ids', async () => {
    vi.setSystemTime(T2 + DAY);
    saveReview('job-9:2', review([finding('src/d.ts', 3, 'Second run finding')], []), { repo: 'acme/app', number: 7 });
    const { comments } = await list();
    // The earlier run posted the threads that are still open; the rerun only adds what is new.
    const titles = comments.filter((comment) => comment.reviewId === 'job-9').map((comment) => comment.title);
    expect(titles).toContain('Second run finding');
    expect(titles.length).toBeGreaterThan(1);
    expect(new Set(comments.map((comment) => comment.id)).size).toBe(comments.length);
  });

  it('FIX-12 carries suggestedCode with the fix when hasSuggestion is true and null otherwise', async () => {
    const { comments } = await list();
    expect(byTitle(comments, 'Token leaks into logs')).toMatchObject({ hasSuggestion: true, suggestedCode: 'const token = redact(t);' });
    expect(byTitle(comments, 'Race')).toMatchObject({ hasSuggestion: true, suggestedCode: 'return 1;' });
    expect(byTitle(comments, 'Unused import', 'job-9')).toMatchObject({ hasSuggestion: false, suggestedCode: null });
    expect(byTitle(comments, 'Summary nit')).toMatchObject({ hasSuggestion: false, suggestedCode: null });
  });

  it('FIX-11 list_merge_request_comments with addressed false returns only the unaddressed comments', async () => {
    const all = await list();
    const unaddressed = await list({ addressed: false });
    expect(unaddressed.comments).toEqual(all.comments.filter((comment) => !comment.addressed));
    expect(unaddressed.comments.some((comment) => comment.title === 'Race')).toBe(true);
    expect(unaddressed.comments.some((comment) => comment.title === 'Token leaks into logs')).toBe(false);
  });

  it('FIX-11 list_merge_request_comments with openGreptileGenerated true and addressed false returns the unaddressed OpenGreptile comments', async () => {
    const all = await list();
    const generated = await list({ openGreptileGenerated: true, addressed: false });
    expect(generated.comments).toEqual(all.comments.filter((comment) => !comment.addressed));
  });

  it('FIX-13 marks a comment addressed when a later commit touched its file while its thread has no resolved state', async () => {
    const { comments } = await list();
    expect(byTitle(comments, 'Unused import', 'job-7')).toMatchObject({ addressed: true, state: null });
  });

  it('MCP-25 get_merge_request returns the pull request details with reviewAnalysis counts that add up', async () => {
    const result = (await tool('get_merge_request').handler(pr7)) as {
      name: string;
      prNumber: number;
      title: string;
      state: string | null;
      headSha: string | null;
      comments: PullComment[];
      reviewAnalysis: { total: number; addressed: number; unaddressed: number; withSuggestions: number };
    };
    expect(result).toMatchObject({ name: 'acme/app', prNumber: 7, title: 'Add login', state: 'open', headSha: head });
    expect(result.reviewAnalysis.total).toBe(result.comments.length);
    expect(result.reviewAnalysis.addressed + result.reviewAnalysis.unaddressed).toBe(result.reviewAnalysis.total);
    expect(result.reviewAnalysis.withSuggestions).toBe(result.comments.filter((comment) => !comment.addressed && comment.suggestedCode !== null).length);
  });

  const mergeRequest = async () => (await tool('get_merge_request').handler(pr7)) as {
    reviewCompleteness: string;
    hasNewCommitsSinceReview: boolean;
    addressedComments: PullComment[];
    unaddressedComments: PullComment[];
    reviewAnalysis: { addressed: number; total: number };
  };

  it('OUT-45 reports reviewCompleteness as the addressed count over the total OpenGreptile comments', async () => {
    const result = await mergeRequest();
    expect(result.reviewCompleteness).toBe(`${result.reviewAnalysis.addressed}/${result.reviewAnalysis.total} OpenGreptile comments addressed`);
  });

  it('OUT-45 splits the comments into addressed and unaddressed lists that together cover every comment', async () => {
    const result = await mergeRequest();
    expect(result.addressedComments.every((comment) => comment.addressed)).toBe(true);
    expect(result.unaddressedComments.every((comment) => !comment.addressed)).toBe(true);
    expect(result.addressedComments.length + result.unaddressedComments.length).toBe(result.reviewAnalysis.total);
  });

  it('OUT-45 sets hasNewCommitsSinceReview only when the newest stored review read another head', async () => {
    // No stored review of this pull request recorded a head yet, so nothing is reported as new.
    expect((await mergeRequest()).hasNewCommitsSinceReview).toBe(false);

    vi.useFakeTimers();
    vi.setSystemTime(T2 + 2 * DAY);
    saveReview('job-9:3', ({ findings: [], outsideDiff: [], commit: { sha: 'b'.repeat(40), url: '', message: '' } }) as unknown as StoredReview, { repo: 'acme/app', number: 7 });
    vi.useRealTimers();
    // The current head is the head of job-9, which is 'a' repeated.
    expect((await mergeRequest()).hasNewCommitsSinceReview).toBe(true);

    vi.useFakeTimers();
    vi.setSystemTime(T2 + 3 * DAY);
    saveReview('job-9:4', ({ findings: [], outsideDiff: [], commit: { sha: head, url: '', message: '' } }) as unknown as StoredReview, { repo: 'acme/app', number: 7 });
    vi.useRealTimers();
    expect((await mergeRequest()).hasNewCommitsSinceReview).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiProblem } from './problem.ts';
import {
  applyDiffOnBase,
  bareRepositoryPathFor,
  checkoutCommits,
  refusedReviewCreateRoutes,
  runCommitReview,
  type CommitFetcher,
} from './review-create-runtime.ts';

const state = vi.hoisted(() => ({ dataDir: '', providerUrl: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
  defaultProvider: 'ollama',
  getProvider: () => ({ kind: 'ollama', model: 'fixture', baseUrl: state.providerUrl }),
}));

const owner = 'acme';
const repo = 'widgets';
let remote = '';
let base = '';
let head = '';
let modelRequests: string[] = [];
let modelFindings: unknown[] = [];
let modelDiagram: string | null = null;
let server: Server;

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** Stands in for GitHub: fetches the named full commit ids from the temp remote into the worker's clone. */
const fetchFromRemote = vi.fn<CommitFetcher>(async ({ owner: o, repo: r, shas }) => {
  const path = bareRepositoryPathFor(o, r);
  mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '--bare', '--quiet', path]);
  git(path, 'fetch', '--quiet', remote, ...shas);
  return path;
});

beforeEach(async () => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-review-runtime-'));
  remote = join(state.dataDir, 'remote');
  mkdirSync(remote);
  git(remote, 'init', '--quiet');
  git(remote, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  writeFileSync(join(remote, 'app.ts'), 'export const size = 1;\n');
  git(remote, 'add', '-A');
  git(remote, 'commit', '--quiet', '-m', 'base');
  base = git(remote, 'rev-parse', 'HEAD');
  writeFileSync(join(remote, 'app.ts'), 'export const size = 2;\n');
  git(remote, 'add', '-A');
  git(remote, 'commit', '--quiet', '-m', 'head');
  head = git(remote, 'rev-parse', 'HEAD');

  modelRequests = [];
  modelFindings = [];
  modelDiagram = null;
  server = createServer(async (incoming, outgoing) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    modelRequests.push(Buffer.concat(chunks).toString());
    outgoing.setHeader('content-type', 'application/json');
    outgoing.end(JSON.stringify({ message: { content: JSON.stringify({ summary: 'Stub review.', findings: modelFindings, diagram: modelDiagram, draftTests: null }) } }));
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bad server address');
  state.providerUrl = 'http://127.0.0.1:' + address.port;
  fetchFromRemote.mockClear();
});

afterEach(async () => {
  server.closeAllConnections();
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('review-create runtime checkout', () => {
  it('resolves commit keys already in the clone without fetching', async () => {
    await fetchFromRemote({ owner, repo, shas: [base, head] });
    fetchFromRemote.mockClear();
    const result = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base.slice(0, 7), headCommitKey: head, signal: new AbortController().signal }, fetchFromRemote);
    expect(fetchFromRemote).not.toHaveBeenCalled();
    expect(result).toEqual({ repositoryPath: bareRepositoryPathFor(owner, repo), base, head });
  });

  it('fetches a missing full commit id from GitHub into the clone', async () => {
    const result = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: head, signal: new AbortController().signal }, fetchFromRemote);
    expect(fetchFromRemote).toHaveBeenCalledOnce();
    expect(result.base).toBe(base);
    expect(result.head).toBe(head);
  });

  it('refuses an abbreviated commit key that is missing from the clone', async () => {
    const attempt = checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: head.slice(0, 7), signal: new AbortController().signal }, fetchFromRemote);
    await expect(attempt).rejects.toMatchObject({ status: 422, type: 'commit_unavailable' });
    expect(fetchFromRemote).not.toHaveBeenCalled();
  });

  it('refuses a full commit id that GitHub does not have', async () => {
    const attempt = checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: 'd'.repeat(40), signal: new AbortController().signal }, fetchFromRemote);
    await expect(attempt).rejects.toThrow();
  });
});

describe('review-create runtime review', () => {
  it('checks out pushed commits by key and reviews them with no diff sent', async () => {
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: head, signal: new AbortController().signal }, fetchFromRemote);
    const result = await runCommitReview({ owner, repo, ...checked, instructions: null, signal: new AbortController().signal });
    expect(result.summary).toContain('Stub review.');
    expect(modelRequests.length).toBeGreaterThan(0);
    expect(modelRequests.join('\n')).toContain('app.ts');
  });

  it.each([['OUT-16', 'erDiagram\n  ORDER ||--o{ LINE_ITEM : contains'], ['OUT-17', 'classDiagram\n  Dog --|> Animal']])('%s keeps the diagram type the model chose through the engine', async (_row, source) => {
    modelDiagram = source;
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: head, signal: new AbortController().signal }, fetchFromRemote);
    const result = await runCommitReview({ owner, repo, ...checked, instructions: null, signal: new AbortController().signal });
    expect(result.diagram).toBe(source);
  });

  it('LEARN-1 keeps the comment type the model gave each finding', async () => {
    modelFindings = [{ path: 'app.ts', line: 1, side: 'RIGHT', severity: 'P1', category: 'style', nitpick: false, evidence: 'export const size = 2;', title: 'Name the unit', body: 'The size has no unit.', suggestion: null, suggestionIsReplacement: false }];
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: head, signal: new AbortController().signal }, fetchFromRemote);
    const result = await runCommitReview({ owner, repo, ...checked, instructions: null, signal: new AbortController().signal });
    expect(result.findings.map((finding) => finding.category)).toEqual(['style']);
  });

  it('passes the request instructions to the model', async () => {
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: head, signal: new AbortController().signal }, fetchFromRemote);
    await runCommitReview({ owner, repo, ...checked, instructions: 'Focus on the exported size constant.', signal: new AbortController().signal });
    expect(modelRequests.join('\n')).toContain('Focus on the exported size constant.');
  });
});

describe('review-create runtime DIFF (API-57)', () => {
  it('API-57 writes the diff onto the base commit in the clone and reviews that change', async () => {
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: base, signal: new AbortController().signal }, fetchFromRemote);
    const diff = git(remote, 'diff', base, head) + '\n';
    const applied = await applyDiffOnBase({ repositoryPath: checked.repositoryPath, base, diff, signal: new AbortController().signal });
    expect(git(checked.repositoryPath, 'show', `${applied}:app.ts`)).toBe('export const size = 2;');
    expect(git(checked.repositoryPath, 'rev-parse', `${applied}^`)).toBe(base);
  });

  it('API-57 refuses a diff that does not apply to the base commit', async () => {
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: base, headCommitKey: base, signal: new AbortController().signal }, fetchFromRemote);
    const diff = 'diff --git a/app.ts b/app.ts\n--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-export const size = 99;\n+export const size = 3;\n';
    const attempt = applyDiffOnBase({ repositoryPath: checked.repositoryPath, base, diff, signal: new AbortController().signal });
    await expect(attempt).rejects.toMatchObject({ status: 422, type: 'diff_not_applicable' });
  });
});

describe('review-create runtime demo mode', () => {
  it('refuses review creation with 409 before any checkout or model call', async () => {
    const [route] = refusedReviewCreateRoutes();
    expect(route.method).toBe('POST');
    await expect(route.handler({ key: '', params: {}, query: {}, body: undefined } as never)).rejects.toBeInstanceOf(ApiProblem);
    await expect(route.handler({ key: '', params: {}, query: {}, body: undefined } as never)).rejects.toMatchObject({ status: 409, type: 'demo_read_only' });
    expect(fetchFromRemote).not.toHaveBeenCalled();
    expect(modelRequests).toHaveLength(0);
  });
});

describe('review-create runtime tier', () => {
  /** Commits a config setting the effort on a base, then a change on top of it. */
  function configuredCommits(effort: string) {
    mkdirSync(join(remote, '.opengreptile'), { recursive: true });
    writeFileSync(join(remote, '.opengreptile', 'config.json'), JSON.stringify({ effort }));
    git(remote, 'add', '-A');
    git(remote, 'commit', '--quiet', '-m', 'config');
    const configured = git(remote, 'rev-parse', 'HEAD');
    writeFileSync(join(remote, 'app.ts'), 'export const size = 3;\n');
    git(remote, 'add', '-A');
    git(remote, 'commit', '--quiet', '-m', 'change');
    return { base: configured, head: git(remote, 'rev-parse', 'HEAD') };
  }

  it('TIER-1 an omitted tier uses the configured effort', async () => {
    const commits = configuredCommits('APEX');
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: commits.base, headCommitKey: commits.head, signal: new AbortController().signal }, fetchFromRemote);
    const result = await runCommitReview({ owner, repo, ...checked, instructions: null, signal: new AbortController().signal });
    expect(result.tier).toBe('APEX');
  });

  it('TIER-5 a requested tier replaces the configured effort', async () => {
    const commits = configuredCommits('APEX');
    const checked = await checkoutCommits({ owner, repo, repositoryId: '4242', baseCommitKey: commits.base, headCommitKey: commits.head, signal: new AbortController().signal }, fetchFromRemote);
    const result = await runCommitReview({ owner, repo, ...checked, requestedTier: { tier: 'BASE', source: 'api' }, instructions: null, signal: new AbortController().signal });
    expect(result.tier).toBe('BASE');
  });
});

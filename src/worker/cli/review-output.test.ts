import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ReviewResult } from '../../review/index.ts';
import type { CliContext } from './context.ts';
import { reviewsCommand } from './reviews.ts';
import { changedPathsBetween, heldBackSensitivePaths } from './review-sensitive.ts';
import { restReviewOf } from './rest-review.ts';

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const review = (overrides: Record<string, unknown>) => ({
  id: 'rev1', status: 'COMPLETED', owner: 'acme', repo: 'api', number: 7, head: 'deadbeef', createdAt: '2026-01-01T00:00:00Z', confidenceScore: 4, ...overrides,
});

/** A context whose fetch serves the given pages in request order and records each request URL. */
function pagedContext(pages: unknown[], extra: Partial<CliContext> = {}) {
  const requests: URL[] = [];
  const configDir = mkdtempSync(join(tmpdir(), 'og-review-out-'));
  roots.push(configDir);
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: 'https://api.example.test' }));
  const out: string[] = [];
  const err: string[] = [];
  const context: CliContext = {
    env: { OPENGREPTILE_API_KEY: 'test-key' },
    configDir,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      requests.push(url);
      const body = pages[requests.length - 1] ?? { items: [], nextCursor: null };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
    isTTY: false,
    ...extra,
  };
  return { context, requests, out, err };
}

describe('review output rows', () => {
  it('CLI-108 review list --json gives each item a result with the score once completed and null otherwise', async () => {
    const { context, out } = pagedContext([{ items: [review({}), review({ id: 'rev2', status: 'PENDING', confidenceScore: null })], nextCursor: null }]);
    expect(await reviewsCommand(['list', '--json'], context)).toBe(0);
    const body = JSON.parse(out.join(''));
    expect(body.items.map((item: { result: unknown }) => item.result)).toEqual([{ confidenceScore: 4 }, null]);
  });

  it('CLI-84 piped review list prints the next page hint on stderr and never asks', async () => {
    let asked = false;
    const { context, err } = pagedContext([{ items: [review({})], nextCursor: 'c2' }], {
      ask: async () => {
        asked = true;
        return '';
      },
    });
    expect(await reviewsCommand(['list'], context)).toBe(0);
    expect(asked).toBe(false);
    expect(err.join('')).toContain('opengreptile review list --cursor c2');
  });

  it('CLI-84 a terminal stops the review list at q without fetching another page', async () => {
    const { context, requests, err } = pagedContext([{ items: [review({})], nextCursor: 'c2' }], { isTTY: true, ask: async () => 'q' });
    expect(await reviewsCommand(['list'], context)).toBe(0);
    expect(requests).toHaveLength(1);
    expect(err.join('')).toBe('');
  });

  it('CLI-84 Enter at a terminal fetches the next page with its cursor', async () => {
    const { context, requests } = pagedContext(
      [{ items: [review({})], nextCursor: 'c2' }, { items: [review({ id: 'rev2' })], nextCursor: null }],
      { isTTY: true, ask: async () => '' },
    );
    expect(await reviewsCommand(['list'], context)).toBe(0);
    expect(requests.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'c2']);
  });

  it('CLI-86 restReviewOf gives the REST review shape with status tier and result', () => {
    const result = {
      summary: 'Looks fine.', verdict: 'findings', confidence: 4, filesReviewed: 1, outsideDiff: [],
      findings: [{ path: 'src/a.ts', line: 3, side: 'RIGHT', severity: 'medium', title: 'Off by one', body: 'Check the bound.' }],
    } as unknown as ReviewResult;
    expect(restReviewOf(result)).toEqual({
      status: 'COMPLETED',
      tier: 'BASE',
      result: {
        body: 'Looks fine.',
        confidenceScore: 4,
        findings: [{ filePath: 'src/a.ts', lineStart: 3, severity: 'medium', title: 'Off by one', body: 'Check the bound.' }],
        customRules: [],
        citations: [],
      },
    });
  });

  it('CLI-132 heldBackSensitivePaths names secret-looking files and keeps source files', () => {
    expect(heldBackSensitivePaths(['src/a.ts', '.env', 'deploy/service-account.json', 'keys/server.pem']))
      .toEqual(['.env', 'deploy/service-account.json', 'keys/server.pem']);
  });

  it('CLI-132 changedPathsBetween lists both names of a deleted secret file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'og-held-'));
    roots.push(dir);
    const git = (args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { cwd: dir, encoding: 'utf8' }).trim();
    git(['init', '-q']);
    writeFileSync(join(dir, '.env'), 'TOKEN=1\n');
    git(['add', '.env']);
    git(['commit', '-q', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    git(['rm', '-q', '.env']);
    writeFileSync(join(dir, 'notes.md'), 'notes\n');
    git(['add', 'notes.md']);
    git(['commit', '-q', '-m', 'head']);
    const head = git(['rev-parse', 'HEAD']);
    expect(changedPathsBetween(dir, base, head).sort()).toEqual(['.env', 'notes.md']);
  });
});

import { execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findingsCommand, reviewsCommand } from './reviews.ts';
import { repositoriesCommand } from './repositories.ts';
import { rulesCommand } from './rules.ts';
import { versionCommand } from './version.ts';
import type { CliContext } from './context.ts';

type Reply = { status: number; body: unknown };

let server: Server;
let origin: string;
let reply: (url: URL) => Reply;
let requests: URL[];
const roots: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://stub.test');
    requests.push(url);
    const answer = reply(url);
    res.writeHead(answer.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(answer.body));
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('stub server has no port');
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  reply = () => ({ status: 200, body: { items: [], nextCursor: null } });
});

/** A temp config dir that points at the stub, plus a context whose output is captured. */
function setup() {
  const configDir = mkdtempSync(join(tmpdir(), 'og-cli-'));
  roots.push(configDir);
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: origin }));
  const out: string[] = [];
  const err: string[] = [];
  const context: CliContext = {
    env: { OPENGREPTILE_API_KEY: 'test-key' },
    configDir,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch,
    isTTY: false,
  };
  return { context, out, err };
}

function gitRepo(originUrl: string): { dir: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), 'og-repo-'));
  roots.push(dir);
  const git = (args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git(['init', '-q']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '--allow-empty', '-q', '-m', 'init']);
  git(['remote', 'add', 'origin', originUrl]);
  return { dir, sha: git(['rev-parse', 'HEAD']) };
}

const review = (overrides: Record<string, unknown>) => ({
  id: 'rev1', status: 'COMPLETED', owner: 'acme', repo: 'api', number: 7, head: 'deadbeef', createdAt: '2026-01-01T00:00:00Z', confidenceScore: 4, ...overrides,
});

describe('remote CLI rows', () => {
  it('CLI-79 --version prints the package version', async () => {
    const { context, out } = setup();
    const manifest = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(await versionCommand([], context)).toBe(0);
    expect(out.join('')).toBe(`opengreptile ${manifest.version}\n`);
  });

  it('CLI-37 --cursor passes the token to fetch the next page of review and repository lists', async () => {
    const { context } = setup();
    expect(await reviewsCommand(['list', '--cursor', 'abc'], context)).toBe(0);
    expect(await repositoriesCommand(['list', '--cursor', 'def'], context)).toBe(0);
    expect(requests.map((url) => [url.pathname, url.searchParams.get('cursor')])).toEqual([
      ['/v1/code-reviews', 'abc'],
      ['/v1/repositories', 'def'],
    ]);
  });

  it('CLI-40 findings list --review-id prints each finding for the review', async () => {
    const { context, out } = setup();
    reply = () => ({
      status: 200,
      body: { items: [{ reviewId: 'rev1', filePath: 'a.ts', lineStart: 3, title: 'Null check', body: '', severity: 'HIGH' }], nextCursor: null },
    });
    expect(await findingsCommand(['list', '--review-id', 'rev1'], context)).toBe(0);
    expect(requests[0]!.searchParams.get('reviewId')).toBe('rev1');
    expect(out.join('')).toBe('HIGH\ta.ts:3\tNull check\n');
  });

  it('CLI-57 review list filters by --repository-id and --status', async () => {
    const { context, out, err } = setup();
    reply = (url) => {
      if (url.pathname === '/v1/repositories/42') return { status: 200, body: { id: '42', owner: 'acme', name: 'api', fullName: 'acme/api', remoteUrl: 'https://github.com/acme/api' } };
      return { status: 200, body: { items: [review({ id: 'mine' }), review({ id: 'theirs', owner: 'other', repo: 'thing' })], nextCursor: null } };
    };
    expect(await reviewsCommand(['list', '--repository-id', '42', '--status', 'COMPLETED'], context)).toBe(0);
    const listing = requests.find((url) => url.pathname === '/v1/code-reviews')!;
    expect(listing.searchParams.get('status')).toBe('COMPLETED');
    expect(out.join('')).toContain('mine');
    expect(out.join('')).not.toContain('theirs');
    expect(err.join('')).toBe('');
    expect(await reviewsCommand(['list', '--status', 'NOPE'], context)).toBe(2);
  });

  it('CLI-62 review status reports the review for the HEAD commit of the origin repository', async () => {
    const { context, out } = setup();
    const { dir, sha } = gitRepo('https://github.com/acme/api.git');
    reply = () => ({ status: 200, body: { items: [review({ id: 'rev-head', head: sha })], nextCursor: null } });
    expect(await reviewsCommand(['status', '--repo', dir], context)).toBe(0);
    expect(out.join('')).toBe(`Review rev-head for ${sha}: COMPLETED\n`);
  });

  it('CLI-110 review status exits 0 completed, 1 no review, 2 not a commit, 3 running, 4 failed', async () => {
    const { context } = setup();
    const { dir, sha } = gitRepo('git@github.com:acme/api.git');
    const statusFor = (status: string) => {
      reply = () => ({ status: 200, body: { items: status === 'NONE' ? [] : [review({ head: sha, status })], nextCursor: null } });
      return reviewsCommand(['status', '--repo', dir], context);
    };
    expect(await statusFor('COMPLETED')).toBe(0);
    expect(await statusFor('NONE')).toBe(1);
    expect(await reviewsCommand(['status', '--repo', dir, '--commit', 'no-such-ref'], context)).toBe(2);
    expect(await statusFor('REVIEWING_FILES')).toBe(3);
    expect(await statusFor('FAILED')).toBe(4);
  });

  it('CLI-22 review status exits 5 when the review was cancelled, and 1 for any other skip', async () => {
    const { context } = setup();
    const { dir, sha } = gitRepo('git@github.com:acme/api.git');
    const statusFor = (fields: { status: string; skipReason: string | null }) => {
      reply = () => ({ status: 200, body: { items: [review({ head: sha, ...fields })], nextCursor: null } });
      return reviewsCommand(['status', '--repo', dir], context);
    };
    expect(await statusFor({ status: 'SKIPPED', skipReason: 'CANCELLED' })).toBe(5);
    expect(await statusFor({ status: 'SKIPPED', skipReason: null })).toBe(1);
  });

  it('CLI-62 review status takes --commit and prints the review as --json', async () => {
    const { context, out } = setup();
    const { dir, sha } = gitRepo('https://github.com/acme/api.git');
    reply = () => ({ status: 200, body: { items: [review({ id: 'rev-json', head: sha })], nextCursor: null } });
    expect(await reviewsCommand(['status', '--repo', dir, '--commit', sha.slice(0, 7), '--json'], context)).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject({ id: 'rev-json', head: sha, status: 'COMPLETED' });
  });

  it('CLI-110 review status exits 1 when signed out or without an origin, and 2 outside git', async () => {
    const { context } = setup();
    const { dir } = gitRepo('https://github.com/acme/api.git');
    expect(await reviewsCommand(['status', '--repo', dir], { ...context, env: {} })).toBe(1);
    const { dir: noOrigin } = gitRepo('https://github.com/acme/api.git');
    execFileSync('git', ['-C', noOrigin, 'remote', 'remove', 'origin']);
    expect(await reviewsCommand(['status', '--repo', noOrigin], context)).toBe(1);
    const plain = mkdtempSync(join(tmpdir(), 'og-cli-plain-'));
    roots.push(plain);
    expect(await reviewsCommand(['status', '--repo', plain], context)).toBe(2);
  });

  it('CLI-109 review list shows a SCORE column and - when a review has no score', async () => {
    const { context, out } = setup();
    reply = () => ({ status: 200, body: { items: [review({ id: 'scored', confidenceScore: 4 }), review({ id: 'pending', status: 'PENDING', confidenceScore: null })], nextCursor: null } });
    expect(await reviewsCommand(['list'], context)).toBe(0);
    const lines = out.join('').split('\n');
    expect(lines[0]).toMatch(/^ID\tSTATUS\tSCORE\t/);
    expect(lines[1]).toMatch(/^scored\tCOMPLETED\t4\t/);
    expect(lines[2]).toMatch(/^pending\tPENDING\t-\t/);
  });

  it('CLI-74 settings repositories get prints the repository for an id', async () => {
    const { context, out } = setup();
    reply = () => ({ status: 200, body: { id: '42', owner: 'acme', name: 'api', fullName: 'acme/api', remoteUrl: 'https://github.com/acme/api' } });
    expect(await repositoriesCommand(['get', '42'], context)).toBe(0);
    expect(requests[0]!.pathname).toBe('/v1/repositories/42');
    expect(out.join('')).toBe('42\tacme/api\thttps://github.com/acme/api\n');
  });

  it('CLI-75 settings repositories list --remote-url filters by GitHub remote', async () => {
    const { context } = setup();
    expect(await repositoriesCommand(['list', '--remote-url', 'github.com/acme/api'], context)).toBe(0);
    expect(requests[0]!.searchParams.get('remoteUrl')).toBe('github.com/acme/api');
  });

  it('CLI-111 rules list --type sends the rule type filter', async () => {
    const { context } = setup();
    expect(await rulesCommand(['list', '--type', 'PATTERN'], context)).toBe(0);
    expect(requests[0]!.searchParams.get('type')).toBe('PATTERN');
  });

  it('CLI-112 rules list --status can be repeated to filter several statuses', async () => {
    const { context } = setup();
    expect(await rulesCommand(['list', '--status', 'ACTIVE', '--status', 'SUGGESTED'], context)).toBe(0);
    expect(requests[0]!.searchParams.getAll('status')).toEqual(['ACTIVE', 'SUGGESTED']);
  });

  it('CLI-113 rules list --search sends the text filter', async () => {
    const { context } = setup();
    expect(await rulesCommand(['list', '--search', 'typos'], context)).toBe(0);
    expect(requests[0]!.searchParams.get('search')).toBe('typos');
  });

  it('CLI-114 rules list --namespace-id sends the namespace filter', async () => {
    const { context } = setup();
    expect(await rulesCommand(['list', '--namespace-id', 'ns-1'], context)).toBe(0);
    expect(requests[0]!.searchParams.get('namespaceId')).toBe('ns-1');
  });
});

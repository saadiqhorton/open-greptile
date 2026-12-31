import { nextPageCommand } from './paging.ts';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { rulesCommand } from './rules.ts';
import { repositoriesCommand } from './repositories.ts';
import { findingsCommand } from './reviews.ts';

type Seen = { method: string; url: URL; body: unknown };
type Reply = { status: number; body?: unknown };

let server: Server;
let origin: string;
let seen: Seen[];
let reply: (seen: Seen) => Reply;
const roots: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const entry: Seen = { method: req.method ?? '', url: new URL(req.url ?? '/', 'http://stub.test'), body: text === '' ? undefined : JSON.parse(text) };
      seen.push(entry);
      const answer = reply(entry);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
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
  seen = [];
  reply = () => ({ status: 200, body: { items: [], nextCursor: null } });
});

function setup(overrides: Partial<CliContext> = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'og-cli-rules-flags-'));
  roots.push(configDir);
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: origin }), { mode: 0o600 });
  const out: string[] = [];
  const err: string[] = [];
  const context: CliContext = {
    env: { OPENGREPTILE_API_KEY: 'test-key' },
    configDir,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch,
    isTTY: false,
    ...overrides,
  };
  return { context, out, err, configDir };
}

function ruleView(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rule-1',
    type: 'CUSTOM_INSTRUCTION',
    body: 'Prefer early returns',
    status: 'ACTIVE',
    scopes: {},
    namespaceId: null,
    parentId: null,
    childCount: 0,
    openGreptileGenerated: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    ...overrides,
  };
}

it('CLI-84 rules list asks in a terminal and stops on q', async () => {
  reply = () => ({ status: 200, body: { items: [ruleView()], nextCursor: 'c2' } });
  const asked: string[] = [];
  const { context, err } = setup({ isTTY: true, stdinIsTTY: true, ask: async (question) => { asked.push(question); return 'q'; } });
  expect(await rulesCommand(['list'], context)).toBe(0);
  expect(asked).toHaveLength(1);
  expect(seen).toHaveLength(1);
  expect(err.join('')).toBe('');
});

it('CLI-84 rules list piped prints the next page hint and never asks', async () => {
  reply = () => ({ status: 200, body: { items: [ruleView()], nextCursor: 'c2' } });
  const { context, err } = setup({ isTTY: false, ask: async () => { throw new Error('must not ask'); } });
  expect(await rulesCommand(['list'], context)).toBe(0);
  expect(err.join('')).toContain('opengreptile rules list --cursor c2');
  expect(seen).toHaveLength(1);
});

it('CLI-115 rules list sends openGreptileGenerated true for the flag', async () => {
  const { context } = setup();
  expect(await rulesCommand(['list', '--opengreptile-generated'], context)).toBe(0);
  expect(seen[0]?.url.searchParams.get('openGreptileGenerated')).toBe('true');
});

it('CLI-115 rules list sends openGreptileGenerated false for the negated flag', async () => {
  const { context } = setup();
  expect(await rulesCommand(['list', '--no-opengreptile-generated'], context)).toBe(0);
  expect(seen[0]?.url.searchParams.get('openGreptileGenerated')).toBe('false');
});

it('CLI-115 rules list rejects both generated flags together', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['list', '--opengreptile-generated', '--no-opengreptile-generated'], context)).toBe(2);
  expect(err.join('')).toContain('are exclusive');
  expect(seen).toHaveLength(0);
});

it('CLI-116 rules list sends parentId and keeps child rules', async () => {
  reply = () => ({ status: 200, body: { items: [ruleView({ id: 'child-1', parentId: 'rule-1' })], nextCursor: null } });
  const { context, out } = setup({ isTTY: false });
  expect(await rulesCommand(['list', '--parent-id', 'rule-1', '--json'], context)).toBe(0);
  expect(seen[0]?.url.searchParams.get('parentId')).toBe('rule-1');
  expect(out.join('')).toContain('child-1');
});

it('CLI-117 rules list defaults to a page size of 20', async () => {
  const { context } = setup();
  expect(await rulesCommand(['list'], context)).toBe(0);
  expect(seen[0]?.url.searchParams.get('pageSize')).toBe('20');
});

it('CLI-117 rules list caps a page size above 100 at 100', async () => {
  const { context } = setup();
  expect(await rulesCommand(['list', '--page-size', '500'], context)).toBe(0);
  expect(seen[0]?.url.searchParams.get('pageSize')).toBe('100');
});

it('CLI-117 rules list rejects a page size that is not a positive integer', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['list', '--page-size', '0'], context)).toBe(2);
  expect(err.join('')).toContain('--page-size must be a positive integer');
  expect(seen).toHaveLength(0);
});

it('CLI-118 rules get prints readable scopes and local timestamps', async () => {
  reply = () => ({
    status: 200,
    body: ruleView({
      scopes: { AND: [{ field: 'repository', operator: 'MATCHES', value: 'acme/*' }, { OR: [{ field: 'filepath', operator: 'MATCHES', value: 'src/**' }] }] },
    }),
  });
  const { context, out } = setup();
  expect(await rulesCommand(['get', 'rule-1'], context)).toBe(0);
  const text = out.join('');
  expect(text).toContain('ID: rule-1');
  expect(text).toContain('repository MATCHES acme/*');
  expect(text).toContain('filepath MATCHES src/**');
  expect(text).toContain(`Created: ${new Date('2026-01-01T00:00:00.000Z').toLocaleString()}`);
});

it('CLI-118 rules get says every file when scopes are empty', async () => {
  reply = () => ({ status: 200, body: ruleView() });
  const { context, out } = setup();
  expect(await rulesCommand(['get', 'rule-1'], context)).toBe(0);
  expect(out.join('')).toContain('Scopes: every file');
});

it('CLI-120 rules create reads the body from a file', async () => {
  const { context, configDir } = setup();
  const file = join(configDir, 'body.txt');
  writeFileSync(file, 'Use early returns');
  reply = () => ({ status: 201, body: ruleView({ body: 'Use early returns' }) });
  expect(await rulesCommand(['create', '--body-file', file], context)).toBe(0);
  expect(seen[0]?.body).toEqual({ body: 'Use early returns' });
});

it('CLI-120 rules create rejects a body over 102400 bytes before sending', async () => {
  const { context, err, configDir } = setup();
  const file = join(configDir, 'big.txt');
  writeFileSync(file, 'x'.repeat(102_401));
  expect(await rulesCommand(['create', '--body-file', file], context)).toBe(2);
  expect(err.join('')).toContain('at most 102,400 UTF-8 bytes');
  expect(seen).toHaveLength(0);
});

it('CLI-120 rules create rejects --body with --body-file', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['create', '--body', 'a', '--body-file', 'b.txt'], context)).toBe(2);
  expect(err.join('')).toContain('are exclusive');
});

it('CLI-121 rules create sends the --input document as the body', async () => {
  const { context, configDir } = setup();
  const file = join(configDir, 'rule.json');
  writeFileSync(file, JSON.stringify({ body: 'From file', status: 'SUGGESTED', scopes: {} }));
  reply = () => ({ status: 201, body: ruleView() });
  expect(await rulesCommand(['create', '--input', file], context)).toBe(0);
  expect(seen[0]?.body).toEqual({ body: 'From file', status: 'SUGGESTED', scopes: {} });
});

it('CLI-121 rules create rejects --input combined with --body', async () => {
  const { context, err, configDir } = setup();
  const file = join(configDir, 'rule.json');
  writeFileSync(file, '{"body":"x"}');
  expect(await rulesCommand(['create', '--input', file, '--body', 'y'], context)).toBe(2);
  expect(err.join('')).toContain('--input cannot be combined');
  expect(seen).toHaveLength(0);
});

it('CLI-127 rules create reads scopes from an @FILE holding JSON', async () => {
  const { context, configDir } = setup();
  const file = join(configDir, 'scopes.json');
  writeFileSync(file, JSON.stringify({ AND: [{ field: 'repository', operator: 'MATCHES', value: 'acme/*' }] }));
  reply = () => ({ status: 201, body: ruleView() });
  expect(await rulesCommand(['create', '--body', 'x', '--scopes', `@${file}`], context)).toBe(0);
  expect(seen[0]?.body).toEqual({ body: 'x', scopes: { AND: [{ field: 'repository', operator: 'MATCHES', value: 'acme/*' }] } });
});

it('CLI-127 rules update reads scopes from an @FILE holding JSON', async () => {
  const { context, configDir } = setup();
  const file = join(configDir, 'scopes.json');
  writeFileSync(file, '{}');
  reply = () => ({ status: 200, body: ruleView() });
  expect(await rulesCommand(['update', 'rule-1', '--scopes', `@${file}`], context)).toBe(0);
  expect(seen[0]?.body).toEqual({ scopes: {} });
});

it('CLI-127 rules create rejects an @FILE that cannot be read', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['create', '--body', 'x', '--scopes', '@/no/such/file.json'], context)).toBe(2);
  expect(err.join('')).toContain('--scopes must be valid JSON or none.');
  expect(seen).toHaveLength(0);
});

it('CLI-84 the next page hint keeps the filters and drops the old cursor', () => {
  expect(nextPageCommand('opengreptile rules list', ['--status', 'ACTIVE', '--cursor', 'old', '--scopes', '{"field": "path"}', '--cursor=older']))
    .toBe(`opengreptile rules list --status ACTIVE --scopes '{"field": "path"}'`);
});

it('CLI-84 rules list --json carries the next cursor in nextCursor', async () => {
  reply = () => ({ status: 200, body: { items: [ruleView()], nextCursor: 'c2' } });
  const { context, out } = setup();
  expect(await rulesCommand(['list', '--json'], context)).toBe(0);
  expect(JSON.parse(out.join(''))).toMatchObject({ nextCursor: 'c2' });
});

it.each([
  ['repositories', () => repositoriesCommand, ['list', '--remote-url', 'github.com/acme/app'], 'opengreptile settings repositories list --remote-url github.com/acme/app --cursor c2'],
  ['findings', () => findingsCommand, ['list', '--review-id', 'r1'], 'opengreptile findings list --review-id r1 --cursor c2'],
] as const)('CLI-84 a piped %s list prints the next page hint and never asks', async (_noun, command, argv, hint) => {
  reply = () => ({ status: 200, body: { items: [], nextCursor: 'c2' } });
  const { context, err } = setup({ ask: async () => { throw new Error('must not ask'); } });
  expect(await command()([...argv], context)).toBe(0);
  expect(err.join('')).toContain(hint);
});

it.each([{ type: 'PATTERN' }, { parentId: 'rule-1' }])('CLI-119 rules create refuses an --input document with %o and sends nothing', async (extra) => {
  const { context, configDir, err } = setup();
  const file = join(configDir, 'pattern.json');
  writeFileSync(file, JSON.stringify({ body: 'x', ...extra }));
  expect(await rulesCommand(['create', '--input', file], context)).toBe(2);
  expect(err.join('')).toContain('CUSTOM_INSTRUCTION rules only');
  expect(seen).toHaveLength(0);
});

it('CLI-119 rules create accepts a top-level --input document whose parentId is null', async () => {
  const { context, configDir } = setup();
  const file = join(configDir, 'top.json');
  writeFileSync(file, JSON.stringify({ body: 'Use UTC', parentId: null }));
  reply = () => ({ status: 201, body: ruleView() });
  expect(await rulesCommand(['create', '--input', file], context)).toBe(0);
  expect(seen[0]?.body).toEqual({ body: 'Use UTC', parentId: null });
});

it('CLI-119 rules create sends a custom instruction rule', async () => {
  const { context } = setup();
  reply = () => ({ status: 201, body: ruleView() });
  expect(await rulesCommand(['create', '--body', 'x'], context)).toBe(0);
  expect(seen[0]?.body).toEqual({ body: 'x' });
});

it('CLI-118 rules get prints nested AND and OR scope lines', async () => {
  const term = (value: string) => ({ field: 'filepath', operator: 'MATCHES', value });
  reply = () => ({ status: 200, body: ruleView({ scopes: { AND: [term('src/**'), { OR: [term('a.ts'), term('b.ts')] }] } }) });
  const { context, out } = setup();
  expect(await rulesCommand(['get', 'rule-1'], context)).toBe(0);
  expect(out.join('')).toContain('  AND\n    filepath MATCHES src/**\n    OR\n      filepath MATCHES a.ts\n      filepath MATCHES b.ts\n');
});

it('CLI-127 rules update takes inline JSON scopes and none', async () => {
  reply = () => ({ status: 200, body: ruleView() });
  const { context } = setup();
  expect(await rulesCommand(['update', 'rule-1', '--scopes', '{"field":"filepath","operator":"MATCHES","value":"src/**"}'], context)).toBe(0);
  expect(await rulesCommand(['update', 'rule-1', '--scopes', 'none'], context)).toBe(0);
  expect(seen.map((entry) => (entry.body as { scopes: unknown }).scopes)).toEqual([{ field: 'filepath', operator: 'MATCHES', value: 'src/**' }, {}]);
});

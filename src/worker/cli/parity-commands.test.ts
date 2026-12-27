import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { reviewsCommand } from './reviews.ts';
import { rulesCommand } from './rules.ts';
import { settingsCommand } from './settings.ts';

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
      if (answer.status === 204) {
        res.writeHead(204).end();
        return;
      }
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

function setup() {
  const configDir = mkdtempSync(join(tmpdir(), 'og-cli-parity-'));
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
  };
  return { context, out, err, configDir };
}

/** A rule view shaped like the `/v1/custom-rules` responses. */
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
    createdAt: '2026-12-25T00:00:00.000Z',
    updatedAt: '2026-12-25T00:00:00.000Z',
    ...overrides,
  };
}

/** A completed review detail shaped like `/v1/code-reviews/:id`. */
function reviewDetail() {
  return {
    id: 'rev-1',
    status: 'COMPLETED',
    owner: 'acme',
    repo: 'api',
    number: 7,
    head: 'abc123',
    createdAt: '2026-12-25T00:00:00.000Z',
    result: { body: 'Looks mostly fine.', confidenceScore: 4 },
    findings: [{ reviewId: 'rev-1', filePath: 'a.ts', lineStart: 3, title: 'Bug', body: 'Fix it.', severity: 'P1' }],
  };
}

it('CLI-65 rules create, get, update and delete use the /v1/custom-rules routes', async () => {
  const { context, out } = setup();
  reply = ({ method }) => (method === 'DELETE'
    ? { status: 204 }
    : { status: method === 'POST' ? 201 : 200, body: ruleView({ status: method === 'PATCH' ? 'INACTIVE' : 'ACTIVE' }) });
  expect(await rulesCommand(['create', '--body', 'Prefer early returns'], context)).toBe(0);
  expect(seen[0]).toMatchObject({ method: 'POST', body: { body: 'Prefer early returns' } });
  expect(seen[0]!.url.pathname).toBe('/v1/custom-rules');
  expect(out.join('')).toContain('rule-1');
  expect(await rulesCommand(['get', 'rule-1'], context)).toBe(0);
  expect(seen[1]!.url.pathname).toBe('/v1/custom-rules/rule-1');
  expect(await rulesCommand(['update', 'rule-1', '--status', 'INACTIVE'], context)).toBe(0);
  expect(seen[2]).toMatchObject({ method: 'PATCH', body: { status: 'INACTIVE' } });
  expect(await rulesCommand(['delete', 'rule-1', '--force'], context)).toBe(0);
  expect(seen[3]!.method).toBe('DELETE');
  expect(out.join('')).toContain('Deleted rule rule-1.');
});

it('CLI-67 rules list asks for ACTIVE, INACTIVE and SUGGESTED and omits child rules', async () => {
  const { context, out } = setup();
  reply = () => ({
    status: 200,
    body: { items: [ruleView({ id: 'top', body: 'Top rule' }), ruleView({ id: 'child', body: 'Child rule', parentId: 'top' })], nextCursor: null },
  });
  expect(await rulesCommand([], context)).toBe(0);
  expect(seen[0]!.url.searchParams.getAll('status')).toEqual(['ACTIVE', 'INACTIVE', 'SUGGESTED']);
  expect(out.join('')).toContain('Top rule');
  expect(out.join('')).not.toContain('Child rule');
});

it('CLI-38 rules create, update and delete with --dry-run print the request and send nothing', async () => {
  const { context, out } = setup();
  expect(await rulesCommand(['create', '--body', 'x', '-n'], context)).toBe(0);
  expect(await rulesCommand(['update', 'rule-1', '--status', 'INACTIVE', '-n'], context)).toBe(0);
  expect(await rulesCommand(['delete', 'rule-1', '--dry-run'], context)).toBe(0);
  expect(seen).toHaveLength(0);
  expect(out.join('')).toContain(`PATCH ${origin}/v1/custom-rules/rule-1`);
  expect(out.join('')).toContain(`POST ${origin}/v1/custom-rules`);
  expect(out.join('')).toContain('{"body":"x"}');
  expect(out.join('')).toContain(`DELETE ${origin}/v1/custom-rules/rule-1`);
});

it('CLI-33 tightens a loosened settings file on POSIX', async () => {
  const { context, configDir } = setup();
  const path = join(configDir, 'settings.json');
  chmodSync(path, 0o644);
  expect(await settingsCommand(['list'], context)).toBe(0);
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

it('CLI-33 leaves the settings file mode alone on Windows', async () => {
  const { context, configDir } = setup();
  const path = join(configDir, 'settings.json');
  chmodSync(path, 0o644);
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    expect(await settingsCommand(['list'], context)).toBe(0);
  } finally {
    if (original) Object.defineProperty(process, 'platform', original);
  }
  expect(statSync(path).mode & 0o777).toBe(0o644);
});

it('CLI-52 --help lists the review, findings and rules subcommands', () => {
  const { configDir } = setup();
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', new URL('../cli.ts', import.meta.url).pathname, '--help'], {
    encoding: 'utf8',
    env: { ...process.env, OPENGREPTILE_CONFIG_DIR: configDir },
  });
  expect(result.status).toBe(0);
  for (const line of ['review get <ID>', 'review list', 'review status', 'findings list', 'rules [list|get|create|update|delete]']) {
    expect(result.stdout).toContain(line);
  }
});

it('CLI-54 review get prints the stored review with the agent marker and no colour', async () => {
  const { context, out } = setup();
  reply = () => ({ status: 200, body: reviewDetail() });
  expect(await reviewsCommand(['get', 'rev-1', '--agent'], context)).toBe(0);
  const text = out.join('');
  expect(text).toMatch(/^\[agent-driven\]/);
  expect(text).toContain('a.ts:3 Bug');
  expect(text).not.toContain('\x1b[');
});

it('CLI-54 review get --text --color styles the output', async () => {
  const { context, out } = setup();
  reply = () => ({ status: 200, body: reviewDetail() });
  expect(await reviewsCommand(['get', 'rev-1', '--text', '--color'], context)).toBe(0);
  expect(out.join('')).toContain('\x1b[');
});

it('CLI-107 rules list shows each rule age as a relative time', async () => {
  const { context, out } = setup();
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
  reply = () => ({ status: 200, body: { items: [ruleView({ createdAt: twoDaysAgo })], nextCursor: null } });
  expect(await rulesCommand(['list'], context)).toBe(0);
  expect(out.join('')).toContain('2d ago');
});

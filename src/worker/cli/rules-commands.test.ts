import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { rulesCommand } from './rules.ts';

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

function setup(overrides: Partial<CliContext> = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'og-cli-rules-'));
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
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

it('CLI-122 rules create rejects IGNORED before any request and sends an ACTIVE status when asked', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['create', '--body', 'x', '--status', 'IGNORED'], context)).toBe(2);
  expect(seen).toHaveLength(0);
  expect(err.join('')).toContain('--status must be one of ACTIVE, INACTIVE, SUGGESTED.');
  reply = () => ({ status: 201, body: ruleView() });
  expect(await rulesCommand(['create', '--body', 'x', '--status', 'ACTIVE'], context)).toBe(0);
  expect(seen[0]).toMatchObject({ method: 'POST', body: { body: 'x', status: 'ACTIVE' } });
});

it('CLI-123 rules delete without --force exits 2 without a terminal and sends nothing', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['delete', 'rule-1'], context)).toBe(2);
  expect(seen).toHaveLength(0);
  expect(err.join('')).toContain('needs --force');
});

it('CLI-123 rules delete with --json needs --force even at a terminal', async () => {
  const { context } = setup({ isTTY: true });
  expect(await rulesCommand(['delete', 'rule-1', '--json'], context)).toBe(2);
  expect(seen).toHaveLength(0);
});

it('CLI-123 rules delete --force sends the DELETE without asking', async () => {
  const { context } = setup();
  reply = () => ({ status: 204 });
  expect(await rulesCommand(['delete', 'rule-1', '--force'], context)).toBe(0);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ method: 'DELETE' });
  expect(seen[0]!.url.pathname).toBe('/v1/custom-rules/rule-1');
});

it('CLI-123 rules delete --dry-run needs no --force and sends nothing', async () => {
  const { context, out } = setup();
  expect(await rulesCommand(['delete', 'rule-1', '--dry-run'], context)).toBe(0);
  expect(seen).toHaveLength(0);
  expect(out.join('')).toContain(`DELETE ${origin}/v1/custom-rules/rule-1`);
});

it('CLI-125 rules delete --force --json prints the deleted object and nothing else', async () => {
  const { context, out, err } = setup();
  reply = () => ({ status: 204 });
  expect(await rulesCommand(['delete', 'rule-1', '--force', '--json'], context)).toBe(0);
  expect(JSON.parse(out.join(''))).toEqual({ id: 'rule-1', deleted: true });
  expect(err).toEqual([]);
});

it('CLI-125 rules get --json prints the REST rule view', async () => {
  const { context, out } = setup();
  reply = () => ({ status: 200, body: ruleView() });
  expect(await rulesCommand(['get', 'rule-1', '--json'], context)).toBe(0);
  expect(JSON.parse(out.join(''))).toEqual(ruleView());
});

it('CLI-127 rules update --scopes none sends an empty scopes object', async () => {
  const { context } = setup();
  reply = () => ({ status: 200, body: ruleView() });
  expect(await rulesCommand(['update', 'rule-1', '--scopes', 'none'], context)).toBe(0);
  expect(seen[0]).toMatchObject({ method: 'PATCH' });
  expect(seen[0]!.body).toEqual({ scopes: {} });
});

it('CLI-127 rules create --scopes none sends an empty scopes object', async () => {
  const { context } = setup();
  reply = () => ({ status: 201, body: ruleView() });
  expect(await rulesCommand(['create', '--body', 'x', '--scopes', 'none'], context)).toBe(0);
  expect(seen[0]!.body).toEqual({ body: 'x', scopes: {} });
});

it('CLI-127 rules update --scopes rejects text that is not JSON before any request', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['update', 'rule-1', '--scopes', 'everywhere'], context)).toBe(2);
  expect(seen).toHaveLength(0);
  expect(err.join('')).toContain('--scopes must be valid JSON or none.');
});

it('CLI-128 rules update --input sends the JSON object as the merge patch with null clearing namespaceId', async () => {
  const { context, configDir } = setup();
  const file = join(configDir, 'patch.json');
  writeFileSync(file, JSON.stringify({ body: 'New body', namespaceId: null }));
  reply = () => ({ status: 200, body: ruleView({ body: 'New body' }) });
  expect(await rulesCommand(['update', 'rule-1', '--input', file], context)).toBe(0);
  expect(seen[0]).toMatchObject({ method: 'PATCH' });
  expect(seen[0]!.body).toEqual({ body: 'New body', namespaceId: null });
});

it('CLI-128 rules update --input - reads the merge patch from stdin', async () => {
  const { context } = setup({ readStdin: async () => '{"status":"INACTIVE"}' });
  reply = () => ({ status: 200, body: ruleView({ status: 'INACTIVE' }) });
  expect(await rulesCommand(['update', 'rule-1', '--input', '-'], context)).toBe(0);
  expect(seen[0]!.body).toEqual({ status: 'INACTIVE' });
});

it('CLI-128 rules update --input refuses field flags, non-object JSON and an empty patch before any request', async () => {
  const { context, configDir, err } = setup();
  const list = join(configDir, 'list.json');
  const empty = join(configDir, 'empty.json');
  writeFileSync(list, '[1]');
  writeFileSync(empty, '{}');
  expect(await rulesCommand(['update', 'rule-1', '--input', list, '--status', 'ACTIVE'], context)).toBe(2);
  expect(await rulesCommand(['update', 'rule-1', '--input', list], context)).toBe(2);
  expect(await rulesCommand(['update', 'rule-1', '--input', empty], context)).toBe(2);
  expect(seen).toHaveLength(0);
  expect(err.join('')).toContain('--input must be a JSON object.');
});

it('CLI-129 rules update --namespace-id none sends a null namespaceId that makes the rule organization-wide', async () => {
  const { context } = setup();
  reply = () => ({ status: 200, body: ruleView({ namespaceId: null }) });
  expect(await rulesCommand(['update', 'rule-1', '--namespace-id', 'none'], context)).toBe(0);
  expect(seen[0]!.body).toEqual({ namespaceId: null });
});

it('CLI-129 rules create --namespace-id none sends a null namespaceId', async () => {
  const { context } = setup();
  reply = () => ({ status: 201, body: ruleView() });
  expect(await rulesCommand(['create', '--body', 'x', '--namespace-id', 'none'], context)).toBe(0);
  expect(seen[0]!.body).toEqual({ body: 'x', namespaceId: null });
});

it('CLI-130 rules update accepts IGNORED and rejects SUGGESTED before any request', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['update', 'rule-1', '--status', 'SUGGESTED'], context)).toBe(2);
  expect(seen).toHaveLength(0);
  expect(err.join('')).toContain('--status must be one of ACTIVE, INACTIVE, IGNORED.');
  reply = () => ({ status: 200, body: ruleView({ status: 'IGNORED' }) });
  expect(await rulesCommand(['update', 'rule-1', '--status', 'IGNORED'], context)).toBe(0);
  expect(seen[0]!.body).toEqual({ status: 'IGNORED' });
});

it('CLI-124 rules maps a 400 API response to exit 2 and a 403 to exit 1', async () => {
  const { context } = setup();
  reply = () => ({ status: 400, body: { type: 'bad_request', status: 400 } });
  expect(await rulesCommand(['update', 'rule-1', '--status', 'ACTIVE'], context)).toBe(2);
  reply = () => ({ status: 403, body: { type: 'permission_required', status: 403 } });
  expect(await rulesCommand(['update', 'rule-1', '--status', 'ACTIVE'], context)).toBe(1);
});

it('CLI-124 rules list rejects an unknown --status before any request', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['list', '--status', 'DRAFT'], context)).toBe(2);
  expect(seen).toHaveLength(0);
  expect(err.join('')).toContain('--status must be one of ACTIVE, INACTIVE, SUGGESTED, IGNORED.');
});

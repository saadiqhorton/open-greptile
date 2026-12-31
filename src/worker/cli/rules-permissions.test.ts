import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { rulesCommand } from './rules.ts';

// A stub deployment that answers as a VIEWER key: reads succeed, writes get 403 permission_required.
type Seen = { method: string; pathname: string };

let server: Server;
let origin: string;
let seen: Seen[];
const roots: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://stub.test').pathname;
    seen.push({ method: req.method ?? '', pathname });
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'rule-1', body: 'Prefer early returns', items: [], nextCursor: null }));
      return;
    }
    res.writeHead(403, { 'content-type': 'application/problem+json' });
    res.end(JSON.stringify({ type: 'permission_required', status: 403, permission: 'custom-rules:manage' }));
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
});

function setup() {
  const configDir = mkdtempSync(join(tmpdir(), 'og-cli-rules-perm-'));
  roots.push(configDir);
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: origin }), { mode: 0o600 });
  const out: string[] = [];
  const err: string[] = [];
  const context: CliContext = {
    env: { OPENGREPTILE_API_KEY: 'viewer-key' },
    configDir,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    fetch,
    isTTY: false,
  };
  return { context, out, err };
}

it('CLI-65 viewer key lists and gets rules but create update and delete are refused with a permission error', async () => {
  const { context, err } = setup();
  expect(await rulesCommand(['list'], context)).toBe(0);
  expect(await rulesCommand(['get', 'rule-1'], context)).toBe(0);
  expect(seen).toEqual([
    { method: 'GET', pathname: '/v1/custom-rules' },
    { method: 'GET', pathname: '/v1/custom-rules/rule-1' },
  ]);

  expect(await rulesCommand(['create', '--body', 'x'], context)).toBe(1);
  expect(await rulesCommand(['update', 'rule-1', '--status', 'INACTIVE'], context)).toBe(1);
  expect(await rulesCommand(['delete', 'rule-1', '--force'], context)).toBe(1);
  expect(seen.slice(2)).toEqual([
    { method: 'POST', pathname: '/v1/custom-rules' },
    { method: 'PATCH', pathname: '/v1/custom-rules/rule-1' },
    { method: 'DELETE', pathname: '/v1/custom-rules/rule-1' },
  ]);
  expect(err.join('')).toContain('HTTP 403');
});

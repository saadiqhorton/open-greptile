import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { fitRow } from './columns.ts';
import { reviewsCommand } from './reviews.ts';

// CLI-107: listings show relative times, and a terminal cuts rows to its width while piped output stays whole.
let server: Server;
let origin: string;
let reply: unknown;
const roots: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(reply));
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
  reply = { items: [], nextCursor: null };
});

function setup(overrides: Partial<CliContext> = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'og-cli-width-'));
  roots.push(configDir);
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ apiBaseUrl: origin }), { mode: 0o600 });
  const out: string[] = [];
  const context: CliContext = {
    env: { OPENGREPTILE_API_KEY: 'test-key' },
    configDir,
    stdout: (text) => out.push(text),
    stderr: () => undefined,
    fetch,
    isTTY: false,
    ...overrides,
  };
  return { context, out };
}

function reviewView(overrides: Record<string, unknown> = {}) {
  return {
    id: 'rev-1',
    status: 'COMPLETED',
    owner: 'acme',
    repo: 'billing',
    number: 7,
    head: 'abc123',
    createdAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
    confidenceScore: 4,
    ...overrides,
  };
}

describe('listing relative times and widths (CLI-107)', () => {
  it('CLI-107 review list shows each review age as a relative time', async () => {
    const { context, out } = setup();
    reply = { items: [reviewView()], nextCursor: null };
    expect(await reviewsCommand(['list'], context)).toBe(0);
    const text = out.join('');
    expect(text).toContain('2d ago');
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it('CLI-107 piped review list keeps long values whole', async () => {
    const { context, out } = setup({ isTTY: false, columns: 40 });
    const longRepo = `acme/${'x'.repeat(120)}`;
    reply = { items: [reviewView({ repo: 'x'.repeat(120) })], nextCursor: null };
    expect(await reviewsCommand(['list'], context)).toBe(0);
    expect(out.join('')).toContain(longRepo);
  });

  it('CLI-107 terminal review list cuts each row to the terminal width', async () => {
    const { context, out } = setup({ isTTY: true, columns: 40 });
    reply = { items: [reviewView({ repo: 'x'.repeat(120) })], nextCursor: null };
    expect(await reviewsCommand(['list'], context)).toBe(0);
    const rows = out.join('').split('\n').filter((line) => line !== '');
    for (const row of rows) expect([...row].length).toBeLessThanOrEqual(40);
    expect(rows[1]?.endsWith('…')).toBe(true);
  });

  it('CLI-107 fitRow leaves short rows and piped rows unchanged', () => {
    expect(fitRow('a\tb', { env: {}, configDir: '', stdout: () => undefined, stderr: () => undefined, fetch, isTTY: true, columns: 10 })).toBe('a\tb');
    expect(fitRow('abcdefghijklmnop', { env: {}, configDir: '', stdout: () => undefined, stderr: () => undefined, fetch, isTTY: false, columns: 5 })).toBe('abcdefghijklmnop');
    expect(fitRow('abcdefghijklmnop', { env: {}, configDir: '', stdout: () => undefined, stderr: () => undefined, fetch, isTTY: true, columns: 5 })).toBe('abcd…');
  });

  it('CLI-107 fitRow measures a tab as the move to the next eight-column stop', () => {
    const tty = { env: {}, configDir: '', stdout: () => undefined, stderr: () => undefined, fetch, isTTY: true, columns: 20 };
    // "ID" then a tab lands on column 8, so this row is 8 + 6 + 8 = 22 screen columns although it has 16 characters.
    const fitted = fitRow('ID\tTITLE\tSTATUS', tty);
    expect(fitted.endsWith('…')).toBe(true);
    let column = 0;
    for (const character of fitted) column = character === '\t' ? column + 8 - (column % 8) : column + 1;
    expect(column).toBeLessThanOrEqual(20);
    expect(fitRow('ID\tTITLE', tty)).toBe('ID\tTITLE');
  });
});

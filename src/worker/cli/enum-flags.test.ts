import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { CliContext } from './context.ts';
import { matchChoice } from './enum.ts';
import { parseFormatFlags } from './format.ts';
import { reviewsCommand } from './reviews.ts';
import { rulesCommand } from './rules.ts';

// CLI-140: flags that take uppercase or lowercase enum values accept any letter case.
let server: Server;
let origin: string;
let seen: URL[];
const roots: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(new URL(req.url ?? '/', 'http://stub.test'));
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [], nextCursor: null }));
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
});

function setup() {
  const configDir = mkdtempSync(join(tmpdir(), 'og-cli-enum-'));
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
  };
  return { context, out };
}

describe('case-insensitive enum flags (CLI-140)', () => {
  it('CLI-140 matchChoice returns the canonical choice in any letter case', () => {
    expect(matchChoice('completed', ['PENDING', 'COMPLETED'])).toBe('COMPLETED');
    expect(matchChoice('Pending', ['PENDING', 'COMPLETED'])).toBe('PENDING');
    expect(matchChoice('DIFF', ['comments', 'diff'])).toBe('diff');
    expect(matchChoice('bogus', ['PENDING', 'COMPLETED'])).toBeUndefined();
  });

  it('CLI-140 review list sends a lowercase --status as the server uppercase form', async () => {
    const { context } = setup();
    expect(await reviewsCommand(['list', '--status', 'completed'], context)).toBe(0);
    expect(seen[0]?.searchParams.get('status')).toBe('COMPLETED');
  });

  it('CLI-140 review list still rejects an unknown --status', async () => {
    const { context } = setup();
    expect(await reviewsCommand(['list', '--status', 'finished'], context)).toBe(2);
    expect(seen).toHaveLength(0);
  });

  it('CLI-140 rules list sends a mixed-case --status as the server uppercase form', async () => {
    const { context } = setup();
    expect(await rulesCommand(['list', '--status', 'suggested'], context)).toBe(0);
    expect(seen.some((url) => url.searchParams.getAll('status').includes('SUGGESTED'))).toBe(true);
  });

  it('CLI-140 --layout accepts any letter case', () => {
    const parsed = parseFormatFlags(['--layout', 'DIFF'], {}, { env: {}, isTTY: false });
    expect(parsed).toMatchObject({ options: { layout: 'diff' } });
  });
});

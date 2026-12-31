import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runReview } from './index.ts';

const directory = mkdtempSync(join(tmpdir(), 'og-include-paths-'));
const prompts: string[] = [];
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  prompts.push(JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content);
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ message: { content: JSON.stringify({ summary: 'Changed config.', findings: [], diagram: null, draftTests: null }) } }));
});
let base = '';
let head = '';

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
  cwd: directory, encoding: 'utf8',
}).trim();

function commit(message: string, env: string): string {
  writeFileSync(join(directory, '.env'), env);
  writeFileSync(join(directory, 'app.ts'), `export const name = '${message}';\n`);
  git('add', '.');
  git('commit', '--quiet', '-m', message);
  return git('rev-parse', 'HEAD');
}

beforeAll(async () => {
  git('init', '--quiet');
  base = commit('one', 'FLAG=before\n');
  head = commit('two', 'FLAG=include-marker\n');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

async function promptFor(include?: string[]): Promise<string> {
  prompts.length = 0;
  await runReview({
    repositoryPath: directory, base, head, include,
    provider: { kind: 'ollama', model: 'fixture', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
  });
  return prompts.join('\n');
}

describe('sensitive paths named by --include', () => {
  it('CLI-55 a secret-looking file is not sent to the model by default', async () => {
    expect(await promptFor()).not.toContain('include-marker');
  });

  it('CLI-55 a secret-looking file named by include is sent to the model', async () => {
    expect(await promptFor(['.env'])).toContain('include-marker');
  });
});

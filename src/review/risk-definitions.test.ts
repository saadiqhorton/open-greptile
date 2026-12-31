import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { runReview } from './index.ts';

const directory = mkdtempSync(join(tmpdir(), 'og-risk-definitions-'));
let prompt = '';
const server = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  prompt = JSON.parse(Buffer.concat(chunks).toString()).messages.at(-1).content;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify({ message: { content: JSON.stringify({ summary: 'Changed.', findings: [], diagram: null, draftTests: null }) } }));
});
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
  cwd: directory, encoding: 'utf8',
}).trim();

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

describe('long risk definitions', () => {
  it('APPR-21 sends risk definitions past 2,000 characters to the model', async () => {
    git('init', '--quiet');
    writeFileSync(join(directory, 'app.ts'), 'export const retries = 1;\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'one');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(join(directory, 'app.ts'), 'export const retries = 2;\n');
    git('commit', '--quiet', '-am', 'two');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    await runReview({
      repositoryPath: directory, base, head: git('rev-parse', 'HEAD'),
      settingsDefaults: [{ autoApprove: { riskDefinitions: `${'Payments are high risk. '.repeat(150)}LAST-RULE-MARKER` } }],
      provider: { kind: 'ollama', model: 'fixture', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` },
    });
    expect(prompt).toContain('LAST-RULE-MARKER');
  });
});

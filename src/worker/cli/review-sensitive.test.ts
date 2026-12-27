import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { changedPathsBetween } from './review-sensitive.ts';

const repository = mkdtempSync(join(tmpdir(), 'og-changed-paths-'));
afterAll(() => rmSync(repository, { recursive: true, force: true }));

function git(args: string[], input?: string): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
    cwd: repository, encoding: 'utf8', input,
  }).trim();
}

describe('changed paths of a large change', () => {
  it('lists more than 1 MiB of changed paths', () => {
    git(['init', '-q']);
    git(['commit', '-q', '--allow-empty', '-m', 'base']);
    const base = git(['rev-parse', 'HEAD']);
    const blob = git(['hash-object', '-w', '--stdin'], 'x');
    const paths = Array.from({ length: 6000 }, (_, index) => `vendor/${'d'.repeat(200)}/file-${index}.js`);
    git(['update-index', '--index-info'], paths.map((path) => `100644 ${blob}\t${path}\n`).join(''));
    git(['commit', '-q', '-m', 'vendor refresh']);

    expect(changedPathsBetween(repository, base, git(['rev-parse', 'HEAD']))).toHaveLength(paths.length);
  }, 30_000);
});

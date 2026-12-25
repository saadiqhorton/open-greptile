import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportCommit } from './checkout.ts';

let root: string;
let repo: string;
let head: string;

function git(args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'flowcheck-checkout-'));
  repo = join(root, 'repo');
  mkdirSync(join(repo, 'nested', 'dir'), { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  writeFileSync(join(repo, 'nested', 'dir', 'b.txt'), 'bravo\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'initial']);
  head = git(['rev-parse', 'HEAD']);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('exportCommit', () => {
  it('exports the commit tree including nested files', async () => {
    const dest = join(root, 'out', 'checkout');
    await exportCommit(repo, head, dest);

    expect(readFileSync(join(dest, 'a.txt'), 'utf8')).toBe('alpha\n');
    expect(readFileSync(join(dest, 'nested', 'dir', 'b.txt'), 'utf8')).toBe('bravo\n');
  });

  it('rejects a sha that is not 40 lowercase hex characters', async () => {
    await expect(exportCommit(repo, 'not-a-sha', join(root, 'x'))).rejects.toThrow('invalid commit id');
    await expect(exportCommit(repo, head.toUpperCase(), join(root, 'y'))).rejects.toThrow('invalid commit id');
  });

  it('rejects a non-empty destination', async () => {
    const dest = join(root, 'busy');
    mkdirSync(dest);
    writeFileSync(join(dest, 'existing.txt'), 'keep\n');

    await expect(exportCommit(repo, head, dest)).rejects.toThrow('destination is not empty');
    expect(readFileSync(join(dest, 'existing.txt'), 'utf8')).toBe('keep\n');
  });

  it('rejects a relative destination', async () => {
    await expect(exportCommit(repo, head, 'relative/dir')).rejects.toThrow('destination must be absolute');
  });

  it('rejects a well-formed sha that does not exist in the repository', async () => {
    await expect(exportCommit(repo, '0'.repeat(40), join(root, 'missing'))).rejects.toThrow('checkout failed');
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(exportCommit(repo, head, join(root, 'aborted'), controller.signal)).rejects.toThrow(
      'checkout aborted',
    );
  });
});

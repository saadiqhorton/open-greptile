import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { diffChangedLines } from './changes.ts';

const execute = promisify(execFile);
const ZERO_SHA = '0'.repeat(40);

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'flowcheck-changes-'));
  await git(['init', '-q']);
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

async function git(args: string[]): Promise<string> {
  const result = await execute('git', [
    '-C', repo,
    '-c', 'user.name=Test User',
    '-c', 'user.email=test@example.com',
    '-c', 'commit.gpgsign=false',
    ...args,
  ], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  return result.stdout.trim();
}

async function writeRepoFile(path: string, lines: string[]): Promise<void> {
  const full = join(repo, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, `${lines.join('\n')}\n`);
}

async function commit(message: string): Promise<string> {
  await git(['add', '-A']);
  await git(['commit', '-q', '-m', message]);
  return git(['rev-parse', 'HEAD']);
}

const FIVE_LINES = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'];

describe('diffChangedLines', () => {
  it('returns the added and changed lines on the head side, per file', async () => {
    await writeRepoFile('src/app.ts', FIVE_LINES);
    const base = await commit('base');

    await writeRepoFile('src/app.ts', ['line 1', 'changed 2', 'line 3', 'changed 4', 'line 5']);
    await writeRepoFile('src/new.ts', ['a', 'b', 'c']);
    const head = await commit('head');

    const result = await diffChangedLines(repo, base, head);
    expect(result).toEqual([
      { path: 'src/app.ts', lines: [2, 4] },
      { path: 'src/new.ts', lines: [1, 2, 3] },
    ]);
  });

  it('omits a deleted file', async () => {
    await writeRepoFile('gone.ts', FIVE_LINES);
    await writeRepoFile('keep.ts', FIVE_LINES);
    const base = await commit('base');

    await rm(join(repo, 'gone.ts'));
    await writeRepoFile('keep.ts', ['changed 1', ...FIVE_LINES.slice(1)]);
    const head = await commit('delete and edit');

    const result = await diffChangedLines(repo, base, head);
    expect(result).toEqual([{ path: 'keep.ts', lines: [1] }]);
  });

  it('adds no lines for a pure-deletion hunk', async () => {
    await writeRepoFile('src/app.ts', FIVE_LINES);
    const base = await commit('base');

    await writeRepoFile('src/app.ts', ['line 1', 'line 2', 'line 4', 'line 5']);
    const head = await commit('delete line 3');

    expect(await diffChangedLines(repo, base, head)).toEqual([]);
  });

  it('parses a path with a space', async () => {
    await writeRepoFile('docs/my notes.md', FIVE_LINES);
    const base = await commit('base');

    await writeRepoFile('docs/my notes.md', ['line 1', 'edited 2', ...FIVE_LINES.slice(2)]);
    const head = await commit('edit notes');

    expect(await diffChangedLines(repo, base, head)).toEqual([{ path: 'docs/my notes.md', lines: [2] }]);
  });

  it('parses a quoted path with a double quote in its name', async () => {
    await writeRepoFile('say "hi".txt', FIVE_LINES);
    const base = await commit('base');

    await writeRepoFile('say "hi".txt', ['line 1', 'edited 2', ...FIVE_LINES.slice(2)]);
    const head = await commit('edit quoted');

    expect(await diffChangedLines(repo, base, head)).toEqual([{ path: 'say "hi".txt', lines: [2] }]);
  });

  it('rejects an invalid commit id without running git', async () => {
    await writeRepoFile('a.ts', FIVE_LINES);
    const head = await commit('base');

    await expect(diffChangedLines(repo, 'HEAD', head)).rejects.toThrow('invalid commit id');
    await expect(diffChangedLines(repo, head, head.toUpperCase())).rejects.toThrow('invalid commit id');
  });

  it('rejects with a fixed message when git fails, without stderr', async () => {
    await writeRepoFile('a.ts', FIVE_LINES);
    const head = await commit('base');

    await expect(diffChangedLines(repo, ZERO_SHA, head)).rejects.toThrow(new Error('diff failed'));
  });

  it('rejects when the signal is already aborted', async () => {
    await writeRepoFile('a.ts', FIVE_LINES);
    const head = await commit('base');
    const controller = new AbortController();
    controller.abort();

    await expect(diffChangedLines(repo, head, head, controller.signal)).rejects.toThrow();
  });
});

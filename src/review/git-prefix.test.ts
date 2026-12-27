import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { Repository } from './git.ts';

const directory = mkdtempSync(join(tmpdir(), 'og-git-prefix-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
  cwd: directory, encoding: 'utf8',
}).trim();

describe('patch of a file replaced by a directory', () => {
  it('does not carry the files of the new directory', async () => {
    git('init', '--quiet');
    writeFileSync(join(directory, 'config'), 'plain setting\n');
    git('add', '.');
    git('commit', '--quiet', '-m', 'file');
    const base = git('rev-parse', 'HEAD');
    rmSync(join(directory, 'config'));
    mkdirSync(join(directory, 'config'));
    writeFileSync(join(directory, 'config', '.env'), 'TOKEN=unnamed-secret\n');
    git('add', '-A');
    git('commit', '--quiet', '-m', 'directory');

    const patch = await new Repository(directory).patch(base, git('rev-parse', 'HEAD'), { status: 'D', basePath: 'config', path: 'config' });
    expect(patch.text).toContain('-plain setting');
    expect(patch.text).not.toContain('unnamed-secret');
  });

  it.each([
    ['a quoted file name', 'quoted', 'src/foo"bar.ts', 'src/foo"bar.ts'],
    ['a rename into a directory of its own name', 'renamed', 'app', 'app/index.ts'],
  ])('keeps the edits of %s', async (_case, folder, from, to) => {
    const lines = Array.from({ length: 12 }, (_, index) => `line ${folder} ${index}`);
    const put = (path: string, content: string[]) => {
      mkdirSync(join(directory, path, '..'), { recursive: true });
      writeFileSync(join(directory, path), `${content.join('\n')}\n`);
    };
    git('init', '--quiet');
    put(from, lines);
    git('add', '-A');
    git('commit', '--quiet', '-m', 'before');
    const base = git('rev-parse', 'HEAD');
    if (from !== to) rmSync(join(directory, from));
    put(to, [...lines, `added in ${folder}`]);
    git('add', '-A');
    git('commit', '--quiet', '-m', 'after');
    const head = git('rev-parse', 'HEAD');
    const repository = new Repository(directory);
    const change = (await repository.changes(base, head)).find((entry) => entry.path === to)!;

    expect((await repository.patch(base, head, change)).text).toContain(`+added in ${folder}`);
  });
});

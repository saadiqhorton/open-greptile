// The rule tester must answer for a repository that has never been reviewed.
// Before this, `POST /api/policy/preview` read the policy from the newest
// reviewed job's head and answered 409 for every fresh installation — which is
// exactly when a maintainer is testing rules.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repositoryPolicy } from './policy-source.ts';
import { WorkerError } from './github.ts';
import { policyPreview } from '../review/preview.ts';

const cleanup: string[] = [];

afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function repository(files: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), 'policy-source-repo-'));
  cleanup.push(directory);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args,
  ], { cwd: directory, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(directory, path, '..'), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  git('add', '-A');
  git('commit', '--quiet', '-m', 'fixture');
  return { directory, head: git('rev-parse', 'HEAD') };
}

describe('reading a repository policy for the rule tester', () => {
  it('reads the default branch before the first review', async () => {
    const repo = repository({
      '.opengreptile/config.json': JSON.stringify({ reviewDrafts: true, commentTypes: ['logic'], strictness: 3 }),
    });
    const defaultBranch = vi.fn(async () => repo.head);

    const policy = await repositoryPolicy({
      owner: 'acme',
      repo: 'app',
      jobs: [],
      repositoryPath: repo.directory,
      defaultBranch,
    });

    expect(defaultBranch).toHaveBeenCalledOnce();
    expect(policy.reviewDrafts()).toBe(true);
    expect([...policy.commentTypes('src/a.ts')]).toEqual(['logic']);
    expect(policy.minimumSeverity('src/a.ts')).toBe('P0');
  });

  it('answers with the rule tester output a fresh installation would see', async () => {
    const repo = repository({
      '.opengreptile/config.json': JSON.stringify({
        commentTypes: ['logic'],
        rules: [{ rule: 'Never log tokens', scope: ['src/**'], severity: 'high' }],
      }),
    });
    const policy = await repositoryPolicy({
      owner: 'acme', repo: 'app', jobs: [], repositoryPath: repo.directory, defaultBranch: async () => repo.head,
    });

    const preview = policyPreview(policy, [
      'diff --git a/src/auth.ts b/src/auth.ts',
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -1 +1 @@',
      '-const token = 1;',
      '+const token = 2;',
    ].join('\n'));

    expect(preview.files).toEqual(['src/auth.ts']);
    expect(preview.commentTypes).toEqual(['logic']);
    expect(preview.minimumSeverity['src/auth.ts']).toBe('P1');
    expect(preview.rules[0]).toMatchObject({ content: expect.stringContaining('Never log tokens') });
    expect(preview.samples.some((sample) => sample.category === 'style' && !sample.posted)).toBe(true);
  });

  it('prefers the head of a reviewed job and does not ask GitHub', async () => {
    const repo = repository({ '.opengreptile/config.json': JSON.stringify({ reviewDrafts: true }) });
    const defaultBranch = vi.fn(async () => repo.head);
    const policy = await repositoryPolicy({
      owner: 'acme', repo: 'app', jobs: [{ head: repo.head, status: 'completed' }],
      repositoryPath: repo.directory, defaultBranch,
    });
    expect(policy.reviewDrafts()).toBe(true);
    expect(defaultBranch).not.toHaveBeenCalled();
  });

  it('falls back to the default branch when the stored head is no longer in the clone', async () => {
    const repo = repository({ '.opengreptile/config.json': JSON.stringify({ reviewDrafts: true }) });
    const policy = await repositoryPolicy({
      owner: 'acme', repo: 'app', jobs: [{ head: 'f'.repeat(40), status: 'completed' }],
      repositoryPath: repo.directory, defaultBranch: async () => repo.head,
    });
    expect(policy.reviewDrafts()).toBe(true);
  });

  it('fails with the reason to fix instead of a bare 409', async () => {
    await expect(repositoryPolicy({
      owner: 'acme', repo: 'app', jobs: [], repositoryPath: '/nonexistent/checkout',
      defaultBranch: async () => {
        throw new WorkerError('github_failed', false, 'the GitHub API could not read acme/app on the default branch: HTTP 404: Not Found');
      },
    })).rejects.toMatchObject({
      code: 'preview_unavailable',
      detail: expect.stringContaining('HTTP 404: Not Found'),
    });

    await expect(repositoryPolicy({ owner: 'acme', repo: 'app', jobs: [], repositoryPath: '/nonexistent/checkout' }))
      .rejects.toMatchObject({ code: 'preview_unavailable', detail: expect.stringContaining('no checkout of acme/app') });
  });

  it('rejects a name that is not a repository before touching the filesystem', async () => {
    await expect(repositoryPolicy({ owner: 'acme', repo: '..', jobs: [], repositoryPath: '/tmp' }))
      .rejects.toMatchObject({ code: 'preview_unavailable' });
    await expect(repositoryPolicy({ owner: 'a b', repo: 'app', jobs: [], repositoryPath: '/tmp' }))
      .rejects.toMatchObject({ code: 'preview_unavailable' });
  });
});

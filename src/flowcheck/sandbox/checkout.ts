import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { chmod, lstat, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const COMMIT_ID = /^[0-9a-f]{40}$/;

function restrictedEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: 'C.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

function prepareDestination(destDir: string): void {
  if (!isAbsolute(destDir)) throw new Error('destination must be absolute');
  if (existsSync(destDir) && (!statSync(destDir).isDirectory() || readdirSync(destDir).length > 0)) {
    throw new Error('destination is not empty');
  }
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
}

/** Exports a commit's tree into an empty directory: `git archive | tar -x`. */
export async function exportCommit(
  repoPath: string,
  sha: string,
  destDir: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!COMMIT_ID.test(sha)) throw new Error('invalid commit id');
  prepareDestination(destDir);
  if (signal?.aborted) throw new Error('checkout aborted');

  await new Promise<void>((resolve, reject) => {
    const env = restrictedEnv();
    const git = spawn('git', ['-C', repoPath, 'archive', '--format=tar', sha], {
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const tar = spawn('tar', ['-x', '-C', destDir], {
      env,
      stdio: ['pipe', 'ignore', 'ignore'],
    });

    let settled = false;
    let remaining = 2;

    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (error) {
        git.kill();
        tar.kill();
        reject(error);
      } else {
        resolve();
      }
    };
    const onAbort = () => finish(new Error('checkout aborted'));
    const failed = () => finish(new Error('checkout failed'));
    const exited = (code: number | null) => {
      if (code !== 0) return failed();
      if (--remaining === 0) finish();
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    git.on('error', failed);
    tar.on('error', failed);
    git.on('close', exited);
    tar.on('close', exited);
    git.stdout.on('error', failed);
    tar.stdin.on('error', failed);
    git.stdout.pipe(tar.stdin);
  });
}

/**
 * Makes an exported tree writable by the sandbox user (uid 1000), whatever uid the worker runs as.
 * Symlinks are skipped: chmod follows them, and a symlink in PR code must not change the mode of a
 * file outside the checkout.
 */
export async function makeTreeWritable(root: string): Promise<void> {
  const info = await lstat(root);
  if (info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    await chmod(root, 0o777);
    for (const entry of await readdir(root)) await makeTreeWritable(join(root, entry));
  } else if (info.isFile()) {
    await chmod(root, (info.mode & 0o777) | 0o666);
  }
}

import { execFileSync } from 'node:child_process';
import { sourceAllowed } from '../../review/context.ts';
import { MAX_GIT_OUTPUT } from '../../review/git.ts';

/** Changed paths between two commits. `--no-renames` lists both names of a rename, so each one is checked. */
export function changedPathsBetween(repositoryPath: string, base: string, head: string): string[] {
  const output = execFileSync('git', ['diff', '--name-only', '-z', '--no-renames', base, head], { cwd: repositoryPath, encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT });
  return output.split('\0').filter((path) => path !== '');
}

/** CLI-132: changed paths the review engine never reads because they look like secrets. `--include` names are sent, so they are not held back. */
export function heldBackSensitivePaths(paths: string[], include: readonly string[] = []): string[] {
  return paths.filter((path) => !include.includes(path) && !sourceAllowed(path));
}

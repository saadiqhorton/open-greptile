import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { dataDir, defaultProvider, getProvider } from '../config.ts';
import { runReview } from '../../review/index.ts';
import { resolveRunTier } from '../../review/run-tier.ts';
import type { ReviewResult } from '../../review/types.ts';
import { getKnowledge, reviewDefaults, settingsFor } from '../store.ts';
import { ApiProblem } from './problem.ts';
import { activeRulesFor } from './rules.ts';
import { listStoredRules } from './rules-store.ts';
import type { ApiRoute } from './router.ts';
import { maxReviewRequestBodyBytes, type CheckedOutCommits, type CheckoutInput, type ReviewRunInput } from './review-create.ts';

const git = promisify(execFile);
const fullCommitId = /^[0-9a-f]{40}$/;

/**
 * Fetches full commit ids from GitHub into the bare clone at `bareRepositoryPathFor(owner, repo)`.
 * In the worker this is `fetchCommitsIntoClone` from github.ts, which holds the installation token.
 */
export type CommitFetcher = (input: { owner: string; repo: string; shas: string[]; signal?: AbortSignal }) => Promise<string>;

/** The bare clone the worker keeps for a repository; the same path github.ts fetches into. */
export function bareRepositoryPathFor(owner: string, repo: string) {
  return join(dataDir, 'git', owner.toLowerCase(), repo.toLowerCase());
}

/** The full commit id `key` names in the clone, or undefined when the clone does not hold it. */
async function resolveCommit(repositoryPath: string, key: string): Promise<string | undefined> {
  try {
    const { stdout } = await git('git', ['-C', repositoryPath, 'rev-parse', '--verify', '--quiet', `${key}^{commit}`]);
    return stdout.trim();
  } catch {
    return undefined;
  }
}

/**
 * Resolves both commit keys in the worker's clone. Keys missing from the clone are fetched from
 * GitHub, but git can only fetch full object ids, so an abbreviated key that is absent is refused.
 */
export async function checkoutCommits(input: CheckoutInput, fetchCommits: CommitFetcher): Promise<CheckedOutCommits> {
  const repositoryPath = bareRepositoryPathFor(input.owner, input.repo);
  const keys = [input.baseCommitKey, input.headCommitKey];
  let resolved = await Promise.all(keys.map((key) => resolveCommit(repositoryPath, key)));
  if (resolved.includes(undefined)) {
    const missing = keys.filter((_, index) => resolved[index] === undefined);
    if (missing.some((key) => !fullCommitId.test(key))) {
      throw new ApiProblem(422, 'commit_unavailable', 'Commit unavailable', 'The worker can fetch only full 40-character commit ids that are not already in its clone; use the full commit id.');
    }
    await fetchCommits({ owner: input.owner, repo: input.repo, shas: missing, signal: input.signal });
    resolved = await Promise.all(keys.map((key) => resolveCommit(repositoryPath, key)));
  }
  const [base, head] = resolved;
  if (base === undefined || head === undefined) {
    throw new ApiProblem(422, 'commit_unavailable', 'Commit unavailable', 'A commit is not in the repository on GitHub, so the review cannot run.');
  }
  return { repositoryPath, base, head };
}

/**
 * API-57: writes a DIFF review's diff onto `base` and returns the new commit's full id. The diff is
 * applied to a scratch index, so the clone's refs and worktree are never touched.
 */
export async function applyDiffOnBase(input: { repositoryPath: string; base: string; diff: string; signal: AbortSignal }): Promise<string> {
  const scratch = await mkdtemp(join(tmpdir(), 'og-diff-'));
  try {
    const patch = join(scratch, 'change.diff');
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, 'index') };
    const repo = ['-C', input.repositoryPath];
    await writeFile(patch, input.diff);
    await git('git', [...repo, 'read-tree', input.base], { env, signal: input.signal });
    try {
      await git('git', [...repo, 'apply', '--cached', patch], { env, signal: input.signal });
    } catch {
      throw new ApiProblem(422, 'diff_not_applicable', 'Diff not applicable', 'The diff does not apply to the first commit key.');
    }
    const { stdout: tree } = await git('git', [...repo, 'write-tree'], { env, signal: input.signal });
    const { stdout: commit } = await git(
      'git',
      [...repo, '-c', 'user.name=OpenGreptile', '-c', 'user.email=review@opengreptile.invalid', 'commit-tree', tree.trim(), '-p', input.base, '-m', 'Diff under review'],
      { env, signal: input.signal },
    );
    return commit.trim();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Runs the review engine on a checked-out range. The provider, dashboard review defaults, the
 * maintainer notes and the custom rules come from the worker's store, as the PR review path uses them.
 */
export async function runCommitReview(input: ReviewRunInput): Promise<ReviewResult> {
  const provider = getProvider(settingsFor(input.owner, input.repo).provider ?? defaultProvider);
  const knowledge: Array<{ title: string; content: string }> = [];
  const notes = getKnowledge(input.owner, input.repo);
  if (notes) knowledge.push({ title: 'Maintainer notes', content: notes });
  if (input.instructions) knowledge.push({ title: 'Review instructions', content: input.instructions });
  const storedRules = listStoredRules();
  const settingsDefaults = reviewDefaults(input.owner, input.repo);
  // A named tier replaces the repository's configured tier; omitting it uses that tier (API-62). A manual run always resolves to a tier.
  const decision = await resolveRunTier({
    repositoryPath: input.repositoryPath,
    base: input.base,
    head: input.head,
    policyRef: input.base,
    settingsDefaults,
    request: input.requestedTier,
    dryRun: false,
    manual: true,
    signal: input.signal,
  });
  return runReview({
    repositoryPath: input.repositoryPath,
    base: input.base,
    head: input.head,
    provider,
    signal: input.signal,
    ...(decision.tier ? { tier: decision.tier } : {}),
    settingsDefaults,
    customRules: (path) => activeRulesFor(input.owner, input.repo, path, storedRules),
    knowledge,
  });
}

/**
 * Demo mode never reads GitHub or calls a model, so creating a review is refused before any record
 * is written. The created-review routes still answer reads.
 */
export function refusedReviewCreateRoutes(): ApiRoute[] {
  return [{
    method: 'POST',
    permission: 'reviews:create',
    path: '/v1/code-reviews',
    bodyLimit: maxReviewRequestBodyBytes,
    handler: async () => {
      throw new ApiProblem(
        409,
        'demo_read_only',
        'Demo mode',
        'Reviews cannot be created in demo mode, which never contacts GitHub or a model. Start the worker without --demo to create reviews.',
      );
    },
  }];
}

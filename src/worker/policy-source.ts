import { ReviewPolicy, type ReviewSettings } from '../review/policy.ts';
import { Repository } from '../review/git.ts';
import { WorkerError } from './github.ts';
import { errorDetail, redact } from './redact.ts';
import type { Job } from './types.ts';

const ownerPattern = /^[\w-]+$/;
const repoPattern = /^[\w.-]+$/;

/**
 * Which commit the rule tester reads a repository's `.opengreptile/config.json` from.
 *
 * A reviewed head first, because that is the configuration a review just used.
 * Before the repository's first review there is no job to take a head from, so
 * the caller supplies the default branch head instead (fetched into the worker's
 * bare clone). That is what makes the tester usable at setup time, which is
 * exactly when a maintainer wants to try rules.
 */
export async function repositoryPolicy(options: {
  owner: string;
  repo: string;
  jobs: Array<Pick<Job, 'head' | 'status'>>;
  repositoryPath: string;
  /** Resolves the default branch head into the clone; absent when it cannot be asked. */
  defaultBranch?: () => Promise<string>;
  /** Dashboard default layers, lowest precedence first; repository files still override them. */
  defaults?: readonly ReviewSettings[];
}): Promise<ReviewPolicy> {
  if (!ownerPattern.test(options.owner) || !repoPattern.test(options.repo) || ['.', '..'].includes(options.repo)) {
    throw new WorkerError('preview_unavailable', false, 'owner and repo must name a GitHub repository');
  }
  const repository = new Repository(options.repositoryPath);
  const job = options.jobs.find((item) => item.status === 'completed') ?? options.jobs[0];
  const candidates: Array<() => Promise<string>> = [];
  if (job) candidates.push(() => repository.resolve(job.head));
  if (options.defaultBranch) candidates.push(options.defaultBranch);

  let lastError: unknown;
  const tried: string[] = [];
  for (const candidate of candidates) {
    try {
      const head = await candidate();
      const policy = new ReviewPolicy();
      await policy.load(repository, await repository.tree(head), options.defaults);
      return policy;
    } catch (error) {
      lastError = error;
      tried.push(error instanceof WorkerError && error.detail ? error.detail : redact(errorDetail(error)));
    }
  }
  throw new WorkerError(
    'preview_unavailable',
    false,
    tried.length
      ? tried.join('; ')
      : `the worker has no checkout of ${options.owner}/${options.repo}, so its configuration cannot be read`,
  );
}

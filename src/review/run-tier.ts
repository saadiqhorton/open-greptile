import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Repository } from './git.ts';
import { ReviewPolicy, type ReviewSettings } from './policy.ts';
import { resolveTier } from './tiers.ts';
import type { TierDecision, TierInput, TierRequest } from './tier-contract.ts';
import { errorDetail, redact } from '../worker/redact.ts';

const git = promisify(execFile);

/** File, line and directory counts of the change, from the clone (TIER-4). Zero when git cannot answer. */
async function changeStats(repositoryPath: string, base: string, head: string, signal: AbortSignal | undefined) {
  const stats = await git('git', ['-C', repositoryPath, 'diff', '--numstat', '-z', '--no-renames', base, head, '--'], { signal, maxBuffer: 64 * 1024 * 1024 })
    .then(({ stdout }) => stdout)
    .catch((error) => {
      console.warn(`The change size could not be read for the review tier (${redact(errorDetail(error))}).`);
      return '';
    });
  const entries = stats.split('\0').filter(Boolean);
  const directories = new Set<string>();
  let changedLines = 0;
  for (const entry of entries) {
    const first = entry.indexOf('\t');
    const second = entry.indexOf('\t', first + 1);
    // A binary file reports `-` for its counts; `Number('-')` is NaN, so it adds no lines.
    changedLines += (Number(entry.slice(0, first)) || 0) + (Number(entry.slice(first + 1, second)) || 0);
    const path = entry.slice(second + 1);
    const slash = path.lastIndexOf('/');
    directories.add(slash < 0 ? '' : path.slice(0, slash));
  }
  return { filesChanged: entries.length, changedLines, changedDirectories: [...directories] };
}

export interface RunTierInput {
  repositoryPath: string;
  base: string;
  head: string;
  /** The revision whose .opengreptile config sets the tier. runReview reads its policy from the same revision. */
  policyRef: string;
  settingsDefaults?: readonly ReviewSettings[];
  /** Pull request facts for tier rules; a run without a pull request has none. */
  facts?: { labels: string[]; targetBranch: string };
  /** A comment, CLI or API request. Undefined when no request was made. */
  request: TierRequest | undefined;
  /** A local run never posts, so Auto runs at BASE. */
  dryRun: boolean;
  /** A manual run under NONE still reviews, at the depth the auto heuristic picks (TIER-4). */
  manual: boolean;
  signal?: AbortSignal;
}

/** The one tier resolution every review path uses: PR worker, API commit review and local CLI. */
export async function resolveRunTier(input: RunTierInput): Promise<TierDecision> {
  const repository = new Repository(input.repositoryPath, input.signal);
  const policy = new ReviewPolicy();
  await policy.load(repository, await repository.tree(input.policyRef), input.settingsDefaults);
  const changes = await changeStats(input.repositoryPath, input.base, input.head, input.signal);
  const tierInput: TierInput = {
    facts: {
      labels: input.facts?.labels ?? [],
      targetBranch: input.facts?.targetBranch ?? '',
      filesChanged: changes.filesChanged,
      changedLines: changes.changedLines,
      changedDirectories: changes.changedDirectories,
      effortForDirectory: (directory) => policy.effortForDirectory(directory),
    },
    dashboardEffort: policy.dashboardEffort(),
    autoMaxTier: policy.autoMaxTier() ?? undefined,
    rules: policy.tierRules(),
    request: input.request,
    dryRun: input.dryRun,
  };
  const decision = resolveTier(tierInput);
  if (decision.tier || !input.manual) return decision;
  return resolveTier({ ...tierInput, request: { tier: 'AUTO', source: input.request?.source ?? 'api' } });
}

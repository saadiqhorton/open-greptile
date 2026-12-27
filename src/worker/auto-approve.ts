import { z } from 'zod';
import { globMatch, type MatchedFilter, type PullRequestFacts } from '../review/filters.ts';
import type { ReviewResult } from '../review/types.ts';
import type { Job } from './types.ts';
import type { FlowcheckHookResult } from './flowcheck-hook.ts';

/** Risk levels, lowest first. `critical` is the default ceiling, which caps nothing. */
export const riskLevels = ['low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof riskLevels)[number];

const riskRank = (level: RiskLevel) => riskLevels.indexOf(level);

const globList = z.array(z.string().max(300)).max(64);
const keywordText = z.string().max(10_000);

/**
 * `autoApprove.filters` (APPR-16, APPR-22 to APPR-29). Include lists need at least one match; exclude lists
 * need none. Branch, author, label and repository globs compare case-insensitively; keywords are substrings
 * of the title and description, one per line. Path entries match a glob, the exact path, or anything beneath
 * a directory entry; every changed file (both sides of a rename) is checked.
 */
export const autoApproveFiltersSchema = z.object({
  includePaths: globList.optional(),
  excludePaths: globList.optional(),
  includeAuthors: globList.optional(),
  excludeAuthors: globList.optional(),
  includeBranches: globList.optional(),
  excludeBranches: globList.optional(),
  labels: globList.optional(),
  disabledLabels: globList.optional(),
  includeKeywords: keywordText.optional(),
  ignoreKeywords: keywordText.optional(),
  includeRepositories: globList.optional(),
  excludeRepositories: globList.optional(),
});
export type AutoApproveFilterSet = z.infer<typeof autoApproveFiltersSchema>;

/** `autoApprove` settings. Unknown keys (such as `instructions`, APPR-17) are stripped. */
export const autoApprovePolicySchema = z.object({
  enabled: z.boolean().optional(),
  riskCeiling: z.enum(riskLevels).optional(),
  filters: autoApproveFiltersSchema.optional(),
  /** Org risk definitions (APPR-21). Read only from dashboard defaults; a config file's value is ignored. */
  riskDefinitions: z.string().max(10_000).optional(),
});
export type AutoApprovePolicy = z.infer<typeof autoApprovePolicySchema>;

/**
 * The policy a decision reads. `filters` is one layer's object; `filterSets` holds several layers' objects that
 * all must pass (the stricter-wins form, APPR-14 and APPR-15).
 */
export interface ApprovalPolicy {
  enabled?: boolean;
  riskCeiling?: RiskLevel;
  filters?: AutoApproveFilterSet;
  filterSets?: AutoApproveFilterSet[];
}

export interface ResolvedAutoApprovePolicy {
  enabled: boolean;
  riskCeiling: RiskLevel;
  filterSets?: AutoApproveFilterSet[];
}

function filterSetsOf(policy: ApprovalPolicy | undefined): AutoApproveFilterSet[] {
  return [...(policy?.filterSets ?? []), ...(policy?.filters ? [policy.filters] : [])];
}

/**
 * Stricter-wins across the layers of one scope (APPR-14): the dashboard default and each config file. Every
 * field a layer sets counts: `enabled` needs every set value true, the lowest riskCeiling wins, and every
 * filter object applies. A field no layer sets stays unset.
 */
export function mergeAutoApprovePolicies(layers: ReadonlyArray<AutoApprovePolicy | undefined>): ApprovalPolicy | undefined {
  const defined = layers.filter((layer): layer is AutoApprovePolicy => layer !== undefined);
  if (defined.length === 0) return undefined;
  const enabled = defined.flatMap((layer) => (layer.enabled === undefined ? [] : [layer.enabled]));
  const ceilings = defined.flatMap((layer) => (layer.riskCeiling === undefined ? [] : [riskRank(layer.riskCeiling)]));
  const filterSets = defined.flatMap((layer) => (layer.filters === undefined ? [] : [layer.filters]));
  return {
    ...(enabled.length ? { enabled: enabled.every(Boolean) } : {}),
    ...(ceilings.length ? { riskCeiling: riskLevels[Math.min(...ceilings)] ?? 'critical' } : {}),
    ...(filterSets.length ? { filterSets } : {}),
  };
}

/**
 * Strictest-wins across config scopes (APPR-15). Enabled only when every scope sets
 * `enabled: true`; the lowest riskCeiling wins; every scope's filters apply. A scope without the setting counts as
 * disabled with no cap.
 */
export function strictestAutoApprovePolicy(scopes: ReadonlyArray<ApprovalPolicy | undefined>): ResolvedAutoApprovePolicy {
  if (scopes.length === 0) return { enabled: false, riskCeiling: 'critical' };
  const enabled = scopes.every((scope) => scope?.enabled === true);
  const lowest = Math.min(...scopes.map((scope) => riskRank(scope?.riskCeiling ?? 'critical')));
  const filterSets = scopes.flatMap(filterSetsOf);
  return { enabled, riskCeiling: riskLevels[lowest] ?? 'critical', ...(filterSets.length ? { filterSets } : {}) };
}

/** The pull request as GitHub reports it now, read fresh before any decision or write. */
export interface PullSnapshot {
  headSha: string | undefined;
  open: boolean;
  merged: boolean;
  draft: boolean;
  facts: PullRequestFacts;
  /** `owner/repo` of the pull request. */
  repository?: string;
  /** Changed file paths, both sides of a rename. Undefined when the file list was not read. */
  paths?: string[];
}

export interface AutoApprovalInput {
  policy: ApprovalPolicy | undefined;
  review: Pick<ReviewResult, 'verdict' | 'confidence' | 'findings' | 'outsideDiff' | 'coverage' | 'riskLevel'>;
  /** The head the review ran on (`job.head`). */
  reviewedHead: string;
  pull: PullSnapshot;
  /** The regular review filter for these facts (`ReviewPolicy.filter`); a match means the PR is not reviewed. */
  reviewFilter: (facts: PullRequestFacts) => MatchedFilter | undefined;
  /** Risk from the classifier, when one exists. */
  riskLevel?: RiskLevel;
}

/** Labels that always withhold approval (APPR-4), compared case-insensitively. */
export const withholdingLabels = ['do-not-merge', 'manual-review'] as const;

export type WithholdReason =
  | 'disabled'
  | 'incomplete'
  | 'not_clean'
  | 'findings'
  | 'merged'
  | 'closed'
  | 'draft'
  | 'head_moved'
  | 'blocked_label'
  | 'filtered'
  | 'approval_filtered'
  | 'risk_unassessed'
  | 'risk_above_ceiling';

export type AutoApprovalDecision =
  | { approve: true; input: AutoApprovalInput }
  | { approve: false; reason: WithholdReason; input: AutoApprovalInput };

/**
 * Flowcheck gate (FLOW-1). When the repository's `autoApprove` run setting is on, approval waits for
 * the Flowcheck result and proceeds only on a `passed` run; any other outcome, or no result at all,
 * withholds it by disabling this decision's policy. When the setting is off the run is ignored.
 */
export function gateApprovalOnFlowcheck<Policy extends ApprovalPolicy>(
  policy: Policy | undefined,
  flowcheckAutoApprove: boolean,
  status: FlowcheckHookResult['flowcheckStatus'] | undefined,
): Policy | { enabled: false; riskCeiling?: RiskLevel } | undefined {
  if (!flowcheckAutoApprove) return policy;
  return status === 'passed' ? policy : { ...policy, enabled: false };
}

const ci = (pattern: string, value: string) => globMatch(pattern.toLowerCase(), value.toLowerCase());

/** A list field passes when an include list has a match among `values` and no exclude pattern matches any of them. */
function listPasses(values: readonly string[], includes: readonly string[] | undefined, excludes: readonly string[] | undefined) {
  const included = !includes?.length || values.some((value) => includes.some((pattern) => ci(pattern, value)));
  return included && !values.some((value) => excludes?.some((pattern) => ci(pattern, value)));
}

/** A path entry covers the exact path, a glob match, or everything beneath a directory entry (APPR-24). */
function pathMatches(pattern: string, file: string) {
  const directory = pattern.replace(/\/+$/, '');
  return globMatch(pattern, file) || (directory !== '' && (file === directory || file.startsWith(`${directory}/`)));
}

function keywordLines(text: string | undefined) {
  return (text ?? '').split(/\r?\n/).map((line) => line.trim().toLowerCase()).filter(Boolean);
}

/**
 * True when one filter set passes for this pull request (APPR-16, APPR-22 to APPR-29). Unknown changed files
 * fail a path filter closed.
 */
export function approvalFiltersPass(filters: AutoApproveFilterSet, pull: PullSnapshot): boolean {
  const labels = pull.facts.labels ?? [];
  const author = pull.facts.author ?? '';
  const branch = pull.facts.baseBranch ?? '';
  const text = `${pull.facts.title ?? ''}\n${pull.facts.description ?? ''}`.toLowerCase();

  const repositoryPasses = listPasses([pull.repository ?? ''], filters.includeRepositories, filters.excludeRepositories);
  const labelsPass = listPasses(labels, filters.labels, filters.disabledLabels);
  const authorsPass = listPasses([author], filters.includeAuthors, filters.excludeAuthors);
  const branchesPass = listPasses([branch], filters.includeBranches, filters.excludeBranches);
  const includeKeywords = keywordLines(filters.includeKeywords);
  const keywordsPass = (!includeKeywords.length || includeKeywords.some((keyword) => text.includes(keyword)))
    && !keywordLines(filters.ignoreKeywords).some((keyword) => text.includes(keyword));

  const includePaths = filters.includePaths ?? [];
  const excludePaths = filters.excludePaths ?? [];
  const files = pull.paths;
  const pathsPass = (() => {
    if (includePaths.length === 0 && excludePaths.length === 0) return true;
    if (files === undefined) return false;
    if (includePaths.length > 0 && (files.length === 0 || !files.every((file) => includePaths.some((pattern) => pathMatches(pattern, file))))) return false;
    return !files.some((file) => excludePaths.some((pattern) => pathMatches(pattern, file)));
  })();

  return repositoryPasses && labelsPass && authorsPass && branchesPass && keywordsPass && pathsPass;
}

/** Pure decision (APPR-2, 4, 5, 6, 7, 9, 13, 16, 18, 22-29). The first failing rule decides. */
export function decideAutoApproval(input: AutoApprovalInput): AutoApprovalDecision {
  const withhold = (reason: WithholdReason): AutoApprovalDecision => ({ approve: false, reason, input });
  const { policy, review, pull } = input;

  if (policy?.enabled !== true) return withhold('disabled');
  if (review.verdict === 'incomplete' || review.coverage?.some((item) => item.kind === 'unresolved')) return withhold('incomplete');
  if (review.verdict !== 'clean' || review.findings.length > 0 || review.outsideDiff.length > 0) return withhold('findings');
  if (review.confidence !== 5) return withhold('not_clean');

  if (pull.merged) return withhold('merged');
  if (!pull.open) return withhold('closed');
  if (pull.draft) return withhold('draft');
  if (pull.headSha !== input.reviewedHead) return withhold('head_moved');

  const labels = (pull.facts.labels ?? []).map((label) => label.toLowerCase());
  if (withholdingLabels.some((label) => labels.includes(label))) return withhold('blocked_label');
  if (input.reviewFilter(pull.facts)) return withhold('filtered');
  if (!filterSetsOf(policy).every((filters) => approvalFiltersPass(filters, pull))) return withhold('approval_filtered');

  const ceiling = policy.riskCeiling ?? 'critical';
  if (ceiling !== 'critical') {
    const riskLevel = input.riskLevel ?? review.riskLevel;
    if (riskLevel === undefined) return withhold('risk_unassessed');
    if (riskRank(riskLevel) > riskRank(ceiling)) return withhold('risk_above_ceiling');
  }

  return { approve: true, input };
}

export interface PullResponse {
  data: {
    state?: string;
    merged_at?: string | null;
    draft?: boolean;
    title?: string;
    body?: string | null;
    user?: { login?: string | null } | null;
    base?: { ref?: string } | null;
    head?: { sha?: string } | null;
    labels?: Array<{ name?: string } | null>;
  };
}

export interface ReviewRecord {
  id: number;
  state?: string;
  commit_id?: string | null;
  user?: { login?: string | null } | null;
}

export interface ChangedFileRecord {
  filename: string;
  previous_filename?: string | null;
}

/** The GitHub calls auto-approve needs. The real client must paginate `listReviews` and `listFiles`. */
export interface AutoApproveClient {
  getPull(query: { owner: string; repo: string; pull_number: number }): Promise<PullResponse>;
  listReviews(query: { owner: string; repo: string; pull_number: number }): Promise<ReviewRecord[]>;
  /** Changed files; read only when the policy has path filters. Without it, path filters withhold. */
  listFiles?(query: { owner: string; repo: string; pull_number: number }): Promise<ChangedFileRecord[]>;
  createReview(query: { owner: string; repo: string; pull_number: number; commit_id: string; event: 'APPROVE' }): Promise<unknown>;
  dismissReview(query: { owner: string; repo: string; pull_number: number; review_id: number; message: string }): Promise<unknown>;
}

/** Reads the pull request now, mapped to the fields a decision needs. The file list is read only for path filters. */
export async function readPull(client: AutoApproveClient, job: Pick<Job, 'owner' | 'repo' | 'number'>, policy?: ApprovalPolicy): Promise<PullSnapshot> {
  const params = { owner: job.owner, repo: job.repo, pull_number: job.number };
  const { data } = await client.getPull(params);
  const pathFilters = filterSetsOf(policy).some((filters) => (filters.includePaths?.length ?? 0) + (filters.excludePaths?.length ?? 0) > 0);
  // Unread paths withhold approval; a failed read must not stop an earlier approval being dismissed.
  const files = pathFilters && client.listFiles ? await client.listFiles(params).catch(() => undefined) : undefined;
  const paths = files?.flatMap((file) => [file.filename, file.previous_filename].filter((name): name is string => Boolean(name)));
  return {
    headSha: data.head?.sha,
    open: data.state === 'open',
    merged: Boolean(data.merged_at),
    draft: data.draft !== false,
    repository: `${job.owner}/${job.repo}`,
    paths,
    facts: {
      labels: (data.labels ?? []).map((label) => label?.name ?? '').filter(Boolean),
      author: data.user?.login ?? undefined,
      baseBranch: data.base?.ref ?? undefined,
      title: data.title,
      description: (data.body ?? '').slice(0, 4000),
    },
  };
}

export type AutoApprovalOutcome =
  | { approved: true; alreadyApproved: boolean; dismissed: number }
  | { approved: false; reason: WithholdReason | 'no_bot_identity'; dismissed: number };

/**
 * Applies a decision. Re-reads the pull request and re-decides against it before any
 * write, so a head move or a label change since the review withholds approval (APPR-7).
 * Approves the reviewed head only (`commit_id`), dismisses this bot's earlier approvals
 * on other commits (APPR-8), and posts no comment (APPR-11). Human reviews are not read
 * for decisions (APPR-9). Withholding dismisses any bot approval still standing.
 * Errors from GitHub propagate; the caller decides whether a failure fails the job. An older run that
 * finishes after the head moved leaves the current head's approval to the run that reviewed it.
 */
export async function applyAutoApproval(
  client: AutoApproveClient,
  job: Pick<Job, 'owner' | 'repo' | 'number' | 'head'>,
  decision: AutoApprovalDecision,
  /** A run that failed has no verdict on its own commit, so an approval of that commit, or a newer one, stands. */
  options: { failedRun?: boolean } = {},
): Promise<AutoApprovalOutcome> {
  const botLogin = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  if (!botLogin) return { approved: false, reason: 'no_bot_identity', dismissed: 0 };

  const fresh = await readPull(client, job, decision.input.policy);
  const effective = decision.approve ? decideAutoApproval({ ...decision.input, pull: fresh }) : decision;
  const params = { owner: job.owner, repo: job.repo, pull_number: job.number };

  const reviews = await client.listReviews(params);
  const botApprovals = reviews.filter(
    (review) => review.state === 'APPROVED' && review.user?.login?.toLowerCase() === botLogin,
  );
  const headMoved = !effective.approve && effective.reason === 'head_moved';
  const stale = botApprovals.filter((review) => effective.approve
    ? review.commit_id !== job.head
    : options.failedRun
      ? review.commit_id !== job.head && review.commit_id !== fresh.headSha
      : !headMoved || review.commit_id !== fresh.headSha);
  for (const review of stale) {
    await client.dismissReview({ ...params, review_id: review.id, message: 'Superseded by a newer review.' });
  }
  const dismissed = stale.length;

  if (!effective.approve) return { approved: false, reason: effective.reason, dismissed };

  const current = botApprovals.some((review) => review.commit_id === job.head);
  if (current) return { approved: true, alreadyApproved: true, dismissed };

  await client.createReview({ ...params, commit_id: job.head, event: 'APPROVE' });
  return { approved: true, alreadyApproved: false, dismissed };
}

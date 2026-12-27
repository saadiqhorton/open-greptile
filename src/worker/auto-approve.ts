import { z } from 'zod';
import type { MatchedFilter, PullRequestFacts } from '../review/filters.ts';
import type { ReviewResult } from '../review/types.ts';
import type { Job } from './types.ts';
import type { FlowcheckHookResult } from './flowcheck-hook.ts';

/** Risk levels, lowest first. `critical` is the default ceiling, which caps nothing. */
export const riskLevels = ['low', 'medium', 'high', 'critical'] as const;
export type RiskLevel = (typeof riskLevels)[number];

const riskRank = (level: RiskLevel) => riskLevels.indexOf(level);

/** `autoApprove` settings. Unknown keys (such as `instructions`, APPR-17) are stripped. */
export const autoApprovePolicySchema = z.object({
  enabled: z.boolean().optional(),
  riskCeiling: z.enum(riskLevels).optional(),
});
export type AutoApprovePolicy = z.infer<typeof autoApprovePolicySchema>;

export interface ResolvedAutoApprovePolicy {
  enabled: boolean;
  riskCeiling: RiskLevel;
}

/**
 * Strictest-wins across config scopes (APPR-15). Enabled only when every scope sets
 * `enabled: true`; the lowest riskCeiling wins. A scope without the setting counts as
 * disabled with no cap.
 */
export function strictestAutoApprovePolicy(scopes: ReadonlyArray<AutoApprovePolicy | undefined>): ResolvedAutoApprovePolicy {
  if (scopes.length === 0) return { enabled: false, riskCeiling: 'critical' };
  const enabled = scopes.every((scope) => scope?.enabled === true);
  const lowest = Math.min(...scopes.map((scope) => riskRank(scope?.riskCeiling ?? 'critical')));
  return { enabled, riskCeiling: riskLevels[lowest] ?? 'critical' };
}

/** The pull request as GitHub reports it now, read fresh before any decision or write. */
export interface PullSnapshot {
  headSha: string | undefined;
  open: boolean;
  merged: boolean;
  draft: boolean;
  facts: PullRequestFacts;
}

export interface AutoApprovalInput {
  policy: AutoApprovePolicy | undefined;
  review: Pick<ReviewResult, 'verdict' | 'confidence' | 'findings' | 'outsideDiff' | 'coverage'>;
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
export function gateApprovalOnFlowcheck<Policy extends AutoApprovePolicy>(
  policy: Policy | undefined,
  flowcheckAutoApprove: boolean,
  status: FlowcheckHookResult['flowcheckStatus'] | undefined,
): Policy | { enabled: false; riskCeiling?: RiskLevel } | undefined {
  if (!flowcheckAutoApprove) return policy;
  return status === 'passed' ? policy : { ...policy, enabled: false };
}

/** Pure decision (APPR-2, 4, 5, 6, 7, 9, 13, 18). The first failing rule decides. */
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

  const ceiling = policy.riskCeiling ?? 'critical';
  if (ceiling !== 'critical') {
    if (input.riskLevel === undefined) return withhold('risk_unassessed');
    if (riskRank(input.riskLevel) > riskRank(ceiling)) return withhold('risk_above_ceiling');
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

/** The GitHub calls auto-approve needs. The real client must paginate `listReviews`. */
export interface AutoApproveClient {
  getPull(query: { owner: string; repo: string; pull_number: number }): Promise<PullResponse>;
  listReviews(query: { owner: string; repo: string; pull_number: number }): Promise<ReviewRecord[]>;
  createReview(query: { owner: string; repo: string; pull_number: number; commit_id: string; event: 'APPROVE' }): Promise<unknown>;
  dismissReview(query: { owner: string; repo: string; pull_number: number; review_id: number; message: string }): Promise<unknown>;
}

/** Reads the pull request now, mapped to the fields a decision needs. */
export async function readPull(client: AutoApproveClient, job: Pick<Job, 'owner' | 'repo' | 'number'>): Promise<PullSnapshot> {
  const { data } = await client.getPull({ owner: job.owner, repo: job.repo, pull_number: job.number });
  return {
    headSha: data.head?.sha,
    open: data.state === 'open',
    merged: Boolean(data.merged_at),
    draft: data.draft !== false,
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
): Promise<AutoApprovalOutcome> {
  const botLogin = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  if (!botLogin) return { approved: false, reason: 'no_bot_identity', dismissed: 0 };

  const fresh = await readPull(client, job);
  const effective = decision.approve ? decideAutoApproval({ ...decision.input, pull: fresh }) : decision;
  const params = { owner: job.owner, repo: job.repo, pull_number: job.number };

  const reviews = await client.listReviews(params);
  const botApprovals = reviews.filter(
    (review) => review.state === 'APPROVED' && review.user?.login?.toLowerCase() === botLogin,
  );
  const headMoved = !effective.approve && effective.reason === 'head_moved';
  const stale = botApprovals.filter((review) => effective.approve
    ? review.commit_id !== job.head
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

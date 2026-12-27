import type { ReviewSettings } from '../review/policy.ts';
import type { ReviewTier } from '../review/tier-contract.ts';

export type Mode = 'preview' | 'automatic';
export type ProviderName = 'ollama' | 'openai' | 'anthropic' | 'openai-compatible' | 'opencode' | 'codex-agent' | 'claude-code';
export type ReviewStageName = 'fetch' | 'preflight' | 'index' | 'model' | 'save' | 'publish';
export type PullRequestState = 'open' | 'closed' | 'merged';

export interface ReviewProgress {
  stage: ReviewStageName;
  completed: ReviewStageName[];
  automatic: boolean;
}

export interface Job {
  id: string;
  lease?: string;
  generation: number;
  owner: string;
  repo: string;
  repositoryId?: number;
  number: number;
  head: string;
  sourceAt?: number;
  installationId: number;
  status: string;
  pullState?: PullRequestState;
  /** When the pull request merged (ms since epoch), from Convex. Absent for pull requests that have not merged. */
  mergedAt?: number;
  /** The pull request's current head commit, which a force push can return to an older job. */
  pullHead?: string;
  createdAt: number;
  updatedAt?: number;
  attempts?: number;
  findingCount?: number;
  reviewId?: number;
  errorCode?: string;
  title?: string;
  author?: string;
  changedFiles?: number;
  baseBranch?: string;
  /** True for a job opened by a draft pull request (P2-04). */
  draft?: boolean;
  /** Why this job finished as `filtered`. Worker data, merged in by the worker (P2-03). */
  filterReason?: string;
  /** Why this job failed, in the operator's words. Worker data, never sent to Convex. */
  failureReason?: string;
  commentId?: number;
  parentCommentId?: number;
}

export interface RepoSettings {
  owner: string;
  repo: string;
  mode?: Mode;
  provider?: ProviderName;
  /** Repository-level review defaults; the repository's own `.opengreptile.json` files still win. */
  review?: ReviewSettings;
}

export const repoKey = (owner: string, repo: string) => `${owner}/${repo}`.toLowerCase();

export interface ReviewLink {
  path: string;
  title: string;
  url: string;
}

export interface CheckEvidence {
  name: string;
  status: string;
  conclusion: string | null;
  url: string;
}

/** A comment from the pull request conversation, as the worker read it from GitHub. */
export interface PullRequestComment {
  id: string;
  kind: 'comment' | 'review' | 'review_comment';
  author: string;
  avatarUrl?: string;
  body: string;
  url: string;
  createdAt: number;
  path?: string;
  line?: number;
  state?: string;
}

/** How a finding the bot posted on an earlier revision ended up (T01). */
export type FindingState = 'open' | 'addressed' | 'dismissed' | 'outdated';

/** A finding the bot posted before, as reconciled against the current revision. */
export interface PriorFinding {
  url: string;
  path: string;
  title: string;
  /** The line the thread was opened on; rows stored before it was kept have none. */
  line?: number;
  severity?: string;
  category?: string;
  /** GitHub thread `isResolved`. */
  resolved: boolean;
  /** The anchored line no longer matches at this head, so the finding moved or went away. */
  lineChanged: boolean;
}

/** A finding from an earlier revision joined with the state the worker gave it. */
export interface FindingStateRow extends PriorFinding {
  state: FindingState;
  observedAt: number;
}

/** One statement learned from reactions and finding history (T03). Worker-only data. */
export interface LearnedPreference {
  key: string;
  statement: string;
  evidence: number;
  /** A maintainer wrote or edited this statement, so a review never rewrites it. */
  manual: boolean;
  updatedAt: number;
}

/** A prior finding thread, with the reactions maintainers left on it. */
export type PriorDiscussionComment = { url: string; title: string; path: string; down: number; up: number };

/** What the worker knows about the bot's earlier findings on a pull request. */
export interface PriorDiscussion {
  unresolved: PriorDiscussionComment[];
  feedback: PriorDiscussionComment[];
  findings: PriorFinding[];
  /**
   * The read from GitHub threw, so the three lists above are empty because they
   * are unknown, not because the pull request has no earlier findings. The worker
   * keeps the memory it already has when this is set.
   */
  readFailed: boolean;
}

export type StoredReview = import('../review/index.ts').ReviewResult & {
  /** Prevents the dashboard from publishing an experimental Pi preview run. */
  durablePreview?: true;
  unresolved?: ReviewLink[];
  checks?: CheckEvidence[];
  /** How many stored reviews this pull request has, this one included (footer `Reviews (N)`). */
  reviews?: number;
  /** The reviewed head commit: its link and full message, from the worker's clone. */
  commit?: { sha: string; url: string; message: string };
  /** The tier this review ran at: BASE, PLUS or APEX (TIER-8). */
  tier?: ReviewTier;
};

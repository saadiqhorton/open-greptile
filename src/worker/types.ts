import type { FlowcheckOverrides } from '../flowcheck/types.ts';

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
  /** Flowcheck settings made on the dashboard. They win over the repository's .greptile/flowcheck.json. */
  flowcheck?: FlowcheckOverrides;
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

export type StoredReview = import('../review/index.ts').ReviewResult & {
  /** Prevents the dashboard from publishing an experimental Pi preview run. */
  durablePreview?: true;
  unresolved?: ReviewLink[];
  checks?: CheckEvidence[];
};

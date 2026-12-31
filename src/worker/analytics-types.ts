import type { Severity } from '../review/severity.ts';

/** Whether a posted finding was still open or was addressed by a later change (the finding states the bot recorded). */
export type FindingStatus = 'open' | 'addressed';

/**
 * Query for `GET /api/analytics`. Dates are `YYYY-MM-DD`; every field is optional.
 * `repository` and `author` take one or more names separated by commas.
 */
export interface AnalyticsQuery {
  from?: string;
  to?: string;
  repository?: string;
  author?: string;
  severity?: Severity;
  status?: FindingStatus;
  /** `true` keeps only findings marked as security issues; omitted keeps all. */
  security?: 'true';
}

/** One row of the Bugs Caught table: a finding in the selected period with the pull request it was posted on. */
export interface BugRow {
  repository: string;
  number: number;
  /** The pull request's page, or null when the review was not for a pull request. */
  pullRequest: string | null;
  pullRequestTitle: string;
  path: string;
  line: number;
  severity: Severity;
  security: boolean;
  status: FindingStatus;
  title: string;
  author: string;
  createdAt: string;
}

/** Reviewed pull requests in the period. Comments are the findings a review posted, after the severity and status filters. */
export interface PullRequestActivity {
  /** Reviewed pull requests merged in the period, counted by merge day (not review day). */
  mergedPullRequests: number;
  /** One entry per day in the range, oldest first. `comments` holds one count per pull request reviewed that day. */
  days: Array<{ date: string; pullRequests: number; reviews: number; comments: number[] }>;
  pullRequests: Array<{ repository: string; number: number; title: string; reviews: number; comments: number }>;
}

export interface AnalyticsReport {
  from: string;
  to: string;
  summary: { pullRequests: number; reviews: number; findings: number; repositories: number; addressed: number; addressedRate: number | null };
  /** One entry per day in the range, oldest first. */
  days: Array<{ date: string; reviews: number; findings: Record<Severity, number> }>;
  /** Finding states on closed or merged pull requests, by the day the pull request was opened; one entry per day, oldest first. */
  addressedDays: Array<{ date: string; tracked: number; addressed: number }>;
  /** Repositories by addressed rate, highest first. */
  addressedRepositories: Array<{ repository: string; tracked: number; addressed: number; rate: number }>;
  /** Most findings first. */
  repositories: Array<{ repository: string; reviews: number; findings: number }>;
  /** Most pull requests first. */
  contributors: Array<{ author: string; pullRequests: number; repositories: string[] }>;
  findings: Array<{ repository: string; number: number; path: string; line: number; severity: Severity; title: string; author: string; createdAt: string }>;
  /** Every finding in the selected period, newest first. */
  bugs: BugRow[];
  /** Choices for the filter controls, from all data rather than the filtered range. */
  options: { repositories: string[]; authors: string[] };
  /** Pull request activity for the PR Reviews charts. `mergedPullRequests` counts pull requests merged in the period, by merge time. */
  activity: PullRequestActivity;
}

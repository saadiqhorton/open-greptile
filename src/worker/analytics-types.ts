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
  /** Start of the range as an ISO 8601 instant. Must be given with endTime and cannot be combined with from or to. */
  startTime?: string;
  /** End of the range as an ISO 8601 instant. Must be given with startTime; the day it falls on is included. */
  endTime?: string;
  /** IANA time zone that startTime and endTime are read in. Defaults to UTC. */
  timeZone?: string;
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
  /** Thumbs on review comments over the repositories in the report. Votes carry no date, so these are totals. */
  reactions: ReactionSummary;
}

/** Thumbs on review comments: upvote and downvote totals, the share of votes that were upvotes, and the most upvoted comments. */
export interface ReactionSummary {
  upvotes: number;
  downvotes: number;
  /** Upvotes as a share of all votes, or null when no comment has been voted on. */
  ratio: number | null;
  /** Up to ten comments, most upvoted first. */
  mostUpvoted: Array<{ url: string; title: string; path: string; up: number; down: number }>;
}

/** One open security finding, as the Security Overview lists it. */
export interface SecurityOverviewFinding {
  /** Stable within the worker: the review id and the finding's position in that review. */
  id: string;
  repository: string;
  number: number;
  pullRequest: string | null;
  pullRequestTitle: string;
  path: string;
  line: number;
  severity: Severity;
  title: string;
  /** The reviewer's explanation of the finding: why it was flagged. */
  body: string;
  /** The comment type the reviewer gave the finding, when it gave one. */
  category: string | null;
  author: string;
  /** When the finding was first posted. */
  firstSeenAt: string;
  /** The review that shows the finding most recently, for the in-dashboard review link. */
  reviewId: string;
}

/** Open security findings on open pull requests, with the counts the Security Overview shows. */
export interface SecurityOverview {
  generatedAt: string;
  /** Open security findings by severity, and the open pull requests each severity touches. */
  severities: Array<{ severity: Severity; findings: number; pullRequests: number }>;
  findingCount: number;
  pullRequestCount: number;
  /** Repositories with the most open security findings first. */
  repositories: Array<{ repository: string; findings: number }>;
  /** Open pull requests with a security finding, worst severity first. */
  pullRequests: Array<{ repository: string; number: number; pullRequest: string | null; title: string; findings: number; worst: Severity }>;
  /** Open security findings first posted in the last 14 days, one entry per day, oldest first. */
  newByDay: Array<{ date: string; P0: number; P1: number; P2: number }>;
  /** Every open security finding, most severe first. */
  findings: SecurityOverviewFinding[];
}

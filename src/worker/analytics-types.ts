import type { Severity } from '../review/severity.ts';

/** Query for `GET /api/analytics`. Dates are `YYYY-MM-DD`; every field is optional. */
export interface AnalyticsQuery {
  from?: string;
  to?: string;
  repository?: string;
  author?: string;
  severity?: Severity;
}

export interface AnalyticsReport {
  from: string;
  to: string;
  summary: { pullRequests: number; reviews: number; findings: number; repositories: number; addressed: number; addressedRate: number | null };
  /** One entry per day in the range, oldest first. */
  days: Array<{ date: string; reviews: number; findings: Record<Severity, number> }>;
  /** Most findings first. */
  repositories: Array<{ repository: string; reviews: number; findings: number }>;
  /** Most pull requests first. */
  contributors: Array<{ author: string; pullRequests: number; repositories: string[] }>;
  findings: Array<{ repository: string; number: number; path: string; line: number; severity: Severity; title: string; author: string; createdAt: string }>;
  /** Choices for the filter controls, from all data rather than the filtered range. */
  options: { repositories: string[]; authors: string[] };
}

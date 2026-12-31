import { z } from 'zod';
import { analyticsReport } from '../analytics.ts';
import type { AnalyticsReport, BugRow } from '../analytics-types.ts';
import type { Job } from '../types.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const RANKING_CAP = 100;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_OFFSET = 10000;

const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be a YYYY-MM-DD date');
// A comma would be read as a list separator by the analytics query, so names may not contain one.
const filterName = z.string().trim().min(1).max(200).refine((value) => !value.includes(','), 'Must not contain a comma');

const analyticsOverviewInput = {
  from: calendarDate.optional(),
  to: calendarDate.optional(),
  repositoryNames: z.array(filterName).min(1).optional(),
  authorLogins: z.array(filterName).min(1).optional(),
};

const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** Relative change from the previous window; null when there is nothing to compare against. */
function change(current: number, previous: number): { current: number; previous: number; change: number | null } {
  return { current, previous, change: previous === 0 ? null : (current - previous) / previous };
}

function summaryOf(report: AnalyticsReport) {
  return {
    pullRequests: report.summary.pullRequests,
    reviews: report.summary.reviews,
    findings: report.summary.findings,
    repositories: report.summary.repositories,
    addressed: report.summary.addressed,
    addressedRate: report.summary.addressedRate,
  };
}

/** Pull requests ranked by the findings posted on them within the window. Pull requests with no findings are not listed. */
function pullRequestRanking(report: AnalyticsReport) {
  const pulls = new Map<string, { repository: string; number: number; pullRequest: string | null; title: string; author: string; findings: number }>();
  for (const bug of report.bugs) {
    const key = `${bug.repository}#${bug.number}`;
    const entry = pulls.get(key) ?? { repository: bug.repository, number: bug.number, pullRequest: bug.pullRequest, title: bug.pullRequestTitle, author: bug.author, findings: 0 };
    entry.findings++;
    pulls.set(key, entry);
  }
  return [...pulls.values()]
    .sort((a, b) => b.findings - a.findings || a.repository.localeCompare(b.repository) || a.number - b.number)
    .slice(0, RANKING_CAP);
}

/** The analytics overview (MCP-21): summary, change from the equal-length window before, daily series and rankings. */
/** The analytics query for the shared filters; names are joined with commas as the analytics query reads them. */
function queryFor(input: { from?: string; to?: string; repositoryNames?: string[]; authorLogins?: string[] }): Record<string, string | undefined> {
  return {
    ...(input.from === undefined ? {} : { from: input.from }),
    ...(input.to === undefined ? {} : { to: input.to }),
    ...(input.repositoryNames === undefined ? {} : { repository: input.repositoryNames.join(',') }),
    ...(input.authorLogins === undefined ? {} : { author: input.authorLogins.join(',') }),
  };
}

/** The report for a query. An impossible calendar date passes the input pattern and fails the report's own schema. */
function reportFor(jobs: Job[], query: Record<string, string | undefined>, now: Date): AnalyticsReport {
  try {
    return analyticsReport(jobs, query, now);
  } catch (error) {
    if (error instanceof RangeError || error instanceof z.ZodError) throw new McpToolError('bad_request', error instanceof RangeError ? error.message : 'from and to must be real calendar dates.');
    throw error;
  }
}

/** The analytics tools: the overview (MCP-21), the filter choices (MCP-22 and MCP-48) and the findings totals (MCP-23 and MCP-49). */
export function analyticsTools(deps: McpDeps): McpTool[] {
  return [getAnalyticsOverview(deps), listAnalyticsFilterOptions(deps), listAnalyticsFindings(deps)];
}

function getAnalyticsOverview(deps: McpDeps): McpTool {
  return {
    name: 'get_analytics_overview',
    description: 'Get review analytics for a UTC date range: summary metrics with change from the equal-length period before, daily chart series, and repository, contributor and pull request rankings. Defaults to the last 30 days.',
    input: analyticsOverviewInput,
    readOnly: true,
    handler: async (args) => {
      const input = args as { from?: string; to?: string; repositoryNames?: string[]; authorLogins?: string[] };
      const query = queryFor(input);
      const now = new Date();
      const jobs = await deps.jobs();
      const report = reportFor(jobs, query, now);
      // The equal-length window that ends the day before this one starts.
      const length = (Date.parse(`${report.to}T00:00:00Z`) - Date.parse(`${report.from}T00:00:00Z`)) / DAY_MS + 1;
      const previousTo = addDays(report.from, -1);
      const previousFrom = addDays(previousTo, -(length - 1));
      const previous = analyticsReport(jobs, { ...query, from: previousFrom, to: previousTo }, now);

      const current = summaryOf(report);
      const before = summaryOf(previous);
      return {
        from: report.from,
        to: report.to,
        previousPeriod: { from: previous.from, to: previous.to },
        summary: {
          pullRequests: change(current.pullRequests, before.pullRequests),
          reviews: change(current.reviews, before.reviews),
          findings: change(current.findings, before.findings),
          repositories: change(current.repositories, before.repositories),
          addressed: change(current.addressed, before.addressed),
          addressedRate: {
            current: current.addressedRate,
            previous: before.addressedRate,
            change: current.addressedRate === null || before.addressedRate === null || before.addressedRate === 0
              ? null
              : (current.addressedRate - before.addressedRate) / before.addressedRate,
          },
        },
        chart: {
          days: report.days.map((day) => ({ date: day.date, reviews: day.reviews, findings: day.findings })),
          addressedDays: report.addressedDays.map((day) => ({ date: day.date, tracked: day.tracked, addressed: day.addressed })),
        },
        rankings: {
          repositories: report.repositories.slice(0, RANKING_CAP),
          contributors: report.contributors.slice(0, RANKING_CAP),
          pullRequests: pullRequestRanking(report),
        },
      };
    },
  };
}

/** Filter choices from all stored data, not the filtered range. Teams are not modelled on this instance, so the team list is always empty. */
function listAnalyticsFilterOptions(deps: McpDeps): McpTool {
  return {
    name: 'list_analytics_filter_options',
    description: 'List the values usable as analytics filters: filter team, repository or author. query is a case-insensitive substring match; limit (default 20, max 100) and offset (max 10000) page the list. Teams are not modelled on this instance, so the team list is always empty.',
    input: {
      filter: z.enum(['team', 'repository', 'author']),
      query: z.string().max(200).optional(),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
      offset: z.number().int().min(0).max(MAX_OFFSET).optional(),
    },
    readOnly: true,
    handler: async (args) => {
      const filter = args.filter as 'team' | 'repository' | 'author';
      const needle = ((args.query as string | undefined) ?? '').trim().toLowerCase();
      const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
      const offset = (args.offset as number | undefined) ?? 0;
      let names: string[] = [];
      if (filter !== 'team') {
        const { options } = reportFor(await deps.jobs(), {}, new Date());
        names = filter === 'repository' ? options.repositories : options.authors;
      }
      const matched = names.filter((name) => name.toLowerCase().includes(needle));
      return { filter, options: matched.slice(offset, offset + limit), total: matched.length, limit, offset };
    },
  };
}

const SEVERITY_NAMES = ['P0', 'P1', 'P2'] as const;

const analyticsFindingsInput = {
  ...analyticsOverviewInput,
  severities: z.array(z.enum(SEVERITY_NAMES)).min(1).optional(),
  statuses: z.array(z.enum(['open', 'addressed'])).min(1).optional(),
  security: z.boolean().optional(),
  search: z.string().trim().min(1).max(200).optional(),
  limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
  offset: z.number().int().min(0).max(MAX_OFFSET).optional(),
};

/** Findings in the range with P0, P1 and P2 and security totals, open and addressed totals, a daily trend and one page of findings. */
function listAnalyticsFindings(deps: McpDeps): McpTool {
  return {
    name: 'list_analytics_findings',
    description: 'List review findings for a UTC date range with P0, P1 and P2 totals, security, open and addressed totals, a daily trend of each, and one page of findings. Filters: severities, statuses (open, addressed), security (true keeps security findings only), search (title, path, author or repository), repositoryNames, authorLogins, from and to. limit (default 20, max 100) and offset (max 10000) page the findings. Defaults to the last 30 days.',
    input: analyticsFindingsInput,
    readOnly: true,
    handler: async (args) => {
      const input = args as { from?: string; to?: string; repositoryNames?: string[]; authorLogins?: string[]; severities?: string[]; statuses?: string[]; security?: boolean; search?: string; limit?: number; offset?: number };
      const jobs = await deps.jobs();
      const report = reportFor(jobs, queryFor(input), new Date());
      const severities = new Set<string>(input.severities ?? SEVERITY_NAMES);
      const statuses = new Set<string>(input.statuses ?? ['open', 'addressed']);
      const needle = input.search?.toLowerCase();
      const matched = report.bugs.filter((bug) => severities.has(bug.severity)
        && statuses.has(bug.status)
        && (input.security !== true || bug.security)
        && (needle === undefined || [bug.title, bug.path, bug.author, bug.repository].join('\n').toLowerCase().includes(needle)));
      const count = (predicate: (bug: BugRow) => boolean) => matched.filter(predicate).length;
      const limit = input.limit ?? DEFAULT_LIMIT;
      const offset = input.offset ?? 0;

      type TrendDay = { date: string; P0: number; P1: number; P2: number; security: number };
      const trend = new Map<string, TrendDay>(report.days.map((day) => [day.date, { date: day.date, P0: 0, P1: 0, P2: 0, security: 0 }]));
      for (const bug of matched) {
        // createdAt is an ISO 8601 UTC instant, so its first ten characters are the day the report buckets by.
        const day = trend.get(bug.createdAt.slice(0, 10));
        if (!day) continue;
        day[bug.severity]++;
        if (bug.security) day.security++;
      }

      return {
        from: report.from,
        to: report.to,
        totals: {
          findings: matched.length,
          severities: {
            P0: count((bug) => bug.severity === 'P0'),
            P1: count((bug) => bug.severity === 'P1'),
            P2: count((bug) => bug.severity === 'P2'),
          },
          security: count((bug) => bug.security),
          open: count((bug) => bug.status === 'open'),
          addressed: count((bug) => bug.status === 'addressed'),
        },
        trend: [...trend.values()],
        total: matched.length,
        limit,
        offset,
        findings: matched.slice(offset, offset + limit).map(({ repository, number, pullRequest, path, line, severity, security, status, title, author, createdAt }) => ({
          repository, number, pullRequest, path, line, severity, security, status, title, author, createdAt,
        })),
      };
    },
  };
}

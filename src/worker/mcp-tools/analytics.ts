import { z } from 'zod';
import { analyticsReport } from '../analytics.ts';
import type { AnalyticsReport } from '../analytics-types.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;
const RANKING_CAP = 100;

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
export function analyticsTools(deps: McpDeps): McpTool[] {
  return [getAnalyticsOverview(deps)];
}

function getAnalyticsOverview(deps: McpDeps): McpTool {
  return {
    name: 'get_analytics_overview',
    description: 'Get review analytics for a UTC date range: summary metrics with change from the equal-length period before, daily chart series, and repository, contributor and pull request rankings. Defaults to the last 30 days.',
    input: analyticsOverviewInput,
    readOnly: true,
    handler: async (args) => {
      const input = args as { from?: string; to?: string; repositoryNames?: string[]; authorLogins?: string[] };
      const query: Record<string, string | undefined> = {
        ...(input.from === undefined ? {} : { from: input.from }),
        ...(input.to === undefined ? {} : { to: input.to }),
        ...(input.repositoryNames === undefined ? {} : { repository: input.repositoryNames.join(',') }),
        ...(input.authorLogins === undefined ? {} : { author: input.authorLogins.join(',') }),
      };
      const now = new Date();
      const jobs = await deps.jobs();
      let report: AnalyticsReport;
      try {
        report = analyticsReport(jobs, query, now);
      } catch (error) {
        // An impossible calendar date passes the input pattern and fails the report's own schema.
        if (error instanceof RangeError || error instanceof z.ZodError) throw new McpToolError('bad_request', error instanceof RangeError ? error.message : 'from and to must be real calendar dates.');
        throw error;
      }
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

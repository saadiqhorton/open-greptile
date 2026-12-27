import { z } from 'zod';
import type { AnalyticsReport, BugRow, FindingStatus, PullRequestActivity } from './analytics-types.ts';
import { normalizeSeverity, severities, type Severity } from '../review/severity.ts';
import { listFeedbackVotes, listFindingStates, loadReview } from './store.ts';
import { repoKey, type Job } from './types.ts';
import type { ReviewResult } from '../review/types.ts';

const pullKey = (repository: string, number: number) => `${repository}#${number}`;
const jobRepository = (job: Job) => repoKey(job.owner, job.repo);
const reviewKey = (job: Job) => `${job.id}:${job.generation}`;

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
function isCalendarDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const filterText = z.string().refine((value) => value.trim().length > 0, 'Must not be empty');
/** One or more names separated by commas, e.g. `acme/app,acme/tools`. GitHub names cannot contain commas. */
const filterList = z.string().transform((value) => value.split(',')).pipe(z.array(filterText).min(1));

const analyticsQuery = z.strictObject({
  from: z.string().refine(isCalendarDate, 'Must be a YYYY-MM-DD date').optional(),
  to: z.string().refine(isCalendarDate, 'Must be a YYYY-MM-DD date').optional(),
  /** `all=true` starts the range at the earliest job instead of the 30-day default. */
  all: z.literal('true').optional(),
  repository: filterList.optional(),
  author: filterList.optional(),
  severity: z.enum(severities).optional(),
  status: z.enum(['open', 'addressed']).optional(),
  security: z.literal('true').optional(),
});

type ParsedQuery = z.infer<typeof analyticsQuery>;

/** Loads the stored review for a job, or undefined when there is none. */
export type ReviewLoader = (job: Job) => Pick<ReviewResult, 'findings' | 'outsideDiff'> | undefined;

const storedReview: ReviewLoader = (job) => loadReview(reviewKey(job));

const utcDay = (value: number | string) => new Date(value).toISOString().slice(0, 10);

/** The day of the earliest job, or `to` when there are no jobs, so an all-time range never starts after its end. */
function earliestDay(jobs: Job[], to: string): string {
  if (jobs.length === 0) return to;
  const earliest = utcDay(Math.min(...jobs.map((job) => job.createdAt)));
  return earliest > to ? to : earliest;
}

/** What the stored finding states say about one posted finding, keyed by pull request, path and title. */
interface Mark { status: FindingStatus; security: boolean }

// The key must match between the finding states and the stored reviews, so it is named.
const markKey = (repository: string, number: number, path: string, title: string) => `${pullKey(repository, number)}|${path}|${title}`;

interface FlatFinding {
  repository: string;
  number: number;
  path: string;
  line: number;
  severity: Severity;
  title: string;
  author: string;
  createdAt: string;
  day: string;
  status: FindingStatus;
  security: boolean;
  pullRequest: string | null;
  pullRequestTitle: string;
}

function findingsOf(job: Job, load: ReviewLoader, marks: Map<string, Mark>): FlatFinding[] {
  const review = load(job);
  if (!review) return [];
  const repository = jobRepository(job);
  const pullRequest = job.number > 0 ? `https://github.com/${job.owner}/${job.repo}/pull/${job.number}` : null;
  const rows: FlatFinding[] = [];
  for (const finding of [...review.findings, ...review.outsideDiff]) {
    const severity = normalizeSeverity(finding.severity);
    if (!severity) continue;
    const mark = marks.get(markKey(repository, job.number, finding.path, finding.title));
    const category: unknown = 'category' in finding ? finding.category : undefined;
    rows.push({
      repository,
      number: job.number,
      path: finding.path,
      line: finding.line,
      severity,
      title: finding.title,
      author: job.author ?? '',
      createdAt: new Date(job.createdAt).toISOString(),
      day: utcDay(job.createdAt),
      status: mark?.status ?? 'open',
      security: mark?.security === true || (typeof category === 'string' && category.trim().toLowerCase() === 'security'),
      pullRequest,
      pullRequestTitle: job.title ?? '',
    });
  }
  return rows;
}

/**
 * Builds the analytics report for the given date range and filters. Repository and author filters accept
 * comma-separated lists; a finding counts when it matches every filter given.
 */
export function analyticsReport(jobs: Job[], query: Record<string, string | undefined>, now: Date = new Date(), load: ReviewLoader = storedReview): AnalyticsReport {
  const parsed: ParsedQuery = analyticsQuery.parse(query);
  const to = parsed.to ?? utcDay(now.getTime());
  const from = parsed.from ?? (parsed.all ? earliestDay(jobs, to) : utcDay(Date.parse(`${to}T00:00:00Z`) - 29 * DAY_MS));
  if (from > to) throw new RangeError('from must not be after to');
  // One bucket is built per day, so an unbounded range would allocate millions of them.
  if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > 3660 * DAY_MS) throw new RangeError('the range must not exceed 10 years');

  const repositoryFilter = parsed.repository && new Set(parsed.repository.map((value) => value.trim().toLowerCase()));
  const authorFilter = parsed.author && new Set(parsed.author.map((value) => value.trim().toLowerCase()));
  const scoped = jobs.filter((job) => {
    const date = utcDay(job.createdAt);
    if (date < from || date > to) return false;
    if (repositoryFilter && !repositoryFilter.has(jobRepository(job))) return false;
    if (authorFilter && !authorFilter.has((job.author ?? '').toLowerCase())) return false;
    return true;
  });
  const reviewed = scoped.filter((job) => job.status === 'completed');

  const dates: string[] = [];
  for (let time = Date.parse(`${from}T00:00:00Z`); utcDay(time) <= to; time += DAY_MS) dates.push(utcDay(time));

  // A pull request whose review is closed or merged: its finding states count towards the addressed rate, on the day it was opened.
  const endedDay = new Map<string, string>();
  for (const job of scoped) {
    if (job.pullState !== 'closed' && job.pullState !== 'merged') continue;
    const key = pullKey(jobRepository(job), job.number);
    if (!endedDay.has(key)) endedDay.set(key, utcDay(job.createdAt));
  }

  const marks = new Map<string, Mark>();
  const addressedByDay = new Map(dates.map((date) => [date, { tracked: 0, addressed: 0 }]));
  const addressedByRepo = new Map<string, { tracked: number; addressed: number }>();
  let tracked = 0;
  let addressed = 0;
  for (const repository of new Set(scoped.map(jobRepository))) {
    const [owner = '', repo = ''] = repository.split('/');
    const liked = new Set(listFeedbackVotes(owner, repo).filter((vote) => vote.up > vote.down).map((vote) => vote.url));
    for (const row of listFindingStates(repository)) {
      // Addressed by a follow-up change (the thread was resolved, or its line changed) or by positive feedback.
      const isAddressed = row.state === 'addressed' || row.state === 'outdated' || (row.state === 'open' && liked.has(row.url));
      const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(row.url);
      if (!match) continue;
      const repo = repoKey(match[1]!, match[2]!);
      const number = Number(match[3]);
      const mark = markKey(repo, number, row.path, row.title);
      // Rows arrive newest first, so the first one seen for a finding is its latest state.
      if (!marks.has(mark)) marks.set(mark, { status: isAddressed ? 'addressed' : 'open', security: row.category?.trim().toLowerCase() === 'security' });

      const endDate = endedDay.get(pullKey(repo, number));
      if (endDate === undefined) continue;
      if (parsed.severity !== undefined && normalizeSeverity(row.severity) !== parsed.severity) continue;
      tracked++;
      if (isAddressed) addressed++;
      const day = addressedByDay.get(endDate)!;
      day.tracked++;
      if (isAddressed) day.addressed++;
      const repoTotals = addressedByRepo.get(repository) ?? { tracked: 0, addressed: 0 };
      repoTotals.tracked++;
      if (isAddressed) repoTotals.addressed++;
      addressedByRepo.set(repository, repoTotals);
    }
  }

  const keep = (finding: FlatFinding) => (parsed.severity === undefined || finding.severity === parsed.severity)
    && (parsed.status === undefined || finding.status === parsed.status)
    && (parsed.security === undefined || finding.security);
  const perJob = reviewed.map((job) => ({ job, rows: findingsOf(job, load, marks).filter(keep) }));
  const findings = perJob
    .flatMap(({ rows }) => rows)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.repository.localeCompare(b.repository) || a.number - b.number || a.path.localeCompare(b.path) || a.line - b.line);

  const days = new Map(dates.map((date) => [date, { reviews: 0, findings: { P0: 0, P1: 0, P2: 0 } }]));
  for (const job of reviewed) days.get(utcDay(job.createdAt))!.reviews++;
  for (const finding of findings) days.get(finding.day)!.findings[finding.severity]++;

  const repositories = new Map(scoped.map((job) => [jobRepository(job), { repository: jobRepository(job), reviews: 0, findings: 0 }]));
  for (const job of reviewed) repositories.get(jobRepository(job))!.reviews++;
  for (const finding of findings) repositories.get(finding.repository)!.findings++;

  const contributors = new Map<string, { pulls: Set<string>; repositories: Set<string> }>();
  for (const job of scoped) {
    if (job.pullState !== 'merged' || !job.author) continue;
    const entry = contributors.get(job.author) ?? { pulls: new Set<string>(), repositories: new Set<string>() };
    entry.pulls.add(pullKey(jobRepository(job), job.number));
    entry.repositories.add(jobRepository(job));
    contributors.set(job.author, entry);
  }

  const optionRepositories = [...new Set(jobs.map(jobRepository))].sort();
  const optionAuthors = [...new Set(jobs.map((job) => job.author).filter((author): author is string => Boolean(author)))].sort();

  // Each reviewed job is one review; its comments are the findings it posted. Days and pull requests group those reviews.
  const dayPulls = new Map(dates.map((date) => [date, new Map<string, { reviews: number; comments: number }>()]));
  const pulls = new Map<string, { repository: string; number: number; title: string; reviews: number; comments: number }>();
  for (const { job, rows } of perJob) {
    const repository = jobRepository(job);
    const key = pullKey(repository, job.number);
    const byPull = dayPulls.get(utcDay(job.createdAt))!;
    const today = byPull.get(key) ?? { reviews: 0, comments: 0 };
    today.reviews++;
    today.comments += rows.length;
    byPull.set(key, today);
    const pull = pulls.get(key) ?? { repository, number: job.number, title: job.title ?? '', reviews: 0, comments: 0 };
    pull.reviews++;
    pull.comments += rows.length;
    if (pull.title === '' && job.title) pull.title = job.title;
    pulls.set(key, pull);
  }

  // A pull request counts on the day it merged, through any of its reviews, so a review made before the period still counts.
  // Jobs recorded before merge times were stored fall back to the day their review was created.
  const mergedPulls = new Set<string>();
  for (const job of jobs) {
    if (job.status !== 'completed' || job.pullState !== 'merged') continue;
    if (repositoryFilter && !repositoryFilter.has(jobRepository(job))) continue;
    if (authorFilter && !authorFilter.has((job.author ?? '').toLowerCase())) continue;
    const day = utcDay(job.mergedAt ?? job.createdAt);
    if (day < from || day > to) continue;
    mergedPulls.add(pullKey(jobRepository(job), job.number));
  }
  const activity: PullRequestActivity = {
    mergedPullRequests: mergedPulls.size,
    days: dates.map((date) => {
      const entries = [...dayPulls.get(date)!.values()];
      return { date, pullRequests: entries.length, reviews: entries.reduce((sum, entry) => sum + entry.reviews, 0), comments: entries.map((entry) => entry.comments) };
    }),
    pullRequests: [...pulls.values()].sort((a, b) => b.comments - a.comments || a.repository.localeCompare(b.repository) || a.number - b.number),
  };

  return {
    from,
    to,
    summary: {
      pullRequests: new Set(reviewed.map((job) => pullKey(jobRepository(job), job.number))).size,
      reviews: reviewed.length,
      findings: findings.length,
      repositories: repositories.size,
      addressed,
      addressedRate: tracked === 0 ? null : addressed / tracked,
    },
    days: [...days].map(([date, value]) => ({ date, ...value })),
    addressedDays: dates.map((date) => ({ date, ...addressedByDay.get(date)! })),
    addressedRepositories: [...addressedByRepo]
      .map(([repository, totals]) => ({ repository, ...totals, rate: totals.addressed / totals.tracked }))
      .sort((a, b) => b.rate - a.rate || b.tracked - a.tracked || a.repository.localeCompare(b.repository)),
    repositories: [...repositories.values()]
      .sort((a, b) => b.findings - a.findings || b.reviews - a.reviews || a.repository.localeCompare(b.repository)),
    contributors: [...contributors]
      .map(([author, entry]) => ({ author, pullRequests: entry.pulls.size, repositories: [...entry.repositories].sort() }))
      .sort((a, b) => b.pullRequests - a.pullRequests || a.author.localeCompare(b.author)),
    findings: findings.map(({ repository, number, path, line, severity, title, author, createdAt }) => ({ repository, number, path, line, severity, title, author, createdAt })),
    bugs: findings.map((finding): BugRow => ({
      repository: finding.repository,
      number: finding.number,
      pullRequest: finding.pullRequest,
      pullRequestTitle: finding.pullRequestTitle,
      path: finding.path,
      line: finding.line,
      severity: finding.severity,
      security: finding.security,
      status: finding.status,
      title: finding.title,
      author: finding.author,
      createdAt: finding.createdAt,
    })),
    options: { repositories: optionRepositories, authors: optionAuthors },
    activity,
  };
}

const CSV_COLUMNS = ['repository', 'number', 'path', 'line', 'severity', 'title', 'author', 'createdAt'] as const;

/** A spreadsheet reads a leading = + - @ as a formula, so such text is prefixed with an apostrophe. */
function csvCell(value: string | number): string {
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** The findings table of a report as RFC 4180 CSV, one row per finding, newest first. */
export function analyticsCsv(report: AnalyticsReport): string {
  const rows = report.findings.map((finding) => CSV_COLUMNS.map((column) => csvCell(finding[column])).join(','));
  return [CSV_COLUMNS.join(','), ...rows].join('\n') + '\n';
}


import { z } from 'zod';
import type { AnalyticsReport, BugRow, FindingStatus, PullRequestActivity, ReactionSummary, SecurityOverview, SecurityOverviewFinding } from './analytics-types.ts';
import { normalizeSeverity, severities, type Severity } from '../review/severity.ts';
import { listFeedbackVotes, listFindingStates, loadReview } from './store.ts';
import { repoKey, type FindingStateRow, type Job } from './types.ts';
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

/** An ISO 8601 instant with a Z or a numeric UTC offset, such as 2026-12-01T00:00:00Z or 2026-12-01T09:00:00+09:00. */
const isoInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const MAX_TIME_SPAN = 365 * DAY_MS;

/** The calendar year of an instant in a time zone, or NaN when the zone is not known. */
function zonedYear(time: number, timeZone: string): number {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).formatToParts(new Date(time)).find((entry) => entry.type === 'year');
    return part ? Number(part.value) : NaN;
  } catch {
    return NaN;
  }
}

/** The calendar day (YYYY-MM-DD) of an instant in a time zone. */
function zonedDay(time: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(time));
}

const analyticsQuery = z.strictObject({
  from: z.string().refine(isCalendarDate, 'Must be a YYYY-MM-DD date').optional(),
  to: z.string().refine(isCalendarDate, 'Must be a YYYY-MM-DD date').optional(),
  /** Start of the range as an instant. Must be given with endTime, and cannot be combined with from or to. */
  startTime: z.string().regex(isoInstant, 'startTime must be an ISO 8601 instant with Z or a UTC offset, such as 2026-12-01T00:00:00Z').optional(),
  /** End of the range as an instant. Must be given with startTime; the day it falls on is included. */
  endTime: z.string().regex(isoInstant, 'endTime must be an ISO 8601 instant with Z or a UTC offset, such as 2026-12-31T23:59:59Z').optional(),
  /** The IANA time zone that startTime and endTime are read in. Defaults to UTC. */
  timeZone: z.string().optional(),
  /** `all=true` starts the range at the earliest job instead of the 30-day default. */
  all: z.literal('true').optional(),
  repository: filterList.optional(),
  author: filterList.optional(),
  severity: z.enum(severities).optional(),
  status: z.enum(['open', 'addressed']).optional(),
  security: z.literal('true').optional(),
}).superRefine((query, ctx) => {
  const { startTime, endTime, timeZone } = query;
  if ((startTime === undefined) !== (endTime === undefined)) {
    ctx.addIssue({ code: 'custom', path: [startTime === undefined ? 'startTime' : 'endTime'], message: 'startTime and endTime must be given together' });
    return;
  }
  if (startTime !== undefined && (query.from !== undefined || query.to !== undefined)) {
    ctx.addIssue({ code: 'custom', path: ['startTime'], message: 'startTime and endTime cannot be combined with from or to' });
    return;
  }
  const zone = timeZone ?? 'UTC';
  if (timeZone !== undefined && Number.isNaN(zonedYear(0, zone))) {
    ctx.addIssue({ code: 'custom', path: ['timeZone'], message: 'timeZone must be an IANA time zone name, such as Europe/London' });
    return;
  }
  if (startTime === undefined || endTime === undefined) return;
  const start = Date.parse(startTime);
  const end = Date.parse(endTime);
  if (!Number.isFinite(start)) ctx.addIssue({ code: 'custom', path: ['startTime'], message: 'startTime must be a real date and time' });
  if (!Number.isFinite(end)) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'endTime must be a real date and time' });
  if (!Number.isFinite(start) || !Number.isFinite(end)) return;
  if (start >= end) ctx.addIssue({ code: 'custom', path: ['startTime'], message: 'startTime must be before endTime' });
  if (end - start > MAX_TIME_SPAN) ctx.addIssue({ code: 'custom', path: ['endTime'], message: 'the span from startTime to endTime must not exceed one year' });
  for (const [key, time] of [['startTime', start], ['endTime', end]] as const) {
    const year = zonedYear(time, zone);
    if (year < 1000 || year > 9999) ctx.addIssue({ code: 'custom', path: [key], message: `${key} must fall in a four-digit year (1000 to 9999) in ${zone}` });
  }
});

type ParsedQuery = z.infer<typeof analyticsQuery>;

/** Loads the stored review for a job, or undefined when there is none. */
export type ReviewLoader = (job: Job) => Pick<ReviewResult, 'findings' | 'outsideDiff'> | undefined;

const storedReview: ReviewLoader = (job) => loadReview(reviewKey(job));

export interface FeedbackVote { url: string; title: string; path: string; up: number; down: number }
interface StoredState { row: FindingStateRow; repo: string; number: number; isAddressed: boolean }

/**
 * The stored thumbs and finding states of one repository. A finding state counts as addressed when a follow-up change
 * resolved it or changed its line, or when a positive vote was cast on it.
 */
function readStates(repository: string): { votes: FeedbackVote[]; states: StoredState[] } {
  const [owner = '', repo = ''] = repository.split('/');
  const votes = listFeedbackVotes(owner, repo);
  const liked = new Set(votes.filter((vote) => vote.up > vote.down).map((vote) => vote.url));
  const states: StoredState[] = [];
  for (const row of listFindingStates(repository)) {
    const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(row.url);
    if (!match) continue;
    const isAddressed = row.state === 'addressed' || row.state === 'outdated' || (row.state === 'open' && liked.has(row.url));
    states.push({ row, repo: repoKey(match[1]!, match[2]!), number: Number(match[3]), isAddressed });
  }
  return { votes, states };
}

const utcDay = (value: number | string) => new Date(value).toISOString().slice(0, 10);

/** The day of the earliest job, or `to` when there are no jobs, so an all-time range never starts after its end. */
function earliestDay(jobs: Job[], to: string, dayOf: (time: number) => string): string {
  if (jobs.length === 0) return to;
  const earliest = dayOf(Math.min(...jobs.map((job) => job.createdAt)));
  return earliest > to ? to : earliest;
}

/** What the stored finding states say about one posted finding, keyed by pull request, path and title. */
interface Mark { status: FindingStatus; security: boolean }

// The key must match between the finding states and the stored reviews, so it is named.
const markKey = (repository: string, number: number, path: string, title: string) => `${pullKey(repository, number)}|${path}|${title}`;

/** Matches security wording in a finding title. Reviews emit logic, syntax or style, so the category alone never marks one. */
const SECURITY_WORDING = /\b(secrets?|credentials?|passwords?|api[ -]?keys?|private keys?|xss|cross-site (?:scripting|request)|csrf|ssrf|path traversal|directory traversal|remote code execution|rce|privilege escalation|auth(?:entication|orization)? bypass|vulnerab\w*)\b|(?<!\b(?:dependency|constructor|service|property|interface) )\binjections?\b|\b(?:untrusted|unsafe|insecure)\b.{0,40}\bdeserializ\w*|\bdeserializ\w*.{0,40}\b(?:untrusted|unsafe|insecure)\b|\btokens?\b.{0,60}\b(logs?|logged|logging|leak\w*|expos\w*|hard-?coded?|printed)\b|\b(logs?|logged|logging|leak\w*|expos\w*|hard-?coded?|printed)\b.{0,60}\btokens?\b/i;

type SecurityTest = (category: string | null | undefined, title: string) => boolean;

/** The category alone marks a finding as security, which is what the analytics filter uses. */
function categoryIsSecurity(category: string | null | undefined): boolean {
  return category?.trim().toLowerCase() === 'security';
}

/** A finding is a security finding for the Security Overview when its category says so or its title reads like one. */
export function isSecurityFinding(category: string | null | undefined, title: string): boolean {
  return categoryIsSecurity(category) || SECURITY_WORDING.test(title);
}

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
  /** The review the finding was posted in, and its position in that review, which names it for the Security Overview. */
  reviewId: string;
  id: string;
  body: string;
  category: string | null;
}

function findingsOf(job: Job, load: ReviewLoader, marks: Map<string, Mark>, dayOf: (time: number) => string = utcDay, isSecurity: SecurityTest = categoryIsSecurity): FlatFinding[] {
  const review = load(job);
  if (!review) return [];
  const repository = jobRepository(job);
  const pullRequest = job.number > 0 ? `https://github.com/${job.owner}/${job.repo}/pull/${job.number}` : null;
  const rows: FlatFinding[] = [];
  [...review.findings, ...review.outsideDiff].forEach((finding, index) => {
    const severity = normalizeSeverity(finding.severity);
    if (!severity) return;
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
      day: dayOf(job.createdAt),
      status: mark?.status ?? 'open',
      security: mark?.security === true || isSecurity(typeof category === 'string' ? category : undefined, finding.title),
      pullRequest,
      pullRequestTitle: job.title ?? '',
      reviewId: job.id,
      id: `${job.id}:${index}`,
      body: finding.body,
      category: typeof category === 'string' ? category : null,
    });
  });
  return rows;
}

/**
 * Builds the analytics report for the given date range and filters. Repository and author filters accept
 * comma-separated lists; a finding counts when it matches every filter given.
 */
export function analyticsReport(jobs: Job[], query: Record<string, string | undefined>, now: Date = new Date(), load: ReviewLoader = storedReview): AnalyticsReport {
  const parsed: ParsedQuery = analyticsQuery.parse(query);
  const zone = parsed.timeZone ?? 'UTC';
  // Every job lands on the calendar day it fell on in the requested zone, the same days the range endpoints name.
  const dayOf = (time: number) => (zone === 'UTC' ? utcDay(time) : zonedDay(time, zone));
  const instantRange = parsed.startTime !== undefined && parsed.endTime !== undefined;
  const to = instantRange ? zonedDay(Date.parse(parsed.endTime!), zone) : parsed.to ?? dayOf(now.getTime());
  const from = instantRange ? zonedDay(Date.parse(parsed.startTime!), zone) : parsed.from ?? (parsed.all ? earliestDay(jobs, to, dayOf) : utcDay(Date.parse(`${to}T00:00:00Z`) - 29 * DAY_MS));
  if (from > to) throw new RangeError('from must not be after to');
  // One bucket is built per day, so an unbounded range would allocate millions of them.
  if (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`) > 3660 * DAY_MS) throw new RangeError('the range must not exceed 10 years');

  const repositoryFilter = parsed.repository && new Set(parsed.repository.map((value) => value.trim().toLowerCase()));
  const authorFilter = parsed.author && new Set(parsed.author.map((value) => value.trim().toLowerCase()));
  const scoped = jobs.filter((job) => {
    const date = dayOf(job.createdAt);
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
    if (!endedDay.has(key)) endedDay.set(key, dayOf(job.createdAt));
  }

  const marks = new Map<string, Mark>();
  const addressedByDay = new Map(dates.map((date) => [date, { tracked: 0, addressed: 0 }]));
  const addressedByRepo = new Map<string, { tracked: number; addressed: number }>();
  let tracked = 0;
  let addressed = 0;
  // Thumbs on review comments are stored per comment without a date, so they are totals over the repositories in scope.
  const reactionComments = new Map<string, FeedbackVote>();
  const reactionTotals = { up: 0, down: 0 };
  for (const repository of new Set(scoped.map(jobRepository))) {
    const { votes, states } = readStates(repository);
    for (const vote of votes) {
      reactionComments.set(vote.url, vote);
      reactionTotals.up += vote.up;
      reactionTotals.down += vote.down;
    }
    for (const { row, repo, number, isAddressed } of states) {
      const mark = markKey(repo, number, row.path, row.title);
      // Rows arrive newest first, so the first one seen for a finding is its latest state.
      if (!marks.has(mark)) marks.set(mark, { status: isAddressed ? 'addressed' : 'open', security: categoryIsSecurity(row.category) });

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
  const perJob = reviewed.map((job) => ({ job, rows: findingsOf(job, load, marks, dayOf).filter(keep) }));
  const findings = perJob
    .flatMap(({ rows }) => rows)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.repository.localeCompare(b.repository) || a.number - b.number || a.path.localeCompare(b.path) || a.line - b.line);

  const days = new Map(dates.map((date) => [date, { reviews: 0, findings: { P0: 0, P1: 0, P2: 0 } }]));
  for (const job of reviewed) days.get(dayOf(job.createdAt))!.reviews++;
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
    const byPull = dayPulls.get(dayOf(job.createdAt))!;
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
    const day = dayOf(job.mergedAt ?? job.createdAt);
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
    reactions: reactionSummary(reactionTotals, [...reactionComments.values()]),
  };
}

/** Thumbs on review comments: totals, the share of votes that were upvotes, and the most upvoted comments. */
export function reactionSummary(totals: { up: number; down: number }, comments: FeedbackVote[]): ReactionSummary {
  const votes = totals.up + totals.down;
  return {
    upvotes: totals.up,
    downvotes: totals.down,
    ratio: votes === 0 ? null : totals.up / votes,
    mostUpvoted: comments
      .filter((comment) => comment.up > 0)
      .sort((a, b) => b.up - a.up || a.down - b.down || a.url.localeCompare(b.url))
      .slice(0, 10)
      .map(({ url, title, path, up, down }) => ({ url, title, path, up, down })),
  };
}

/** The first problem in a rejected analytics query, naming the field it is about, for the 400 response. */
export function invalidQueryMessage(error: z.ZodError): string {
  return error.issues.map((issue) => {
    const field = String(issue.path[0] ?? '');
    return field && !issue.message.startsWith(field) ? `${field}: ${issue.message}` : issue.message;
  }).join('; ');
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


const severityOrder: Severity[] = ['P0', 'P1', 'P2'];
const rankOf = (severity: Severity) => severityOrder.indexOf(severity);
const SECURITY_WINDOW_DAYS = 14;

/**
 * The Security Overview: open security findings on open pull requests. A finding counts once per pull request, path and
 * title, under its newest review. A finding is new on the day it was first posted; the 14-day view counts those.
 */
export function securityOverviewReport(jobs: Job[], now: Date = new Date(), load: ReviewLoader = storedReview): SecurityOverview {
  const openJobs = jobs.filter((job) => job.pullState !== 'closed' && job.pullState !== 'merged');
  const marks = new Map<string, Mark>();
  for (const repository of new Set(openJobs.map(jobRepository))) {
    for (const { row, repo, number, isAddressed } of readStates(repository).states) {
      const mark = markKey(repo, number, row.path, row.title);
      if (!marks.has(mark)) marks.set(mark, { status: isAddressed ? 'addressed' : 'open', security: isSecurityFinding(row.category, row.title) });
    }
  }

  const occurrences = new Map<string, FlatFinding[]>();
  for (const job of openJobs) {
    for (const row of findingsOf(job, load, marks, utcDay, isSecurityFinding)) {
      if (!row.security || row.status !== 'open') continue;
      const key = markKey(row.repository, row.number, row.path, row.title);
      occurrences.set(key, [...(occurrences.get(key) ?? []), row]);
    }
  }

  const findings: SecurityOverviewFinding[] = [...occurrences.values()].map((group) => {
    const sorted = [...group].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const first = sorted[0]!;
    const latest = sorted[sorted.length - 1]!;
    return {
      id: latest.id,
      repository: latest.repository,
      number: latest.number,
      pullRequest: latest.pullRequest,
      pullRequestTitle: latest.pullRequestTitle,
      path: latest.path,
      line: latest.line,
      severity: latest.severity,
      title: latest.title,
      body: latest.body,
      category: latest.category,
      author: latest.author,
      firstSeenAt: first.createdAt,
      reviewId: latest.reviewId,
    };
  }).sort((a, b) => rankOf(a.severity) - rankOf(b.severity) || b.firstSeenAt.localeCompare(a.firstSeenAt)
    || a.repository.localeCompare(b.repository) || a.number - b.number || a.path.localeCompare(b.path) || a.line - b.line);

  const severityCounts = severityOrder.map((severity) => {
    const mine = findings.filter((finding) => finding.severity === severity);
    return { severity, findings: mine.length, pullRequests: new Set(mine.map((finding) => pullKey(finding.repository, finding.number))).size };
  });

  const pulls = new Map<string, { repository: string; number: number; pullRequest: string | null; title: string; findings: number; worst: Severity }>();
  for (const finding of findings) {
    const key = pullKey(finding.repository, finding.number);
    const pull = pulls.get(key) ?? { repository: finding.repository, number: finding.number, pullRequest: finding.pullRequest, title: '', findings: 0, worst: finding.severity };
    pull.findings++;
    if (rankOf(finding.severity) < rankOf(pull.worst)) pull.worst = finding.severity;
    if (pull.title === '' && finding.pullRequestTitle) pull.title = finding.pullRequestTitle;
    pulls.set(key, pull);
  }

  const repositories = new Map<string, number>();
  for (const finding of findings) repositories.set(finding.repository, (repositories.get(finding.repository) ?? 0) + 1);

  const windowDates: string[] = [];
  for (let offset = SECURITY_WINDOW_DAYS - 1; offset >= 0; offset--) windowDates.push(utcDay(now.getTime() - offset * DAY_MS));
  const newByDay = windowDates.map((date) => {
    const counts = { P0: 0, P1: 0, P2: 0 };
    for (const finding of findings) {
      if (utcDay(finding.firstSeenAt) === date) counts[finding.severity]++;
    }
    return { date, ...counts };
  });

  return {
    generatedAt: now.toISOString(),
    severities: severityCounts,
    findingCount: findings.length,
    pullRequestCount: pulls.size,
    repositories: [...repositories].map(([repository, count]) => ({ repository, findings: count }))
      .sort((a, b) => b.findings - a.findings || a.repository.localeCompare(b.repository)),
    pullRequests: [...pulls.values()].sort((a, b) => rankOf(a.worst) - rankOf(b.worst) || b.findings - a.findings
      || a.repository.localeCompare(b.repository) || a.number - b.number),
    newByDay,
    findings,
  };
}

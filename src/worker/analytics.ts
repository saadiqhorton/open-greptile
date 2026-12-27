import { z } from 'zod';
import type { AnalyticsReport } from './analytics-types.ts';
import { normalizeSeverity, severities, type Severity } from '../review/severity.ts';
import type { ReviewResult } from '../review/types.ts';
import { listFindingStates, loadReview } from './store.ts';
import { repoKey, type Job } from './types.ts';

// Reviews are stored under `${job.id}:${job.generation}` (see api-v1/reviews.ts).
const reviewKey = (job: Job) => `${job.id}:${job.generation}`;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86_400_000;

function isCalendarDate(value: string): boolean {
  const [year, month, day] = value.split('-').map(Number) as [number, number, number];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const day = z.string().regex(DATE, 'Expected a YYYY-MM-DD date').refine(isCalendarDate, 'Not a calendar date');
const filterText = z.string().refine((value) => value.trim().length > 0, 'Must not be empty');

/** Query for `GET /api/analytics`. Unknown keys and invalid values are rejected, not ignored. */
const analyticsQuery = z.strictObject({
  from: day.optional(),
  to: day.optional(),
  repository: filterText.optional(),
  author: filterText.optional(),
  severity: z.enum(severities).optional(),
});

type ParsedQuery = z.infer<typeof analyticsQuery>;

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (date: string, count: number) => utcDay(Date.parse(`${date}T00:00:00Z`) + count * DAY_MS);
const pullKey = (repository: string, number: number) => `${repository}#${number}`;
const jobRepository = (job: Job) => repoKey(job.owner, job.repo);

/** Sort order: findings first, then reviews, then name. */
function byActivity<T extends { findings?: number; reviews?: number; name?: string }>(a: T, b: T) {
  return (b.findings ?? 0) - (a.findings ?? 0) || (b.reviews ?? 0) - (a.reviews ?? 0) || (a.name ?? '').localeCompare(b.name ?? '');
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
}

/** Reads one stored review; the demo passes its fixtures instead. */
export type ReviewLoader = (job: Job) => Pick<ReviewResult, 'findings' | 'outsideDiff'> | undefined;

const storedReview: ReviewLoader = (job) => loadReview(reviewKey(job));

/** Findings stored on a review: inline first, then the ones outside the diff. */
function findingsOf(job: Job, load: ReviewLoader): FlatFinding[] {
  const review = load(job);
  if (!review) return [];
  const repository = jobRepository(job);
  const createdAt = new Date(job.createdAt).toISOString();
  const rows: FlatFinding[] = [];
  for (const finding of [...review.findings, ...review.outsideDiff]) {
    const severity = normalizeSeverity(finding.severity);
    if (!severity) continue;
    rows.push({
      repository, number: job.number, path: finding.path, line: finding.line, severity,
      title: finding.title, author: job.author ?? '', createdAt, day: utcDay(job.createdAt),
    });
  }
  return rows;
}

/**
 * Analytics over the stored jobs, reviews and finding states. Pure over its inputs apart
 * from reading the review and finding-state rows the store holds for those jobs.
 * Invalid queries throw a ZodError; an inverted range throws a RangeError.
 */
export function analyticsReport(jobs: Job[], query: unknown, now: Date = new Date(), load: ReviewLoader = storedReview): AnalyticsReport {
  const parsed: ParsedQuery = analyticsQuery.parse(query ?? {});
  const to = parsed.to ?? utcDay(now.getTime());
  const from = parsed.from ?? addDays(to, -29);
  if (from > to) throw new RangeError('from must not be after to');

  const repositoryFilter = parsed.repository?.trim().toLowerCase();
  const authorFilter = parsed.author?.trim().toLowerCase();
  const scoped = jobs.filter((job) => {
    const date = utcDay(job.createdAt);
    if (date < from || date > to) return false;
    if (repositoryFilter !== undefined && jobRepository(job) !== repositoryFilter) return false;
    if (authorFilter !== undefined && (job.author ?? '').toLowerCase() !== authorFilter) return false;
    return true;
  });
  const reviewed = scoped.filter((job) => job.status === 'completed');

  const keepSeverity = (finding: FlatFinding) => parsed.severity === undefined || finding.severity === parsed.severity;
  const findings = reviewed.flatMap((job) => findingsOf(job, load)).filter(keepSeverity).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt) || a.repository.localeCompare(b.repository) || a.number - b.number
    || a.path.localeCompare(b.path) || a.line - b.line);

  // Addressed: finding states the bot recorded on pull requests that are closed or merged.
  const endedPulls = new Set(scoped
    .filter((job) => job.pullState === 'closed' || job.pullState === 'merged')
    .map((job) => pullKey(jobRepository(job), job.number)));
  let addressed = 0;
  let tracked = 0;
  for (const repository of new Set(scoped.map(jobRepository))) {
    for (const row of listFindingStates(repository)) {
      const match = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/i.exec(row.url);
      if (!match) continue;
      if (!endedPulls.has(pullKey(repoKey(match[1]!, match[2]!), Number(match[3])))) continue;
      if (parsed.severity !== undefined && normalizeSeverity(row.severity) !== parsed.severity) continue;
      tracked++;
      if (row.state === 'addressed') addressed++;
    }
  }

  const days = new Map<string, { reviews: number; findings: Record<Severity, number> }>();
  for (let date = from; date <= to; date = addDays(date, 1)) {
    days.set(date, { reviews: 0, findings: { P0: 0, P1: 0, P2: 0 } });
  }
  for (const job of reviewed) {
    const entry = days.get(utcDay(job.createdAt));
    if (entry) entry.reviews++;
  }
  for (const finding of findings) {
    const entry = days.get(finding.day);
    if (entry) entry.findings[finding.severity]++;
  }

  const repositories = new Map<string, { reviews: number; findings: number }>();
  for (const job of scoped) {
    const name = jobRepository(job);
    const entry = repositories.get(name) ?? { reviews: 0, findings: 0 };
    if (job.status === 'completed') entry.reviews++;
    repositories.set(name, entry);
  }
  for (const finding of findings) repositories.get(finding.repository)!.findings++;

  const contributors = new Map<string, { pulls: Set<string>; repositories: Set<string> }>();
  for (const job of scoped) {
    if (job.pullState !== 'merged' || !job.author) continue;
    const entry = contributors.get(job.author) ?? { pulls: new Set<string>(), repositories: new Set<string>() };
    entry.pulls.add(pullKey(jobRepository(job), job.number));
    entry.repositories.add(jobRepository(job));
    contributors.set(job.author, entry);
  }

  const reviewedPulls = new Set(reviewed.map((job) => pullKey(jobRepository(job), job.number)));
  const addressedRate = tracked === 0 ? null : addressed / tracked;

  return {
    from,
    to,
    summary: {
      pullRequests: reviewedPulls.size,
      reviews: reviewed.length,
      findings: findings.length,
      repositories: repositories.size,
      addressed,
      addressedRate,
    },
    days: [...days].map(([date, entry]) => ({ date, ...entry })),
    repositories: [...repositories]
      .map(([repository, entry]) => ({ repository, ...entry }))
      .sort((a, b) => byActivity({ ...a, name: a.repository }, { ...b, name: b.repository }))
      .map(({ repository, reviews, findings: count }) => ({ repository, reviews, findings: count })),
    contributors: [...contributors]
      .map(([author, entry]) => ({ author, pullRequests: entry.pulls.size, repositories: [...entry.repositories].sort() }))
      .sort((a, b) => b.pullRequests - a.pullRequests || a.author.localeCompare(b.author)),
    findings: findings.map(({ day: _day, ...finding }) => finding),
    options: {
      repositories: [...new Set(jobs.map(jobRepository))].sort(),
      authors: [...new Set(jobs.map((job) => job.author ?? '').filter((author) => author !== ''))].sort(),
    },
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


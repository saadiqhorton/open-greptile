import { parseArgs, type ParseArgsConfig } from 'node:util';
import { apiGet, git, githubRepoOf, printJson } from './remote.ts';
import type { CliCommand, CliContext } from './context.ts';
import { askForNextPage, nextPageCommand } from './paging.ts';
import { formatReview, parseFormatFlags, type FormattableFinding, type FormattableReview } from './format.ts';
import { readSettings, type SavedSettings } from './settings.ts';
import { isSeverity } from '../../review/severity.ts';
import { matchChoice } from './enum.ts';
import { relativeAge } from './time.ts';
import { fitRow } from './columns.ts';

const reviewStatuses = ['PENDING', 'REVIEWING_FILES', 'GENERATING_SUMMARY', 'COMPLETED', 'FAILED', 'SKIPPED'] as const;
const pageLimit = 100;

type ReviewDetail = { id: string; status: string; owner: string; repo: string; number: number | null; head: string | null; result: { body: string; confidenceScore: number | null } | null; findings: Finding[] };
type RepositoryView = { fullName: string };
export type Review = { id: string; status: string; owner: string; repo: string; number: number | null; head: string | null; createdAt: string; confidenceScore: number | null; skipReason?: string | null };
type Page<T> = { items: T[]; nextCursor: string | null };
type Collected<T> = { ok: true; items: T[]; nextCursor: string | null } | { ok: false; message: string };

function usage(context: CliContext, text: string): number {
  context.stderr(`${text}\n`);
  return 2;
}

function parse<const Options extends NonNullable<ParseArgsConfig['options']>>(argv: string[], options: Options) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch {
    return undefined;
  }
}

/**
 * Fetches one page, or every page from `cursor` when `walkAll` is set, keeping the items `keep` accepts.
 * `query` is sent to the server as-is, so it must hold only parameters the endpoint accepts.
 */
async function collect<T>(context: CliContext, path: string, query: Record<string, string | undefined>, walkAll: boolean, keep: (item: T) => boolean): Promise<Collected<T>> {
  const items: T[] = [];
  let cursor = query.cursor;
  for (;;) {
    const result = await apiGet(context, path, { ...query, cursor, pageSize: String(pageLimit) });
    if (!result.ok) return { ok: false, message: result.message };
    const page = result.body as Page<T>;
    items.push(...page.items.filter(keep));
    if (page.nextCursor === null || !walkAll) return { ok: true, items, nextCursor: page.nextCursor };
    cursor = page.nextCursor;
  }
}

async function reviewGet(argv: string[], context: CliContext): Promise<number> {
  let saved: SavedSettings;
  try {
    saved = readSettings(context.configDir);
  } catch {
    context.stderr(`The settings file in ${context.configDir} is invalid. Fix or remove settings.json.\n`);
    return 1;
  }
  const format = parseFormatFlags(argv, saved, context);
  if ('error' in format) return usage(context, format.error);
  const [id, ...extra] = format.rest;
  if (id === undefined || extra.length !== 0 || id.startsWith('-')) {
    return usage(context, 'usage: opengreptile review get <ID> [--json | --agent | --text] [--layout comments|diff] [--context 0-60] [--width 40-240] [--color | --no-color]');
  }
  const result = await apiGet(context, `/v1/code-reviews/${encodeURIComponent(id)}`);
  if (!result.ok) {
    context.stderr(`${result.message}\n`);
    return 1;
  }
  // The detail endpoint's documented shape; the body is trusted only after the 200 status above.
  const review = result.body as ReviewDetail;
  if (format.options.mode === 'json') {
    printJson(context, review);
    return 0;
  }
  // A review still running or failed has no result to format yet.
  if (review.result === null) {
    context.stdout(`Review ${review.id}: ${review.status}\n`);
    return 0;
  }
  context.stdout(formatReview(toFormattable(review.result, review.findings), format.options));
  return 0;
}

/**
 * Maps the REST detail onto the fields the formatter prints. The detail has no verdict, file count or diff,
 * so those lines are left out, and the diff layout has no code excerpts to show.
 */
function toFormattable(result: { body: string; confidenceScore: number | null }, findings: Finding[]): FormattableReview {
  const mapped: FormattableFinding[] = findings.map((finding) => ({
    path: finding.filePath,
    line: finding.lineStart ?? 0,
    severity: isSeverity(finding.severity) ? finding.severity : null,
    title: finding.title,
    body: finding.body,
  }));
  return { summary: result.body, confidence: result.confidenceScore, findings: mapped, outsideDiff: [] };
}

async function reviewList(argv: string[], context: CliContext, cursorOverride?: string): Promise<number> {
  const parsed = parse(argv, {
    json: { type: 'boolean' },
    status: { type: 'string' },
    'repository-id': { type: 'string' },
    cursor: { type: 'string' },
  });
  if (!parsed || parsed.positionals.length !== 0) return usage(context, 'usage: opengreptile review list [--status S] [--repository-id ID] [--cursor C] [--json]');
  // CLI-140: the status matches in any letter case and is sent in the server's uppercase form.
  const status = parsed.values.status === undefined ? undefined : matchChoice(parsed.values.status, reviewStatuses);
  if (parsed.values.status !== undefined && status === undefined) return usage(context, `--status must be one of ${reviewStatuses.join(', ')}.`);

  const repositoryId = parsed.values['repository-id'];
  let keep: (item: Review) => boolean = () => true;
  if (repositoryId !== undefined) {
    const repository = await apiGet(context, `/v1/repositories/${encodeURIComponent(repositoryId)}`);
    if (!repository.ok) {
      context.stderr(`${repository.message}\n`);
      return 1;
    }
    // The repository endpoint's documented shape; only `fullName` is read here.
    const repositoryView = repository.body as RepositoryView;
    const wanted = repositoryView.fullName.toLowerCase();
    keep = (review) => `${review.owner}/${review.repo}`.toLowerCase() === wanted;
  }
  // The review list has no repository filter on the server, so a repository walks every page.
  const result = await collect<Review>(context, '/v1/code-reviews', { status, cursor: cursorOverride ?? parsed.values.cursor }, repositoryId !== undefined, keep);
  if (!result.ok) {
    context.stderr(`${result.message}\n`);
    return 1;
  }
  if (parsed.values.json) {
    // CLI-108: each item matches GET /v1/code-reviews; `result` carries the score once the review completed.
    printJson(context, {
      items: result.items.map((review) => ({ ...review, result: review.status === 'COMPLETED' ? { confidenceScore: review.confidenceScore ?? null } : null })),
      nextCursor: result.nextCursor,
    });
    return 0;
  }
  // CLI-107: the created time reads as a relative age; a terminal cuts long rows, piped output does not.
  const now = new Date();
  context.stdout(`${fitRow('ID\tSTATUS\tSCORE\tREPOSITORY\tHEAD\tAGE', context)}\n`);
  for (const review of result.items) {
    context.stdout(`${fitRow(`${review.id}\t${review.status}\t${review.confidenceScore ?? '-'}\t${review.owner}/${review.repo}${review.number === null ? '' : `#${review.number}`}\t${review.head ?? '-'}\t${relativeAge(review.createdAt, now)}`, context)}\n`);
  }
  if (result.nextCursor !== null) {
    // CLI-84: a terminal asks for the next page; piped output keeps the hint on stderr.
    const answer = context.isTTY && context.stdinIsTTY !== false && context.ask ? await context.ask('More reviews available. Enter for next page, q to quit: ') : undefined;
    if (answer === undefined) context.stderr(`More reviews available. Next page: ${nextPageCommand('opengreptile review list', argv)} --cursor ${result.nextCursor}\n`);
    else if (answer.trim().toLowerCase() !== 'q') return reviewList(argv, context, result.nextCursor);
  }
  return 0;
}

/** Exit codes: 0 completed, 1 no review, no GitHub origin, signed out, or skipped, 2 usage or not a commit, 3 still running, 4 failed, 5 cancelled. */
async function reviewStatus(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, { json: { type: 'boolean' }, commit: { type: 'string' }, repo: { type: 'string' } });
  if (!parsed || parsed.positionals.length !== 0) return usage(context, 'usage: opengreptile review status [--commit SHA] [--repo PATH] [--json]');
  const cwd = parsed.values.repo ?? '.';
  if (git(cwd, ['rev-parse', '--is-inside-work-tree']) === undefined) {
    context.stderr('Not inside a git repository.\n');
    return 2;
  }
  const revision = parsed.values.commit ?? 'HEAD';
  const sha = git(cwd, ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`]);
  if (sha === undefined) {
    context.stderr(`${revision} is not a commit.\n`);
    return 2;
  }
  const remote = githubRepoOf(cwd);
  if (remote === undefined) {
    context.stderr('No GitHub origin remote found for this repository.\n');
    return 1;
  }
  const wanted = `${remote.owner}/${remote.repo}`.toLowerCase();
  const keep = (review: Review) => review.head === sha && `${review.owner}/${review.repo}`.toLowerCase() === wanted;
  const result = await collect<Review>(context, '/v1/code-reviews', {}, true, keep);
  if (!result.ok) {
    context.stderr(`${result.message}\n`);
    return 1;
  }
  const review = result.items[0];
  if (review === undefined) {
    context.stderr(`No review exists for ${sha}.\n`);
    return 1;
  }
  if (parsed.values.json) printJson(context, review);
  else context.stdout(`Review ${review.id} for ${sha}: ${review.status}\n`);
  if (review.status === 'COMPLETED') return 0;
  if (review.status === 'FAILED') return 4;
  if (review.status === 'SKIPPED' && review.skipReason === 'CANCELLED') return 5;
  if (review.status === 'SKIPPED') return 1;
  return 3;
}

/** `opengreptile review get|list|status`. */
export const reviewsCommand: CliCommand = async (argv, context) => {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'get') return reviewGet(rest, context);
  if (subcommand === 'list') return reviewList(rest, context);
  if (subcommand === 'status') return reviewStatus(rest, context);
  return usage(context, 'usage: opengreptile review get|list|status');
};

type Finding = { reviewId: string; filePath: string; lineStart: number | null; title: string; body: string; severity: string | null };

/** `opengreptile findings list --review-id ID [--cursor C] [--json]`. */
export const findingsCommand: CliCommand = async (argv, context) => {
  const [subcommand, ...rest] = argv;
  if (subcommand !== 'list') return usage(context, 'usage: opengreptile findings list --review-id ID [--cursor C] [--json]');
  return findingsList(rest, context);
};

async function findingsList(argv: string[], context: CliContext, cursorOverride?: string): Promise<number> {
  const parsed = parse(argv, { json: { type: 'boolean' }, 'review-id': { type: 'string' }, cursor: { type: 'string' } });
  if (!parsed || parsed.positionals.length !== 0 || parsed.values['review-id'] === undefined) {
    return usage(context, 'usage: opengreptile findings list --review-id ID [--cursor C] [--json]');
  }
  const reviewId = parsed.values['review-id'];
  const result = await apiGet(context, '/v1/findings', { reviewId, cursor: cursorOverride ?? parsed.values.cursor });
  if (!result.ok) {
    context.stderr(`${result.message}\n`);
    return 1;
  }
  const page = result.body as Page<Finding>;
  if (parsed.values.json) {
    printJson(context, page);
    return 0;
  }
  for (const finding of page.items) {
    context.stdout(`${fitRow(`${finding.severity ?? '-'}\t${finding.filePath}:${finding.lineStart ?? '-'}\t${finding.title}`, context)}\n`);
  }
  // CLI-84: a terminal is asked for the next page; piped output keeps the hint on stderr.
  if (page.nextCursor !== null && (await askForNextPage(context, 'findings', nextPageCommand('opengreptile findings list', argv), page.nextCursor))) {
    return findingsList(argv, context, page.nextCursor);
  }
  return 0;
}

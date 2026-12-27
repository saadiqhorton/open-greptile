import { z } from 'zod';
import { listFindingStates, loadReview, storedReviewIds, type StoredReviewId } from '../store.ts';
import { repoKey, type FindingState, type FindingStateRow, type Job } from '../types.ts';
import type { McpDeps, McpTool } from './types.ts';

// Same key as `runKey` in jobs.ts. Importing jobs.ts would load GitHub, flowcheck and the review
// engine, so the format is copied here; keep the two in step.
const runKey = (job: Job) => `${job.id}:${job.generation}`;

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const MAX_QUERY_LENGTH = 200;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 50;

/** The worker records jobs as `filtered` when a filter skipped them; that is what SKIPPED means here. */
const STATUS_BY_FILTER = { COMPLETED: 'completed', FAILED: 'failed', SKIPPED: 'filtered' } as const;
type ReviewStatusFilter = keyof typeof STATUS_BY_FILTER;

export function reviewTools(deps: McpDeps): McpTool[] {
  return [listCodeReviews(deps), searchOpengreptileComments(deps)];
}

/** Newest first; the id breaks ties so the order is stable across calls. */
function newestFirst(jobs: Job[]): Job[] {
  return [...jobs].sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

function listCodeReviews(deps: McpDeps): McpTool {
  return {
    name: 'list_code_reviews',
    description: 'List this worker’s code review jobs, newest first, optionally filtered by status COMPLETED, FAILED or SKIPPED.',
    input: {
      status: z.enum(['COMPLETED', 'FAILED', 'SKIPPED']).optional(),
      pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
    },
    readOnly: true,
    handler: async (args) => {
      const status = args.status as ReviewStatusFilter | undefined;
      const pageSize = (args.pageSize as number | undefined) ?? DEFAULT_PAGE_SIZE;
      const wanted = status === undefined ? undefined : STATUS_BY_FILTER[status];
      const jobs = newestFirst((await deps.jobs()).filter((job) => wanted === undefined || job.status === wanted));
      return {
        reviews: jobs.slice(0, pageSize).map((job) => ({
          id: job.id,
          status: job.status,
          owner: job.owner,
          repo: job.repo,
          number: job.number,
          head: job.head,
          createdAt: job.createdAt,
          ...(job.updatedAt === undefined ? {} : { updatedAt: job.updatedAt }),
          ...(job.findingCount === undefined ? {} : { findingCount: job.findingCount }),
          ...(job.reviewId === undefined ? {} : { reviewId: job.reviewId }),
          ...(job.failureReason === undefined ? {} : { failureReason: job.failureReason }),
        })),
      };
    },
  };
}

interface CommentMatch {
  jobId: string;
  owner: string | null;
  repo: string | null;
  number: number | null;
  kind: 'inline' | 'outside_diff';
  path: string;
  line: number;
  severity: string;
  title: string;
  body: string;
  suggestion?: string;
  addressed: boolean;
}

/** How many of the newest jobs the coordinator returns. */
const coordinatorListSize = 100;

/** Where a stored review belongs: its live job when the coordinator still lists it, else the pull request recorded when it was saved. */
function locate(stored: StoredReviewId, job: Job | undefined): Pick<CommentMatch, 'owner' | 'repo' | 'number'> {
  if (job) return { owner: job.owner, repo: job.repo, number: job.number };
  const slash = stored.pull?.repo.indexOf('/') ?? -1;
  if (!stored.pull || slash < 0) return { owner: null, repo: null, number: null };
  return { owner: stored.pull.repo.slice(0, slash), repo: stored.pull.repo.slice(slash + 1), number: stored.pull.number };
}

/** A matched finding before the addressed filter. Summary counts are taken over these. */
interface Candidate {
  match: CommentMatch;
  addressed: boolean;
  suggested: boolean;
}

/** Counts over the candidates: addressed state, suggestions, and unaddressed findings per file and per repository. */
function summarize(candidates: Candidate[]) {
  const unaddressed = candidates.filter((candidate) => !candidate.addressed);
  const byFile = new Map<string, number>();
  const byRepository = new Map<string | null, number>();
  for (const candidate of unaddressed) {
    byFile.set(candidate.match.path, (byFile.get(candidate.match.path) ?? 0) + 1);
    const { owner, repo } = candidate.match;
    const repository = owner === null || repo === null ? null : repoKey(owner, repo);
    byRepository.set(repository, (byRepository.get(repository) ?? 0) + 1);
  }
  return {
    total: candidates.length,
    addressed: candidates.length - unaddressed.length,
    unaddressed: unaddressed.length,
    withSuggestions: unaddressed.filter((candidate) => candidate.suggested).length,
    unaddressedByFile: [...byFile]
      .map(([filePath, count]) => ({ filePath, unaddressed: count }))
      .sort((a, b) => b.unaddressed - a.unaddressed || a.filePath.localeCompare(b.filePath)),
    unaddressedByRepository: [...byRepository]
      .map(([repository, count]) => ({ repository, unaddressed: count }))
      .sort((a, b) => b.unaddressed - a.unaddressed || (a.repository ?? '').localeCompare(b.repository ?? '')),
  };
}

function searchOpengreptileComments(deps: McpDeps): McpTool {
  return {
    name: 'search_opengreptile_comments',
    description: 'Search the text of OpenGreptile review findings across every repository this worker has reviewed. Filters: filePath, hasSuggestion, addressed, createdAfter (ISO 8601). limit (1-50, default 10) caps the matches returned. Addressed findings are hidden unless includeAddressed is true or addressed is set. A summary counts every finding that matches the query and the filters, and is omitted when none matches.',
    input: {
      query: z.string().min(1).max(MAX_QUERY_LENGTH),
      filePath: z.string().min(1).max(512).optional(),
      hasSuggestion: z.boolean().optional(),
      addressed: z.boolean().optional(),
      includeAddressed: z.boolean().default(false),
      createdAfter: z.iso.datetime().optional(),
      limit: z.number().int().min(1).max(MAX_SEARCH_LIMIT).default(DEFAULT_SEARCH_LIMIT),
    },
    readOnly: true,
    handler: async (args) => {
      const needle = String(args.query).toLowerCase();
      const filePath = args.filePath as string | undefined;
      const hasSuggestion = args.hasSuggestion as boolean | undefined;
      const addressedOnly = args.addressed as boolean | undefined;
      const includeAddressed = args.includeAddressed === true;
      const createdAfter = args.createdAfter === undefined ? undefined : Date.parse(args.createdAfter as string);
      const listed = await deps.jobs();
      const jobsByKey = new Map(listed.map((job) => [runKey(job), job] as const));
      const stored = storedReviewIds();
      const storedByKey = new Map(stored.map((entry) => [entry.id, entry] as const));
      // Listed jobs first, completed ones only. The coordinator lists the newest jobs; once that list is full,
      // older reviews have only aged off it, so they are searched too. Below that, an unlisted review was removed.
      const targets = listed
        .filter((job) => job.status === 'completed')
        .map((job) => storedByKey.get(runKey(job)) ?? { id: runKey(job) });
      if (listed.length >= coordinatorListSize) targets.push(...stored.filter((entry) => !jobsByKey.has(entry.id)));
      // Finding states are read per repository, as the pull request comment tools do.
      const statesByRepo = new Map<string, FindingStateRow[]>();
      const stateOf = (where: Pick<CommentMatch, 'owner' | 'repo' | 'number'>, path: string, title: string): FindingState | null => {
        if (where.owner === null || where.repo === null || where.number === null) return null;
        const key = repoKey(where.owner, where.repo);
        const rows = statesByRepo.get(key) ?? listFindingStates(key);
        statesByRepo.set(key, rows);
        const own = new RegExp(`/pull/${where.number}(?:[/?#]|$)|^pending:[^#]*#${where.number}:`, 'i');
        const wanted = `${path}:${title}`.toLowerCase();
        return rows.find((row) => own.test(row.url) && `${row.path}:${row.title}`.toLowerCase() === wanted)?.state ?? null;
      };
      const candidates: Candidate[] = [];
      for (const target of targets) {
        if (createdAfter !== undefined && (target.savedAt === undefined || target.savedAt <= createdAfter)) continue;
        const review = loadReview(target.id);
        if (!review) continue;
        const job = jobsByKey.get(target.id);
        const where = locate(target, job);
        const groups: Array<['inline' | 'outside_diff', Array<{ path: string; line: number; severity: string; title: string; body: string; suggestion?: string }>]> = [
          ['inline', review.findings],
          ['outside_diff', review.outsideDiff],
        ];
        for (const [kind, findings] of groups) {
          for (const finding of findings) {
            const haystack = [finding.path, finding.title, finding.body, finding.suggestion ?? ''].join('\n').toLowerCase();
            if (!haystack.includes(needle)) continue;
            if (filePath !== undefined && finding.path !== filePath) continue;
            const suggested = typeof finding.suggestion === 'string' && finding.suggestion.trim() !== '';
            if (hasSuggestion !== undefined && suggested !== hasSuggestion) continue;
            const addressed = stateOf(where, finding.path, finding.title) === 'addressed';
            candidates.push({
              suggested,
              addressed,
              match: {
                // The coordinator id, whether or not the job is still listed.
                jobId: job?.id ?? target.id.replace(/:\d+$/, ''),
                ...where,
                kind,
                path: finding.path,
                line: finding.line,
                severity: finding.severity,
                title: finding.title,
                body: finding.body,
                addressed,
                ...(finding.suggestion === undefined ? {} : { suggestion: finding.suggestion }),
              },
            });
          }
        }
      }
      const visible = candidates.filter((candidate) => (addressedOnly === undefined
        ? includeAddressed || !candidate.addressed
        : candidate.addressed === addressedOnly));
      const limit = args.limit as number;
      const matches = visible.slice(0, limit).map((candidate) => candidate.match);
      const truncated = visible.length > limit;
      if (candidates.length === 0) return { matches, truncated };
      return { matches, truncated, summary: summarize(candidates) };
    },
  };
}

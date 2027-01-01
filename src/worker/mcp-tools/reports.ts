import { z } from 'zod';
import { listFindingStates, loadReview } from '../store.ts';
import { repoKey, type FindingStateRow, type Job } from '../types.ts';
import { pullRequestFindingState } from './reviews.ts';
import type { McpDeps, McpTool } from './types.ts';

// Same key as `runKey` in jobs.ts. Importing jobs.ts would load GitHub, flowcheck and the review
// engine, so the format is copied here; keep the two in step.
const runKey = (job: Job) => `${job.id}:${job.generation}`;

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_OFFSET = 10000;
const DEFAULT_STALE_DAYS = 14;
const MAX_STALE_DAYS = 3650;

/** One open pull request with the OpenGreptile comments its completed reviews posted. */
interface OpenPull {
  owner: string;
  repo: string;
  number: number;
  title: string | null;
  author: string | null;
  /** The earliest review of the pull request. The pull request's own creation time is not stored. */
  firstSeenAt: number;
  /** The status of the newest review of the pull request. */
  reviewStatus: string;
  comments: number;
  addressed: number;
}

/**
 * The pull requests whose newest review records them as open, with the findings their completed reviews posted.
 * Comment replies are jobs too, but they review nothing, so they are left out.
 */
function openPulls(jobs: Job[]): OpenPull[] {
  const byPull = new Map<string, Job[]>();
  for (const job of jobs) {
    if (job.commentId !== undefined) continue;
    const key = `${repoKey(job.owner, job.repo)}#${job.number}`;
    byPull.set(key, [...(byPull.get(key) ?? []), job]);
  }
  const stateRows = new Map<string, FindingStateRow[]>();
  const rowsOf = (repository: string) => {
    const rows = stateRows.get(repository) ?? listFindingStates(repository);
    stateRows.set(repository, rows);
    return rows;
  };

  const pulls: OpenPull[] = [];
  for (const group of byPull.values()) {
    const newest = group.reduce((best, job) => (job.createdAt > best.createdAt ? job : best));
    if (newest.pullState !== 'open') continue;
    let comments = 0;
    let addressed = 0;
    for (const job of group) {
      if (job.status !== 'completed') continue;
      const review = loadReview(runKey(job));
      if (!review) continue;
      const rows = rowsOf(repoKey(job.owner, job.repo));
      for (const finding of [...review.findings, ...review.outsideDiff]) {
        comments++;
        if (pullRequestFindingState(rows, newest.number, finding) === 'addressed') addressed++;
      }
    }
    pulls.push({
      owner: newest.owner,
      repo: newest.repo,
      number: newest.number,
      title: newest.title ?? null,
      author: newest.author ?? null,
      firstSeenAt: Math.min(...group.map((job) => job.createdAt)),
      reviewStatus: newest.status,
      comments,
      addressed,
    });
  }
  return pulls;
}

const pullName = (pull: OpenPull) => `${pull.owner}/${pull.repo}#${pull.number}`;
const ageDays = (pull: OpenPull, now: number) => Math.floor((now - pull.firstSeenAt) / DAY_MS);
const unaddressed = (pull: OpenPull) => pull.comments - pull.addressed;

/** The most unaddressed first, then the oldest, then name, so a report reads the same on every run. */
function mostUnaddressedFirst(now: number) {
  return (a: OpenPull, b: OpenPull) => unaddressed(b) - unaddressed(a) || ageDays(b, now) - ageDays(a, now) || pullName(a).localeCompare(pullName(b));
}

function pullRow(pull: OpenPull, now: number) {
  return {
    owner: pull.owner,
    repo: pull.repo,
    number: pull.number,
    title: pull.title,
    author: pull.author,
    ageDays: ageDays(pull, now),
    reviewStatus: pull.reviewStatus,
    comments: pull.comments,
    addressed: pull.addressed,
    unaddressed: unaddressed(pull),
  };
}

/** Report tools over the stored reviews and finding states: MCP-35 completion rate, MCP-36 stale pull requests, MCP-37 weekly open-PR summary. */
export function reportTools(deps: McpDeps): McpTool[] {
  return [reviewCompletionRate(deps), listStalePullRequests(deps), weeklyOpenPullRequestSummary(deps)];
}

function reviewCompletionRate(deps: McpDeps): McpTool {
  return {
    name: 'review_completion_rate',
    description: 'Share of OpenGreptile comments addressed across the open pull requests: totals and completionRate (null when there are no comments), with the open pull requests listed most unaddressed first, capped at 100.',
    input: {},
    readOnly: true,
    handler: async () => {
      const now = Date.now();
      const pulls = openPulls(await deps.jobs()).sort(mostUnaddressedFirst(now));
      const comments = pulls.reduce((sum, pull) => sum + pull.comments, 0);
      const addressed = pulls.reduce((sum, pull) => sum + pull.addressed, 0);
      return {
        openPullRequests: pulls.length,
        comments,
        addressed,
        unaddressed: comments - addressed,
        completionRate: comments === 0 ? null : addressed / comments,
        pullRequests: pulls.slice(0, MAX_LIMIT).map((pull) => ({
          ...pullRow(pull, now),
          completionRate: pull.comments === 0 ? null : pull.addressed / pull.comments,
        })),
      };
    },
  };
}

function listStalePullRequests(deps: McpDeps): McpTool {
  return {
    name: 'list_stale_pull_requests',
    description: 'List open pull requests at least olderThanDays old (default 14) that still have unaddressed OpenGreptile comments, oldest first within the most unaddressed. Most unaddressed first, then oldest. Age counts from the first review of the pull request. limit (default 20, max 100) and offset (max 10000) page the list.',
    input: {
      olderThanDays: z.number().int().min(1).max(MAX_STALE_DAYS).optional(),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
      offset: z.number().int().min(0).max(MAX_OFFSET).optional(),
    },
    readOnly: true,
    handler: async (args) => {
      const now = Date.now();
      const olderThanDays = (args.olderThanDays as number | undefined) ?? DEFAULT_STALE_DAYS;
      const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
      const offset = (args.offset as number | undefined) ?? 0;
      const stale = openPulls(await deps.jobs())
        .filter((pull) => unaddressed(pull) > 0 && ageDays(pull, now) >= olderThanDays)
        .sort(mostUnaddressedFirst(now));
      return {
        olderThanDays,
        total: stale.length,
        limit,
        offset,
        pullRequests: stale.slice(offset, offset + limit).map((pull) => pullRow(pull, now)),
      };
    },
  };
}

function weeklyOpenPullRequestSummary(deps: McpDeps): McpTool {
  return {
    name: 'weekly_open_pr_summary',
    description: 'Summary of every open pull request: number, title, author, age in days, reviewStatus of the newest review, comments, addressed and unaddressed counts. Most unaddressed first. limit (default 20, max 100) and offset (max 10000) page the list.',
    input: {
      limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
      offset: z.number().int().min(0).max(MAX_OFFSET).optional(),
    },
    readOnly: true,
    handler: async (args) => {
      const now = Date.now();
      const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
      const offset = (args.offset as number | undefined) ?? 0;
      const pulls = openPulls(await deps.jobs()).sort(mostUnaddressedFirst(now));
      return {
        generatedAt: new Date(now).toISOString(),
        openPullRequests: pulls.length,
        limit,
        offset,
        pullRequests: pulls.slice(offset, offset + limit).map((pull) => pullRow(pull, now)),
      };
    },
  };
}

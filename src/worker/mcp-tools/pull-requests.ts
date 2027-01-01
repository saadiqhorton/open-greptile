import { z } from 'zod';
import type { Job, PullRequestState } from '../types.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const GITHUB_REMOTE_URL = /^(?:https?:\/\/)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

/** The repository a github.com remote URL names, as the lower-case `owner/repo` that repoKey builds; undefined for any other URL. */
export function githubRemoteRepo(remoteUrl: string): string | undefined {
  const match = GITHUB_REMOTE_URL.exec(remoteUrl.trim());
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : undefined;
}

/** Pull requests list the worker has reviewed, one row per pull request, newest job first. */
export function pullRequestTools(deps: McpDeps): McpTool[] {
  return [listPullRequests(deps, 'list_pull_requests'), listPullRequests(deps, 'list_merge_requests')];
}

interface PullRequestRow {
  owner: string;
  repo: string;
  number: number;
  title: string | null;
  authorLogin: string | null;
  state: PullRequestState | null;
  defaultBranch: string | null;
  remote: 'github';
  remoteUrl: string;
  headSha: string;
  lastJobAt: number;
}

/** One row per pull request: the newest job that reviewed it. */
function latestPerPullRequest(jobs: Job[]): PullRequestRow[] {
  const newest = new Map<string, Job>();
  // A reply to a comment is a job too, but it reviewed nothing.
  for (const job of jobs.filter((entry) => entry.commentId === undefined)) {
    const key = `${job.owner}/${job.repo}#${job.number}`.toLowerCase();
    const current = newest.get(key);
    if (!current || job.createdAt > current.createdAt) newest.set(key, job);
  }
  return [...newest.values()].map((job) => ({
    owner: job.owner,
    repo: job.repo,
    number: job.number,
    title: job.title ?? null,
    authorLogin: job.author ?? null,
    state: job.pullState ?? null,
    defaultBranch: job.baseBranch ?? null,
    remote: 'github',
    remoteUrl: `github.com/${job.owner}/${job.repo}`,
    headSha: job.head,
    lastJobAt: job.createdAt,
  }));
}

function listPullRequests(deps: McpDeps, name: string): McpTool {
  return {
    name,
    description:
      'List pull requests the worker has reviewed, newest first. Filters: name (owner/repo), remote (github), remoteUrl, defaultBranch, authorLogin (substring), state (open, closed or merged). sourceBranch is not recorded per job and is not a filter. Paged with limit (1 to 100, default 20) and offset.',
    input: {
      name: z.string().min(1).max(200).optional(),
      remote: z.enum(['github']).optional(),
      remoteUrl: z.string().min(1).max(300).optional(),
      defaultBranch: z.string().min(1).max(255).optional(),
      authorLogin: z.string().min(1).max(200).optional(),
      state: z.enum(['open', 'closed', 'merged']).optional(),
      limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
      offset: z.number().int().min(0).optional(),
    },
    readOnly: true,
    handler: async (args) => {
      const limit = (args.limit as number | undefined) ?? DEFAULT_LIMIT;
      const offset = (args.offset as number | undefined) ?? 0;
      const name = (args.name as string | undefined)?.toLowerCase();
      const remoteUrl = args.remoteUrl as string | undefined;
      const remoteMatch = remoteUrl === undefined ? undefined : GITHUB_REMOTE_URL.exec(remoteUrl.trim());
      if (remoteUrl !== undefined && !remoteMatch) {
        throw new McpToolError('bad_request', 'remoteUrl must look like github.com/owner/repo.');
      }
      const wantedRemoteUrl = remoteMatch ? `github.com/${remoteMatch[1]}/${remoteMatch[2]}`.toLowerCase() : undefined;
      const defaultBranch = args.defaultBranch as string | undefined;
      const author = (args.authorLogin as string | undefined)?.toLowerCase();
      const state = args.state as PullRequestState | undefined;

      const rows = latestPerPullRequest(await deps.jobs())
        .filter((row) => name === undefined || `${row.owner}/${row.repo}`.toLowerCase() === name)
        .filter((row) => wantedRemoteUrl === undefined || row.remoteUrl.toLowerCase() === wantedRemoteUrl)
        .filter((row) => defaultBranch === undefined || row.defaultBranch === defaultBranch)
        .filter((row) => author === undefined || (row.authorLogin?.toLowerCase().includes(author) ?? false))
        .filter((row) => state === undefined || row.state === state)
        .sort((a, b) => b.lastJobAt - a.lastJobAt || a.owner.localeCompare(b.owner) || a.repo.localeCompare(b.repo) || a.number - b.number);

      return {
        pullRequests: rows.slice(offset, offset + limit),
        total: rows.length,
        limit,
        offset,
      };
    },
  };
}

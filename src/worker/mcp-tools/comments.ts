import { z } from 'zod';
import type { Finding } from '../../review/types.ts';
import type { CommitFiles } from '../github.ts';
import { matchingState } from '../finding-match.ts';
import { listFindingStates, loadReview, storedReviewIds, type StoredReviewId } from '../store.ts';
import { repoKey, type FindingState, type Job } from '../types.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

/** The comment tools also read which files each later commit touched, so a comment on a changed file counts as addressed. */
export interface CommentDeps extends McpDeps {
  commitFiles: (job: Job, sinceMs: number) => Promise<CommitFiles[]>;
  /** Whether a file differs between the commit a comment was reviewed at and the pull request's head. */
  fileChangedSince?: (job: Job, path: string, reviewedSha: string) => Promise<boolean>;
}

const GITHUB_REMOTE_URL = /^(?:https?:\/\/)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

/** The key every pull request tool takes: name, remote, defaultBranch and prNumber, with remoteUrl optional. */
const pullShape = {
  name: z.string().min(1).max(200),
  remote: z.enum(['github']),
  remoteUrl: z.string().min(1).max(300).optional(),
  defaultBranch: z.string().min(1).max(255),
  prNumber: z.number().int().min(1),
};

/** The run number at the end of a stored review key. */
const generationOf = (key: string) => Number(/:(\d+)$/.exec(key)?.[1] ?? 0);

interface PullArgs {
  name: string;
  remote: 'github';
  remoteUrl?: string;
  defaultBranch: string;
  prNumber: number;
}

/** One comment the worker posted, built from a stored review and the state the worker gave its finding. */
export interface PullComment {
  id: string;
  reviewId: string;
  kind: 'inline' | 'outside_diff';
  filePath: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  severity: string;
  title: string;
  body: string;
  /** When the review that posted the comment was saved; null when that time was never recorded. */
  createdAt: string | null;
  hasSuggestion: boolean;
  /** The fix code when hasSuggestion is true; null when the finding has no fix. */
  suggestedCode: string | null;
  isOpenGreptileComment: true;
  addressed: boolean;
  state: FindingState | null;
}

interface ResolvedPull {
  owner: string;
  repo: string;
  number: number;
  /** The newest job for this pull request, which carries the installation the commit read needs. */
  job: Job | undefined;
  reviews: StoredReviewId[];
}

const pullNotFound = 'No pull request has this name, remote, defaultBranch and prNumber.';

/** A pull request is known when the worker has a job for it on this default branch, or a stored review of it. */
async function resolvePull(deps: CommentDeps, args: PullArgs): Promise<ResolvedPull> {
  const slash = args.name.indexOf('/');
  if (slash <= 0 || slash === args.name.length - 1 || args.name.indexOf('/', slash + 1) !== -1) {
    throw new McpToolError('bad_request', 'name must look like owner/repo.');
  }
  const owner = args.name.slice(0, slash);
  const repo = args.name.slice(slash + 1);
  const key = repoKey(owner, repo);
  if (args.remoteUrl !== undefined) {
    const match = GITHUB_REMOTE_URL.exec(args.remoteUrl.trim());
    if (!match) throw new McpToolError('bad_request', 'remoteUrl must look like github.com/owner/repo.');
    if (repoKey(match[1] ?? '', match[2] ?? '') !== key) throw new McpToolError('not_found', pullNotFound);
  }
  const jobs = (await deps.jobs())
    .filter((entry) => entry.commentId === undefined && repoKey(entry.owner, entry.repo) === key && entry.number === args.prNumber)
    .sort((a, b) => b.createdAt - a.createdAt);
  // The job of the current head when there is one: a force push back to an older commit reuses that commit's job.
  const job = jobs.find((entry) => entry.head === entry.pullHead) ?? jobs[0];
  // A job records the base branch it targeted; a different one means this is not the pull request the client named.
  if (job?.baseBranch !== undefined && job.baseBranch !== args.defaultBranch) throw new McpToolError('not_found', pullNotFound);
  const reviews = storedReviewIds().filter((entry) => entry.pull !== undefined
    && entry.pull.repo.toLowerCase() === key && entry.pull.number === args.prNumber);
  if (!job && reviews.length === 0) throw new McpToolError('not_found', pullNotFound);
  return { owner, repo, number: args.prNumber, job, reviews };
}

interface Row {
  comment: PullComment;
  savedAt: number | null;
  /** The head commit the run reviewed, when the run recorded it. */
  sha?: string;
}

/**
 * Every OpenGreptile comment on one pull request, oldest first. A comment is addressed when its finding was
 * marked addressed, or when a commit made after it modified its file. Human comments are not stored, so none appear.
 */
async function pullComments(deps: CommentDeps, pull: ResolvedPull): Promise<PullComment[]> {
  const states = listFindingStates(repoKey(pull.owner, pull.repo));
  // The same matching the dashboard uses: a row belongs to this pull request by its discussion URL or its pending key.
  const own = new RegExp(`/pull/${pull.number}(?:[/?#]|$)|^pending:[^#]*#${pull.number}:`, 'i');
  const threads = states.filter((row) => own.test(row.url));
  const ordered = [...pull.reviews].sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0) || a.id.localeCompare(b.id));
  const rows: Row[] = [];
  // A rerun posts nothing again and does not repeat open findings, so every run is read and repeats are dropped.
  const seen = new Set<string>();
  for (const entry of ordered) {
    // Only an earlier run suppresses a repeat: two findings with one title in a single run are two comments.
    const thisRun: string[] = [];
    const review = loadReview(entry.id);
    if (!review) continue;
    const reviewId = entry.id.replace(/:\d+$/, '');
    const savedAt = entry.savedAt ?? null;
    const generation = generationOf(entry.id);
    const run = generation > 1 ? `:${generation}` : '';
    const groups: Array<['inline' | 'outside_diff', Finding[]]> = [['inline', review.findings], ['outside_diff', review.outsideDiff]];
    for (const [kind, findings] of groups) {
      findings.forEach((finding, index) => {
        const identity = `${reviewId}:${kind}:${finding.path}:${finding.line}:${finding.title}`.toLowerCase();
        if (seen.has(identity)) return;
        thisRun.push(identity);
        const state = matchingState(threads, finding)?.state ?? null;
        const suggestion = typeof finding.suggestion === 'string' && finding.suggestion.trim() !== '' ? finding.suggestion : null;
        rows.push({
          comment: {
            id: `${reviewId}${run}:${kind}:${index}`,
            reviewId,
            kind,
            filePath: finding.path === '' ? null : finding.path,
            lineStart: finding.line > 0 ? finding.line : null,
            lineEnd: finding.line > 0 ? finding.line : null,
            severity: finding.severity,
            title: finding.title,
            body: finding.body,
            createdAt: savedAt === null ? null : new Date(savedAt).toISOString(),
            hasSuggestion: suggestion !== null,
            suggestedCode: suggestion,
            isOpenGreptileComment: true,
            addressed: state === 'addressed',
            state,
          },
          savedAt,
          ...(review.commit?.sha ? { sha: review.commit.sha } : {}),
        });
      });
    }
    for (const identity of thisRun) seen.add(identity);
  }
  // Only a comment with a known time and file can be proven addressed by a later commit.
  const dated = rows.flatMap((row) => (row.savedAt !== null && row.comment.filePath !== null && !row.comment.addressed
    ? [{ row, at: row.savedAt, file: row.comment.filePath, sha: row.sha }]
    : []));
  if (dated.length > 0 && pull.job) {
    const commits = await deps.commitFiles(pull.job, Math.min(...dated.map((entry) => entry.at)));
    // Comments on one file reviewed at one commit share one comparison.
    const compared = new Map<string, Promise<boolean>>();
    const changedSince = (file: string, sha: string) => {
      const key = `${sha}:${file}`;
      // A comparison GitHub cannot answer leaves the comment as it was; it must not fail the listing.
      if (!compared.has(key)) compared.set(key, deps.fileChangedSince!(pull.job!, file, sha).catch(() => false));
      return compared.get(key)!;
    };
    for (const { row, at, file, sha } of dated) {
      if (commits.some((commit) => commit.authoredAt > at && commit.files.includes(file))) row.comment.addressed = true;
      // A fix amended into the reviewed commit keeps its author date, so the file itself is compared.
      else if (sha !== undefined && deps.fileChangedSince && await changedSince(file, sha)) row.comment.addressed = true;
    }
  }
  return rows.map((row) => row.comment);
}

function analysisOf(comments: PullComment[]) {
  const addressed = comments.filter((comment) => comment.addressed).length;
  return {
    total: comments.length,
    addressed,
    unaddressed: comments.length - addressed,
    withSuggestions: comments.filter((comment) => !comment.addressed && comment.hasSuggestion).length,
  };
}

/** The head the newest stored review read, or undefined when no stored review of this pull request recorded one. */
function reviewedHead(pull: ResolvedPull): string | undefined {
  const newest = [...pull.reviews].sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0) || a.id.localeCompare(b.id));
  for (const entry of newest) {
    const sha = loadReview(entry.id)?.commit?.sha;
    if (sha !== undefined) return sha;
  }
  return undefined;
}

const listCommentsShape = {
  ...pullShape,
  openGreptileGenerated: z.boolean().optional(),
  addressed: z.boolean().optional(),
  createdAfter: z.iso.datetime().optional(),
  createdBefore: z.iso.datetime().optional(),
};

function listMergeRequestComments(deps: CommentDeps): McpTool {
  return {
    name: 'list_merge_request_comments',
    description: 'List the OpenGreptile comments on one pull request, keyed by name, remote, defaultBranch and prNumber (remoteUrl optional). Filters: openGreptileGenerated, addressed, createdAfter and createdBefore (ISO 8601, exclusive).',
    input: listCommentsShape,
    readOnly: true,
    handler: async (raw) => {
      // The server validated these against the input shape.
      const args = raw as unknown as PullArgs & { openGreptileGenerated?: boolean; addressed?: boolean; createdAfter?: string; createdBefore?: string };
      const pull = await resolvePull(deps, args);
      const after = args.createdAfter === undefined ? undefined : Date.parse(args.createdAfter);
      const before = args.createdBefore === undefined ? undefined : Date.parse(args.createdBefore);
      const comments = (await pullComments(deps, pull)).filter((comment) => {
        if (args.openGreptileGenerated !== undefined && comment.isOpenGreptileComment !== args.openGreptileGenerated) return false;
        if (args.addressed !== undefined && comment.addressed !== args.addressed) return false;
        if (after === undefined && before === undefined) return true;
        const at = comment.createdAt === null ? undefined : Date.parse(comment.createdAt);
        if (at === undefined) return false;
        return (after === undefined || at > after) && (before === undefined || at < before);
      });
      return { comments };
    },
  };
}

function getMergeRequest(deps: CommentDeps): McpTool {
  return {
    name: 'get_merge_request',
    description: 'Get one pull request keyed by name, remote, defaultBranch and prNumber (remoteUrl optional): its details, its OpenGreptile comments, its code reviews, reviewAnalysis (total, addressed, unaddressed and withSuggestions counts), reviewCompleteness (for example "2/5 OpenGreptile comments addressed"), hasNewCommitsSinceReview (the reviewed head compared with the current head) and the addressedComments and unaddressedComments lists.',
    input: pullShape,
    readOnly: true,
    handler: async (raw) => {
      const args = raw as unknown as PullArgs;
      const pull = await resolvePull(deps, args);
      const comments = await pullComments(deps, pull);
      // One entry per review, showing its newest run.
      const listed = new Set<string>();
      const codeReviews = [...pull.reviews]
        .sort((a, b) => generationOf(b.id) - generationOf(a.id))
        .filter((entry) => {
          const reviewId = entry.id.replace(/:\d+$/, '');
          if (listed.has(reviewId)) return false;
          listed.add(reviewId);
          return true;
        })
        .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0) || a.id.localeCompare(b.id))
        .flatMap((entry) => {
          const review = loadReview(entry.id);
          if (!review) return [];
          return [{
            id: entry.id.replace(/:\d+$/, ''),
            createdAt: entry.savedAt === undefined ? null : new Date(entry.savedAt).toISOString(),
            verdict: review.verdict,
            findingCount: review.findings.length + review.outsideDiff.length,
          }];
        });
      const job = pull.job;
      const revision = reviewedHead(pull);
      const addressedComments = comments.filter((comment) => comment.addressed);
      const unaddressedComments = comments.filter((comment) => !comment.addressed);
      return {
        name: `${pull.owner}/${pull.repo}`,
        remote: 'github',
        remoteUrl: `github.com/${pull.owner}/${pull.repo}`,
        defaultBranch: args.defaultBranch,
        prNumber: pull.number,
        title: job?.title ?? null,
        authorLogin: job?.author ?? null,
        state: job?.pullState ?? null,
        headSha: job?.pullHead ?? job?.head ?? null,
        comments,
        codeReviews,
        reviewAnalysis: analysisOf(comments),
        reviewCompleteness: `${addressedComments.length}/${comments.length} OpenGreptile comments addressed`,
        // Unknown when no stored review recorded its head or no job is known, so nothing is reported as new.
        hasNewCommitsSinceReview: job !== undefined && revision !== undefined && revision !== (job.pullHead ?? job.head),
        addressedComments,
        unaddressedComments,
      };
    },
  };
}

/** The comment and pull request tools (MCP-29, MCP-55, MCP-57). */
export function commentTools(deps: CommentDeps): McpTool[] {
  return [listMergeRequestComments(deps), getMergeRequest(deps)];
}

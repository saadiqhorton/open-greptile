import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { dataDir, github } from './config.ts';
import { githubApiUrl } from './config-schema.ts';
import { errorDetail, redact } from './redact.ts';
import { beginPublication, cancelPublication, publication, recordPublication, reviewDefaults } from './store.ts';
import { normalizeSeverity, severityRank } from '../review/severity.ts';
import { Repository } from '../review/git.ts';
import { ReviewPolicy } from '../review/policy.ts';
import type { Job, PriorDiscussion, PriorFinding, PullRequestComment, StoredReview } from './types.ts';
import { answerReviewQuestion, type Provider } from '../review/index.ts';
import {
  defaultSummarySettings, githubText, mergeDescription, publicBadgeUrl, renderDescriptionBlock,
  renderFindingComment, renderSummary, scoreVerdict, type SummarySettings, unescapeGithubText,
} from '../review/summary.ts';
import { applyAutoApproval, decideAutoApproval, readPull, type AutoApprovalInput, type AutoApproveClient, type PullResponse, type ReviewRecord } from './auto-approve.ts';

const git = promisify(execFile);
const fullSha = /^[a-f0-9]{40}$/i;

export class WorkerError extends Error {
  code: string;
  retry: boolean;
  /** The operator-facing reason: the API message, the field, the failing call. Never a secret. */
  detail?: string;
  constructor(code: string, retry = false, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.retry = retry;
    this.detail = detail;
  }
}

type GitHubErrorLike = {
  status?: number;
  message?: string;
  response?: { headers?: unknown; data?: unknown };
};

function responseHeader(headers: unknown, name: string) {
  if (!headers || typeof headers !== 'object') return undefined;
  const get = (headers as { get?: unknown }).get;
  if (typeof get === 'function') {
    const value = get.call(headers, name);
    return typeof value === 'string' ? value : undefined;
  }
  const record = headers as Record<string, unknown>;
  const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
  const value = key ? record[key] : undefined;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

function isGitHubRateLimitError(error: GitHubErrorLike) {
  const headers = error.response?.headers;
  if (responseHeader(headers, 'retry-after') !== undefined || responseHeader(headers, 'x-ratelimit-remaining') === '0') return true;
  const data = error.response?.data;
  const responseMessage = data && typeof data === 'object' && 'message' in data && typeof data.message === 'string'
    ? data.message
    : '';
  return /rate[- ]limit/i.test(`${error.message ?? ''} ${responseMessage}`);
}

/** GitHub transport failures, rate limits, and transient server responses can be retried. */
export function isRetryableGitHubError(error: unknown) {
  const candidate = error as GitHubErrorLike | null;
  const status = candidate?.status;
  if (status === 403 && candidate && isGitHubRateLimitError(candidate)) return true;
  return status === undefined || status === 429 || status >= 500;
}

function connection(job: Job) {
  if (!/^[\w-]+$/.test(job.owner) || !/^[\w.-]+$/.test(job.repo) || ['.', '..'].includes(job.repo) || !fullSha.test(job.head)) {
    throw new WorkerError('invalid_repository');
  }
  return installationClient(job.installationId);
}

async function installationClient(installationId: number) {
  if (!github.success) {
    throw new WorkerError(
      'github_installation_mismatch',
      false,
      'the GitHub App settings are incomplete; set GITHUB_APP_ID, GITHUB_INSTALLATION_ID and GITHUB_PRIVATE_KEY_FILE, then run `npm run doctor`',
    );
  }
  if (installationId !== github.data.installationId) {
    throw new WorkerError(
      'github_installation_mismatch',
      false,
      `the job belongs to installation ${installationId}, but this worker is configured for GITHUB_INSTALLATION_ID ${github.data.installationId}`,
    );
  }
  const privateKey = readPrivateKey(github.data.privateKeyFile);
  let token: string;
  try {
    // Through an Octokit with the API base URL, so GITHUB_API_URL (GitHub Enterprise Server, a test stand-in) is honoured.
    const appClient = new Octokit({
      baseUrl: githubApiUrl(process.env), authStrategy: createAppAuth,
      auth: { appId: github.data.appId, privateKey, installationId: github.data.installationId },
    });
    token = (await appClient.auth({ type: 'installation' }) as { token: string }).token;
  } catch (error) {
    // A wrong App ID, a rotated key, an uninstalled App or a wrong installation
    // ID all land here. Those are permanent, so retrying cannot help; a 5xx or a
    // network error from GitHub is worth the coordinator's retry.
    throw new WorkerError(
      'github_auth_failed',
      isRetryableGitHubError(error),
      `the GitHub App could not get an installation token for GITHUB_INSTALLATION_ID ${github.data.installationId} ` +
      `as GITHUB_APP_ID ${github.data.appId}: ${redact(errorDetail(error))}. ` +
      'Check the App ID, the installation ID, that the App is installed on this repository, and that the key belongs to the App; `npm run doctor` verifies all four.',
    );
  }
  return { token, octokit: new Octokit({ auth: token, baseUrl: githubApiUrl(process.env) }) };
}

const privateKeyPattern = /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+-----END (?:RSA )?PRIVATE KEY-----/;

function readPrivateKey(path: string) {
  let key: string;
  try {
    key = readFileSync(path, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unreadable';
    const hint = code === 'EACCES' || code === 'EPERM'
      ? 'The running user cannot read it; in Docker the key must be readable by the container\'s `node` user (uid 1000).'
      : code === 'ENOENT'
        ? 'The path does not exist on the worker.'
        : 'The key could not be read.';
    throw new WorkerError(
      'github_private_key',
      false,
      `${path} (${code}). ${hint} GITHUB_PRIVATE_KEY_FILE must point at the App's downloaded .pem; \`npm run doctor\` checks it.`,
    );
  }
  if (!privateKeyPattern.test(key)) {
    throw new WorkerError(
      'github_private_key',
      false,
      `${path} is not a PEM private key (it must start with -----BEGIN RSA PRIVATE KEY----- or -----BEGIN PRIVATE KEY-----). Download the key from the GitHub App settings again.`,
    );
  }
  return key;
}

let installedCache: { expiresAt: number; entries: InstalledRepository[] } | undefined;

/** A repository the installation can access. `repositoryId` is the GitHub numeric id that the `/v1` routes expose. */
export type InstalledRepository = { owner: string; repo: string; repositoryId: number };

/** The listing call, injectable so a fake client can drive the mapping. */
export interface InstalledRepositoriesClient {
  listRepos(query: object): Promise<Array<{ id: number; name: string; owner: { login: string } }>>;
}

export async function installedRepositoriesWith(client: InstalledRepositoriesClient): Promise<InstalledRepository[]> {
  const records = await client.listRepos({ per_page: 100 });
  return records.map((repo) => ({ owner: repo.owner.login, repo: repo.name, repositoryId: repo.id }));
}

/**
 * Drops the cached list, so the next dashboard request asks GitHub again. Reviews never use
 * this cache: each job gets a fresh installation token, which carries the current access.
 */
export function forgetInstalledRepositories() {
  installedCache = undefined;
}

export async function installedRepositories(): Promise<InstalledRepository[]> {
  if (!github.success) return [];
  if (installedCache && installedCache.expiresAt > Date.now()) return installedCache.entries;
  const { octokit } = await installationClient(github.data.installationId);
  const entries = await installedRepositoriesWith({
    listRepos: (query) => octokit.paginate(octokit.rest.apps.listReposAccessibleToInstallation, query as never) as unknown as Promise<Array<{ id: number; name: string; owner: { login: string } }>>,
  });
  installedCache = { entries, expiresAt: Date.now() + 60_000 };
  return entries;
}

function params(job: Job) {
  return { owner: job.owner, repo: job.repo, pull_number: job.number };
}

type PullData = {
  head: { sha: string; ref?: string };
  base: { sha: string; ref?: string };
  state: string;
  merged_at?: string | null;
  updated_at?: string | null;
  draft?: boolean;
  body?: string | null;
  url: string;
  title?: string;
  user?: { login?: string; avatar_url?: string } | null;
  labels?: Array<{ name?: string }>;
  additions?: number;
  deletions?: number;
  changed_files?: number;
  mergeable?: boolean | null;
  mergeable_state?: string;
};

/**
 * Re-reads the pull request before any work and before any write. A draft is
 * only stale for a job that was not opened from a draft, because reviewing a
 * draft requires the repository's `reviewDrafts` opt-in (P2-04).
 */
async function freshPull(
  job: Job,
  get: (params: object) => Promise<{ data: PullData }>,
  options: { allowDraft?: boolean } = {},
) {
  let data: PullData;
  try {
    ({ data } = await get(params(job)));
  } catch (error) {
    throw new WorkerError('github_failed', isRetryableGitHubError(error), redact(errorDetail(error)));
  }
  if (data.head.sha !== job.head || data.state !== 'open' || (data.draft && !options.allowDraft)) {
    throw new WorkerError('stale_revision');
  }
  return data;
}

async function currentPull(job: Job, octokit: Octokit) {
  return freshPull(
    job,
    (query) => octokit.rest.pulls.get(query as never) as unknown as Promise<{ data: PullData }>,
    { allowDraft: job.draft === true },
  );
}

const findingHeader = /^\*\*(P[0-2]|[A-Z]+)(?: · (logic|syntax|style))? · (.+)\*\*/m;
const categoryTrailer = /<!-- opengreptile:category=([a-z ]+) -->/;

/**
 * Reads the bot's finding header: `**P1 · Title**` or the legacy
 * `**CRITICAL · Title**`, plus a comment type (`**P1 · logic · Title**`) when a
 * header carries one. The renderer writes the type as a hidden trailer instead,
 * so the trailer is read too. Severity is the P-level the review used, normalized
 * so a legacy label and a current one compare equal; a marker that is neither is
 * left off rather than reported as a severity GitHub never sent. The title is
 * unescaped so it compares equal to the raw title the review stored.
 */
export function priorFindingHeader(body: string) {
  const match = findingHeader.exec(body);
  if (!match) return undefined;
  const [, marker, headerCategory, title] = match;
  const category = categoryTrailer.exec(body)?.[1] ?? headerCategory;
  return { title: unescapeGithubText(title).slice(0, 180), severity: normalizeSeverity(marker), category };
}

/** The title of a bot finding comment, which the prior-finding reconciliation keys on. */
export function priorFindingTitle(body: string) {
  return priorFindingHeader(body)?.title;
}

/**
 * GitHub's own anchor signal for a review comment, not a diff recomputation:
 * `line` is null once the anchored line is not part of the current diff, and
 * `originalLine` differs from `line` once GitHub carried the comment onto a
 * later revision. Either means the code the finding pointed at has moved or
 * gone.
 */
function anchoredLineMoved(comment: { line?: number | null; originalLine?: number | null }) {
  return comment.line == null || (comment.originalLine != null && comment.originalLine !== comment.line);
}

function bareRepositoryPath(owner: string, repo: string) {
  return join(dataDir, 'git', owner.toLowerCase(), repo.toLowerCase());
}

/**
 * The authenticated git environment for a fetch. The token travels in a config
 * entry, not in the URL, so it cannot reach a git error message or a log line.
 */
function gitAuthEnv(token: string) {
  const authorization = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    PATH: process.env.PATH,
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${authorization}`,
    GIT_CONFIG_KEY_1: 'http.followRedirects',
    GIT_CONFIG_VALUE_1: 'false',
  };
}

/** Creates the bare clone for a repository if this worker does not have one yet. */
async function bareRepository(owner: string, repo: string, signal?: AbortSignal) {
  const repoPath = bareRepositoryPath(owner, repo);
  mkdirSync(repoPath, { recursive: true, mode: 0o700 });
  if (!existsSync(join(repoPath, 'HEAD'))) await git('git', ['init', '--bare', repoPath], { signal });
  return repoPath;
}

/** Fetches objects from GitHub into the bare clone. The token is never in the remote URL. */
async function fetchObjects(
  repoPath: string, owner: string, repo: string, token: string, refs: string[], signal?: AbortSignal,
) {
  const env = gitAuthEnv(token);
  const remote = `https://github.com/${owner}/${repo}.git`;
  try {
    await git('git', ['-C', repoPath, 'fetch', '--no-tags', '--no-write-fetch-head', '--', remote, ...refs], { env, signal, timeout: 180_000 });
  } catch (error) {
    const message = redact((error as { stderr?: string }).stderr?.trim() || errorDetail(error));
    throw new WorkerError(
      'git_fetch_failed',
      true,
      `the worker could not fetch ${owner}/${repo} from GitHub: ${message}. Check the App's Contents permission and that the installation can see this repository.`,
    );
  }
  return repoPath;
}

/**
 * The default branch head of a repository, fetched into the worker's bare clone.
 * The rule tester uses it to read a repository's configuration before its first
 * review ever ran (P2-06).
 */
export async function defaultBranchHead(owner: string, repo: string, signal?: AbortSignal) {
  if (!github.success) {
    throw new WorkerError(
      'github_installation_mismatch',
      false,
      'the GitHub App settings are incomplete, so the repository configuration cannot be read; run `npm run doctor`',
    );
  }
  const { octokit, token } = await installationClient(github.data.installationId);
  try {
    const { data: repository } = await octokit.rest.repos.get({ owner, repo });
    const { data: branch } = await octokit.rest.repos.getBranch({ owner, repo, branch: repository.default_branch });
    const sha = branch.commit.sha;
    const repoPath = await bareRepository(owner, repo, signal);
    await fetchObjects(repoPath, owner, repo, token, [sha], signal);
    return { repositoryPath: repoPath, ref: sha, branch: repository.default_branch };
  } catch (error) {
    if (error instanceof WorkerError) throw error;
    throw new WorkerError(
      'github_failed',
      false,
      `the GitHub API could not read ${owner}/${repo} on the default branch: ${redact(errorDetail(error))}. Check that the App is installed on this repository and has Contents read access.`,
    );
  }
}

/** Makes commits available in the worker's bare clone, for a review requested by commit keys. */
export async function fetchCommitsIntoClone(owner: string, repo: string, shas: string[], signal?: AbortSignal): Promise<string> {
  if (!github.success) throw new WorkerError('github_installation_mismatch', false, 'the GitHub App settings are incomplete; run `npm run doctor`');
  const { token } = await installationClient(github.data.installationId);
  const repoPath = await bareRepository(owner, repo, signal);
  await fetchObjects(repoPath, owner, repo, token, shas, signal);
  return repoPath;
}

/** The bot's threads on a pull request that has closed, read once so what was left alone can be learned from. */
export async function closedPullDiscussion(job: Job): Promise<PriorDiscussion> {
  const { octokit } = await installationClient(job.installationId);
  return previousDiscussion(job, priorDiscussionClient(octokit));
}

/** A pull request's current range, for a review requested by its number; undefined when there is none. */
export async function pullRequestForReview(owner: string, repo: string, number: number) {
  if (!github.success) throw new WorkerError('github_installation_mismatch', false, 'the GitHub App settings are incomplete; run `npm run doctor`');
  const { octokit } = await installationClient(github.data.installationId);
  try {
    const { data: pull } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
    return {
      state: pull.state === 'open' ? 'open' as const : 'closed' as const,
      baseSha: pull.base.sha, headSha: pull.head.sha,
      sourceBranch: pull.head.ref, targetBranch: pull.base.ref,
    };
  } catch (error) {
    if ((error as { status?: number }).status === 404) return undefined;
    throw new WorkerError('github_failed', false, `the GitHub API could not read the pull request: ${redact(errorDetail(error))}`);
  }
}

export async function fetchRepository(job: Job, signal?: AbortSignal) {
  const { octokit, token } = await connection(job);
  const pull = await currentPull(job, octokit);
  const repoPath = await bareRepository(job.owner, job.repo, signal);
  await fetchObjects(repoPath, job.owner, job.repo, token, [pull.base.sha, job.head], signal);
  const env = gitAuthEnv(token);
  const { stdout } = await git('git', ['-C', repoPath, 'merge-base', pull.base.sha, job.head], { env, signal });
  const [checks, discussion] = await Promise.all([
    octokit.rest.checks.listForRef({ owner: job.owner, repo: job.repo, ref: job.head, per_page: 30 })
      .then(({ data }) => data.check_runs.map((check) => ({
        name: check.name.slice(0, 100), status: check.status, conclusion: check.conclusion, url: check.html_url,
      }))).catch(() => []),
    previousDiscussion(job, priorDiscussionClient(octokit)),
  ]);
  // Status toggles resolve from the base-branch policy, like the review's own rules (OUT-22, OUT-47).
  const repository = new Repository(repoPath, signal);
  const policy = new ReviewPolicy();
  await policy.load(repository, await repository.tree(pull.base.sha), reviewDefaults(job.owner, job.repo));
  return {
    repositoryPath: repoPath,
    base: stdout.trim(),
    policyRef: pull.base.sha,
    head: job.head,
    // The per-PR filters read these, from the live pull, so removing a label or
    // editing the title is visible to the next review or rerun (P2-03).
    facts: pullFacts(pull),
    checks: checks.filter((check) => check.url?.startsWith('https://github.com/')).map((check) => ({ ...check, url: check.url! })),
    ciEvidence: checks.length ? JSON.stringify(checks) : undefined,
    previousDiscussion: discussion,
    statusCheck: policy.statusCheck(),
    statusComments: policy.statusCommentsEnabled(),
  };
}

type CommentData = {
  id: number;
  body?: string | null;
  html_url?: string | null;
  created_at?: string | null;
  user?: { login?: string | null; avatar_url?: string | null } | null;
};

type ReviewData = CommentData & {
  submitted_at?: string | null;
  state?: string | null;
};

type ReviewCommentData = CommentData & {
  path?: string | null;
  line?: number | null;
  original_line?: number | null;
};

/** The GitHub API surface needed to show the PR metadata, files, checks and conversation. */
export interface MergeStatusClient {
  getPull(query: object): Promise<{ data: PullData }>;
  listCheckRuns(query: object): Promise<{ data: { check_runs: Array<{ name: string; status: string; conclusion: string | null; html_url?: string | null }> } }>;
  listFiles(query: object): Promise<{ data: Array<{ filename: string; status: string; additions: number; deletions: number }> }>;
  listComments(query: object): Promise<{ data: CommentData[] }>;
  listReviews(query: object): Promise<{ data: ReviewData[] }>;
  listReviewComments(query: object): Promise<{ data: ReviewCommentData[] }>;
}

function safeAvatarUrl(value: unknown) {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
    const host = url.hostname.toLowerCase();
    return host === 'github.com' || /^(?:[a-z0-9-]+\.)+githubusercontent\.com$/.test(host) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function commentTimestamp(value: unknown) {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

async function pullComments(client: MergeStatusClient, job: Job) {
  const [issueComments, reviews, reviewComments] = await Promise.all([
    client.listComments({ owner: job.owner, repo: job.repo, issue_number: job.number, per_page: 100 }).then(({ data }) => data).catch(() => undefined),
    client.listReviews({ ...params(job), per_page: 100 }).then(({ data }) => data).catch(() => undefined),
    client.listReviewComments({ ...params(job), per_page: 100 }).then(({ data }) => data).catch(() => undefined),
  ]);
  const fallbackUrl = `https://github.com/${encodeURIComponent(job.owner)}/${encodeURIComponent(job.repo)}/pull/${job.number}`;
  const map = (kind: PullRequestComment['kind'], item: CommentData | ReviewData | ReviewCommentData, extra: Partial<PullRequestComment> = {}): PullRequestComment => {
    const avatarUrl = safeAvatarUrl(item.user?.avatar_url);
    return {
      id: String(item.id),
      kind,
      author: item.user?.login || 'ghost',
      ...(avatarUrl ? { avatarUrl } : {}),
      body: (item.body ?? '').slice(0, 20_000),
      url: typeof item.html_url === 'string' && item.html_url.startsWith('https://github.com/') ? item.html_url : fallbackUrl,
      createdAt: commentTimestamp('submitted_at' in item ? item.submitted_at ?? item.created_at : item.created_at),
      ...extra,
    };
  };
  const items: PullRequestComment[] = [
    ...(issueComments ?? []).map((item) => map('comment', item)),
    ...(reviews ?? [])
      .filter((item) => item.body?.trim())
      .map((item) => map('review', item, item.state ? { state: item.state } : {})),
    ...(reviewComments ?? []).map((item) => {
      const line = item.line ?? item.original_line;
      return map('review_comment', item, {
        ...(item.path ? { path: item.path } : {}),
        ...(typeof line === 'number' ? { line } : {}),
      });
    }),
  ].filter((comment) => comment.body.trim()).sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return { items, unavailable: issueComments === undefined || reviews === undefined || reviewComments === undefined };
}

export async function pullMergeStatusWith(client: MergeStatusClient, job: Job) {
  const { data: pull } = await client.getPull(params(job));
  if (pull.head.sha !== job.head) throw new WorkerError('stale_revision');
  const [checks, files, comments] = await Promise.all([
    client.listCheckRuns({ owner: job.owner, repo: job.repo, ref: pull.head.sha, per_page: 50 })
      .then(({ data }) => data.check_runs.map((check) => ({
        name: check.name.slice(0, 100), status: check.status, conclusion: check.conclusion,
        url: check.html_url ?? '',
      })).filter((check) => check.url.startsWith('https://github.com/')))
      .catch(() => []),
    client.listFiles({ ...params(job), per_page: 30 })
      .then(({ data }) => data.map(({ filename, status, additions, deletions }) => ({ filename, status, additions, deletions })))
      .catch(() => undefined),
    pullComments(client, job),
  ]);
  return {
    title: pull.title,
    description: pull.body ?? '',
    author: pull.user?.login,
    authorAvatarUrl: safeAvatarUrl(pull.user?.avatar_url),
    state: pull.state,
    mergedAt: pull.merged_at ?? null,
    updatedAt: pull.updated_at ?? null,
    draft: pull.draft,
    mergeable: pull.mergeable,
    mergeState: pull.mergeable_state,
    baseBranch: pull.base.ref,
    headBranch: pull.head.ref,
    headSha: pull.head.sha,
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changed_files,
    files,
    checks,
    comments: comments.items,
    ...(comments.unavailable ? { commentsUnavailable: true } : {}),
    checkedAt: Date.now(),
  };
}

export async function pullMergeStatus(job: Job) {
  const { octokit } = await connection(job);
  return pullMergeStatusWith({
    getPull: (query) => octokit.rest.pulls.get(query as never) as unknown as Promise<{ data: PullData }>,
    listCheckRuns: (query) => Promise.resolve(octokit.rest.checks.listForRef(query as never) as unknown as Awaited<ReturnType<MergeStatusClient['listCheckRuns']>>),
    listFiles: (query) => Promise.resolve(octokit.rest.pulls.listFiles(query as never) as unknown as Awaited<ReturnType<MergeStatusClient['listFiles']>>),
    listComments: (query) => Promise.resolve(octokit.rest.issues.listComments(query as never) as unknown as Awaited<ReturnType<MergeStatusClient['listComments']>>),
    listReviews: (query) => Promise.resolve(octokit.rest.pulls.listReviews(query as never) as unknown as Awaited<ReturnType<MergeStatusClient['listReviews']>>),
    listReviewComments: (query) => Promise.resolve(octokit.rest.pulls.listReviewComments(query as never) as unknown as Awaited<ReturnType<MergeStatusClient['listReviewComments']>>),
  }, job);
}

type PullSummary = {
  title?: string;
  author?: string;
  changedFiles?: number;
  baseBranch?: string;
  lifecycle: { state: string; pullState: 'open' | 'closed' | 'merged'; headSha: string; updatedAt?: string | null; mergedAt?: string | null; draft?: boolean };
};

const pullSummaryCache = new Map<string, { expiresAt: number; value: PullSummary }>();
const pullSummaryInFlight = new Map<string, Promise<PullSummary>>();

export function invalidatePullRequestSummary(owner: string, repo: string, number: number) {
  const key = `${owner}/${repo}#${number}`.toLowerCase();
  pullSummaryCache.delete(key);
  pullSummaryInFlight.delete(key);
}

/** Verify lifecycle state from GitHub after an equal-timestamp webhook was rejected as ambiguous. */
/**
 * Whether a push rewrote history (TRIG-2): the `before` head is not an ancestor of `after`, as after a force push or a
 * rebase. GitHub's compare answers `ahead` or `identical` when `before` is an ancestor. A `before` that GitHub can no
 * longer find was dropped by a force push, so that counts as a rewrite; any other failure counts as an ordinary push.
 */
export async function isHistoryRewrite(installationId: number, owner: string, repo: string, before: string, after: string): Promise<boolean> {
  const { octokit } = await installationClient(installationId);
  try {
    const { data } = await octokit.rest.repos.compareCommitsWithBasehead({ owner, repo, basehead: `${before}...${after}` });
    return data.status !== 'ahead' && data.status !== 'identical';
  } catch (error) {
    const status = (error as { status?: number }).status;
    return status === 404 || status === 422;
  }
}

export async function currentPullLifecycle(installationId: number, owner: string, repo: string, number: number) {
  const { octokit } = await installationClient(installationId);
  const { data: pull } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
  return {
    state: pull.state,
    headSha: pull.head.sha,
    updatedAt: pull.updated_at ?? null,
    draft: pull.draft,
    mergedAt: pull.merged_at ?? null,
  };
}

export async function pullRequestSummary(job: Job, ttlMs = 60_000, forceFresh = false) {
  const key = `${job.owner}/${job.repo}#${job.number}`.toLowerCase();
  const cached = pullSummaryCache.get(key);
  if (!forceFresh && cached && cached.expiresAt > Date.now()) return cached.value;
  const existing = pullSummaryInFlight.get(key);
  if (!forceFresh && existing) return existing;
  let pending!: Promise<PullSummary>;
  pending = (async () => {
    const { octokit } = await connection(job);
    const { data: pull } = await octokit.rest.pulls.get(params(job));
    const value: PullSummary = {
      title: pull.title, author: pull.user?.login, changedFiles: pull.changed_files, baseBranch: pull.base.ref,
      lifecycle: {
        state: pull.state,
        pullState: pull.state === 'closed' ? (pull.merged_at ? 'merged' : 'closed') : 'open',
        headSha: pull.head.sha, updatedAt: pull.updated_at ?? null, mergedAt: pull.merged_at ?? null, draft: pull.draft,
      },
    };
    if (pullSummaryInFlight.get(key) === pending) pullSummaryCache.set(key, { expiresAt: Date.now() + ttlMs, value });
    return value;
  })();
  pullSummaryInFlight.set(key, pending);
  try {
    return await pending;
  } finally {
    if (pullSummaryInFlight.get(key) === pending) pullSummaryInFlight.delete(key);
  }
}

type PriorComment = PriorDiscussion['unresolved'][number];

type PriorThread = { isResolved: boolean; comments: { nodes: Array<{
  body: string; path: string; url: string; line: number | null; originalLine: number | null;
  author: { login: string; __typename: string } | null;
  reactionGroups: { content: string; users: { totalCount: number } }[];
}> } };

type PreviousFindingsData = { repository: { pullRequest: { reviewThreads: { nodes: PriorThread[] } } } };

/**
 * The one GraphQL call the prior-finding reconciliation makes. A narrow method
 * shape, like `PublishClient`, so a test can hand in a plain fake; the live
 * client is built by `priorDiscussionClient` below.
 */
export interface PriorDiscussionClient {
  graphql(query: string, parameters: object): Promise<PreviousFindingsData>;
}

function priorDiscussionClient(octokit: Octokit): PriorDiscussionClient {
  return {
    graphql: (query, parameters) => octokit.graphql<PreviousFindingsData>(query, parameters as never),
  };
}

export async function previousDiscussion(job: Job, client: PriorDiscussionClient): Promise<PriorDiscussion> {
  const bot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  // No bot login means no comment to reconcile: nothing was read, nothing failed.
  if (!bot) return { unresolved: [], feedback: [], findings: [], readFailed: false };
  try {
    const data = await client.graphql(`
      query PreviousFindings($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviewThreads(last: 50) {
              nodes {
                isResolved
                comments(first: 1) {
                  nodes {
                    body path url line originalLine
                    author { login __typename }
                    reactionGroups { content users { totalCount } }
                  }
                }
              }
            }
          }
        }
      }
    `, { owner: job.owner, repo: job.repo, number: job.number });
    const threads = data.repository.pullRequest.reviewThreads.nodes;
    const unresolved: PriorComment[] = [];
    const feedback: PriorComment[] = [];
    const findings: PriorFinding[] = [];
    for (const thread of threads) {
      const comment = thread.comments.nodes[0];
      if (!comment?.author || comment.author.__typename !== 'Bot' || comment.author.login.toLowerCase().replace(/\[bot\]$/, '') !== bot.replace(/\[bot\]$/, '')) continue;
      const header = priorFindingHeader(comment.body);
      if (!header || !comment.url.startsWith('https://github.com/')) continue;
      const count = (content: string) => comment.reactionGroups.find((group) => group.content === content)?.users.totalCount ?? 0;
      const entry = { url: comment.url, path: comment.path, title: header.title, up: count('THUMBS_UP'), down: count('THUMBS_DOWN') };
      const line = comment.originalLine ?? undefined;
      // Worker-only diagnostic (never sent to Convex): the thumbs counts a run read,
      // with the same redaction as the other diagnostics. Comments with no thumbs are silent.
      if (entry.up > 0 || entry.down > 0) {
        console.log(JSON.stringify({ url: redact(entry.url), path: redact(entry.path), title: redact(entry.title), up: entry.up, down: entry.down }));
      }
      // An unresolved thread whose anchored line moved is reported `outdated`, not
      // `open`: the flagged line is gone, so re-posting the comment would point at
      // code that no longer exists. It stays in `feedback`, and the model may still
      // raise the issue at its new location.
      if (!thread.isResolved && !anchoredLineMoved(comment)) unresolved.push(entry);
      feedback.push(entry);
      // Severity and category are only set when the body carried them; a body
      // written before those markers existed keeps them undefined rather than
      // gaining a value GitHub never sent.
      findings.push({
        url: comment.url,
        path: comment.path,
        title: header.title,
        ...(line === undefined ? {} : { line }),
        ...(header.severity ? { severity: header.severity } : {}),
        ...(header.category ? { category: header.category } : {}),
        resolved: thread.isResolved,
        lineChanged: anchoredLineMoved(comment),
      });
    }
    return { unresolved, feedback, findings, readFailed: false };
  } catch (error) {
    // Best effort, but a permission error or a bot-login typo disables prior
    // finding reconciliation; say so once per review instead of silently.
    console.warn(
      `The prior findings of ${job.owner}/${job.repo}#${job.number} could not be read from GitHub (${redact(errorDetail(error))}). ` +
      'Check GITHUB_BOT_LOGIN (it must match the App\'s bot login exactly) and that the App can read pull requests.',
    );
    return { unresolved: [], feedback: [], findings: [], readFailed: true };
  }
}

/** The pull-request facts the per-PR filters and the draft opt-in read (P2-03, P2-04). */
function pullFacts(pull: PullData) {
  return {
    labels: (pull.labels ?? [])
      .map((label) => label.name)
      .filter((name): name is string => typeof name === 'string')
      .slice(0, 50)
      .map((name) => name.slice(0, 100)),
    author: pull.user?.login?.slice(0, 100),
    baseBranch: pull.base.ref?.slice(0, 200),
    title: pull.title?.slice(0, 300),
    // GitHub's own body limit: keyword filters must see the whole description.
    description: (pull.body ?? '').slice(0, 65_536),
    ...(typeof pull.draft === 'boolean' ? { draft: pull.draft } : {}),
  };
}

function admitsAnchor(patch: string, side: 'LEFT' | 'RIGHT', line: number) {
  let left = 0;
  let right = 0;
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) {
      left = Number(hunk[1]);
      right = Number(hunk[2]);
      continue;
    }
    if (row.startsWith('-') && side === 'LEFT' && left === line) return true;
    if (row.startsWith('+') && side === 'RIGHT' && right === line) return true;
    if (row.startsWith(' ') || row.startsWith('-')) left++;
    if (row.startsWith(' ') || row.startsWith('+')) right++;
  }
  return false;
}

type FilePages = (query: object) => AsyncIterable<{ data: Array<{ filename: string; patch?: string }> }>;

export interface CheckRunRecord {
  id: number;
  name: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
}

/** The Checks API surface a review status check needs (P2-02). */
export interface CheckClient {
  listCheckRuns(query: object): Promise<{ data: { check_runs: CheckRunRecord[] } }>;
  createCheckRun(query: object): Promise<{ data: { id: number } }>;
  updateCheckRun(query: object): Promise<{ data: { id: number } }>;
}

/** A client shape that a stubbed Octokit can satisfy in tests. */
export interface PublishClient {
  checks?: CheckClient;
  listReviews(query: object): Promise<Array<{ id: number; body?: string | null; user?: { login?: string } | null }>>;
  listFiles(query: object): AsyncIterable<{ data: Array<{ filename: string; patch?: string }> }>;
  getPull(query: object): Promise<{ data: PullData }>;
  createReview(query: object): Promise<{ data: { id: number } }>;
  updatePull(query: object): Promise<{ data: unknown }>;
}

function publishClient(octokit: Octokit): PublishClient {
  return {
    checks: {
      listCheckRuns: (query) => octokit.rest.checks.listForRef(query as never) as unknown as ReturnType<CheckClient['listCheckRuns']>,
      createCheckRun: (query) => octokit.rest.checks.create(query as never),
      updateCheckRun: (query) => octokit.rest.checks.update(query as never),
    },
    listReviews: (query) => octokit.paginate(octokit.rest.pulls.listReviews, query as never) as unknown as Promise<Array<{ id: number; body?: string | null; user?: { login?: string } | null }>>,
    listFiles: (query) => octokit.paginate.iterator(octokit.rest.pulls.listFiles, query as never),
    getPull: (query) => octokit.rest.pulls.get(query as never) as unknown as Promise<{ data: PullData }>,
    createReview: (query) => octokit.rest.pulls.createReview(query as never),
    updatePull: (query) => octokit.rest.pulls.update(query as never),
  };
}

async function githubAnchors(pages: FilePages, job: Job, result: StoredReview) {
  if (!result.findings.length) return { result, patches: new Map<string, string>() };
  const needed = new Set(result.findings.map(({ path }) => path));
  const files = new Map<string, string>();
  for await (const page of pages({ ...params(job), per_page: 100 })) {
    for (const file of page.data) {
      if (needed.delete(file.filename) && file.patch) files.set(file.filename, file.patch);
    }
    if (!needed.size) break;
  }
  const findings: StoredReview['findings'] = [];
  const outsideDiff = [...result.outsideDiff];
  for (const finding of result.findings) {
    if (admitsAnchor(files.get(finding.path) ?? '', finding.side, finding.line)) {
      findings.push(finding);
    } else {
      const { side, ...unanchored } = finding;
      outsideDiff.push(unanchored);
    }
  }
  return { result: { ...result, findings, outsideDiff }, patches: files };
}

export async function publishReview(job: Job, result: StoredReview, beforePost: () => Promise<void>, options: { statusCheck?: boolean } = {}) {
  const { octokit } = await connection(job);
  return publishReviewWith(publishClient(octokit), job, result, beforePost, options);
}

/**
 * The review status check (P2-02).
 *
 * One check run per head commit, always named the same, so GitHub shows a
 * decision next to the pull request instead of only a comment. The conclusion
 * follows the verdict: success for a clean review, failure for findings, and
 * neutral for a review that could not cover everything. A rerun updates the run
 * it already has instead of opening a second one, and a newer head closes the
 * older revision's run as superseded.
 *
 * The output carries the count and the highest P-level only: a check run is
 * visible to anyone who can read the pull request, and no path, title or source
 * line may reach it.
 */
export const reviewCheckName = 'OpenGreptile';

export interface ReviewCheckFacts {
  conclusion: 'success' | 'neutral' | 'failure';
  title: string;
  summary: string;
}

/** What a check run reads: the verdict, its findings, and the confidence score when the review has one. */
export type ReviewCheckInput = Pick<StoredReview, 'verdict' | 'findings' | 'outsideDiff'> & Partial<Pick<StoredReview, 'confidence' | 'summarySettings'>>;

export function reviewCheckFacts(review: ReviewCheckInput): ReviewCheckFacts {
  const all = [...review.findings, ...review.outsideDiff];
  const highest = [...all].sort((a, b) => severityRank[a.severity] - severityRank[b.severity])[0]?.severity;
  // A clean or incomplete verdict still fails when the repository requires a higher confidence score (OUT-37).
  const required = review.summarySettings?.requiredConfidenceScore ?? 0;
  if ((review.verdict === 'clean' || review.verdict === 'incomplete') && review.confidence !== undefined && review.confidence < required) {
    return {
      conclusion: 'failure',
      title: `OpenGreptile: confidence ${review.confidence}/5 is below the required ${required}/5`,
      summary: review.verdict === 'clean'
        ? 'No actionable regressions were found, but this repository requires a higher confidence score to pass.'
        : 'Not every changed file could be reviewed, and this repository requires a higher confidence score to pass.',
    };
  }
  if (review.verdict === 'clean') {
    return {
      conclusion: 'success',
      title: 'OpenGreptile: no actionable findings',
      summary: `This revision was reviewed and no actionable regressions were found.${review.confidence === undefined ? '' : ` Confidence ${review.confidence}/5: ${scoreVerdict(review.confidence)}.`}`,
    };
  }
  if (review.verdict === 'incomplete') {
    return {
      conclusion: 'neutral',
      title: 'OpenGreptile: review incomplete',
      summary: 'Not every changed file could be reviewed, so this check neither passes nor fails the revision.',
    };
  }
  const count = all.length;
  // A review whose only findings were already reported as unresolved threads has
  // no new finding to count, but it must not claim a clean result either.
  if (count === 0) {
    return {
      conclusion: 'failure',
      title: 'OpenGreptile: earlier findings are still unresolved',
      summary: 'This revision has unresolved findings from an earlier review. See the review comments and the dashboard.',
    };
  }
  return {
    conclusion: 'failure',
    title: `OpenGreptile: ${count} finding${count === 1 ? '' : 's'} to review`,
    summary: `${count} finding${count === 1 ? '' : 's'} ${count === 1 ? 'needs' : 'need'} attention before merge${highest ? ` (highest severity ${highest})` : ''}. The details are in the review comments and on the dashboard.`,
  };
}

function checkTarget(job: Job) {
  return { owner: job.owner, repo: job.repo };
}

async function existingReviewCheck(client: CheckClient, job: Job) {
  const { data } = await client.listCheckRuns({ ...checkTarget(job), ref: job.head, filter: 'all', per_page: 100 });
  // GitHub lists newest first; taking the highest id keeps a second run created
  // by GitHub's own "re-run" button from being left stale forever.
  return data.check_runs
    .filter((run) => run.name === reviewCheckName && run.head_sha === job.head)
    .sort((a, b) => b.id - a.id)[0];
}

/** Creates the head's check run, or updates the one it already has. */
export async function upsertReviewCheck(
  client: CheckClient,
  job: Job,
  review: ReviewCheckInput,
) {
  const facts = reviewCheckFacts(review);
  const details = process.env.PUBLIC_URL
    ? `${process.env.PUBLIC_URL.replace(/\/+$/, '')}/?review=${encodeURIComponent(job.id)}&tab=review`
    : undefined;
  const existing = await existingReviewCheck(client, job);
  if (existing) {
    await client.updateCheckRun({
      ...checkTarget(job), check_run_id: existing.id, status: 'completed', conclusion: facts.conclusion,
      output: { title: facts.title, summary: facts.summary },
      ...(details ? { details_url: details } : {}),
    });
    return { id: existing.id, created: false };
  }
  const { data } = await client.createCheckRun({
    ...checkTarget(job), name: reviewCheckName, head_sha: job.head, status: 'completed',
    conclusion: facts.conclusion, output: { title: facts.title, summary: facts.summary },
    ...(details ? { details_url: details } : {}),
  });
  return { id: data.id, created: true };
}

/** Closes the older revision's check run when a newer head has arrived. */
export async function supersedeReviewCheck(client: CheckClient, job: Job) {
  const existing = await existingReviewCheck(client, job);
  if (!existing) return false;
  await client.updateCheckRun({
    ...checkTarget(job), check_run_id: existing.id, status: 'completed', conclusion: 'neutral',
    output: {
      title: 'OpenGreptile: superseded',
      summary: 'A newer commit replaced this revision, so its review result no longer applies.',
    },
  });
  return true;
}

/** Live-mode wrapper: a check-run failure must never fail the review itself. */
export async function reportReviewCheck(job: Job, review: ReviewCheckInput) {
  try {
    const { octokit } = await connection(job);
    const { checks } = publishClient(octokit);
    return checks ? await upsertReviewCheck(checks, job, review) : undefined;
  } catch (error) {
    // A missing checks:write permission lands here. The review itself must not fail.
    console.warn(
      `The review check run for ${job.owner}/${job.repo}#${job.number} could not be updated ` +
      `(${redact(errorDetail(error))}). Checks read/write is optional; the review still posts.`,
    );
    return undefined;
  }
}

/** Live-mode wrapper used when a stale job finds that a newer head has arrived. */
export async function supersedeReviewCheckFor(job: Job) {
  try {
    const { octokit } = await connection(job);
    const { checks } = publishClient(octokit);
    return checks ? await supersedeReviewCheck(checks, job) : false;
  } catch (error) {
    console.warn(
      `The superseded review check for ${job.owner}/${job.repo}#${job.number} could not be updated ` +
      `(${redact(errorDetail(error))}).`,
    );
    return false;
  }
}

/** An issue comment as the skip path reads it. */
export type IssueCommentRecord = { id: number; body?: string | null; user?: { login?: string } | null };

/** The issue-comment calls a skip comment needs, injectable so a fake client can drive it. */
export interface SkipCommentClient {
  listComments(query: object): Promise<IssueCommentRecord[]>;
  createComment(query: object): Promise<unknown>;
  updateComment(query: object): Promise<unknown>;
}

function skipCommentClient(octokit: Octokit): SkipCommentClient {
  return {
    listComments: (query) => octokit.paginate(octokit.rest.issues.listComments, query as never) as unknown as Promise<IssueCommentRecord[]>,
    createComment: (query) => octokit.rest.issues.createComment(query as never),
    updateComment: (query) => octokit.rest.issues.updateComment(query as never),
  };
}

/** Hidden prefix of the one skip comment OpenGreptile keeps per pull request. */
const skipCommentPrefix = '<!-- open-greptile-skip';

/**
 * Posts a status comment for a skipped or filtered review, at most once per head.
 * The comment carries a hidden marker naming the head. A bot comment already on the
 * pull request is updated in place for a new head, so the thread keeps one status
 * comment. Returns whether it wrote anything. `enabled: false` makes no API call.
 */
export async function postSkipCommentWith(
  client: SkipCommentClient,
  job: Job,
  reason: string,
  options: { enabled?: boolean } = {},
) {
  if (options.enabled === false) return false;
  const issue = { owner: job.owner, repo: job.repo, issue_number: job.number };
  const expectedBot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  const marker = `${skipCommentPrefix}:${job.head} -->`;
  const body = `${marker}\nOpenGreptile skipped this review: ${reason}.`;
  const ours = (await client.listComments({ ...issue, per_page: 100 })).filter((comment) =>
    comment.body?.includes(skipCommentPrefix) === true &&
    (!expectedBot || comment.user?.login?.toLowerCase() === expectedBot));
  if (ours.some((comment) => comment.body?.includes(marker))) return false;
  const existing = ours.at(-1);
  if (existing) {
    await client.updateComment({ owner: job.owner, repo: job.repo, comment_id: existing.id, body });
  } else {
    await client.createComment({ ...issue, body });
  }
  return true;
}

/** Live-mode wrapper: a status comment on a skipped or filtered pull request. Optional; never fails the job. */
export async function postSkipComment(job: Job, reason: string) {
  try {
    const { octokit } = await connection(job);
    await postSkipCommentWith(skipCommentClient(octokit), job, reason);
  } catch (error) {
    console.warn(
      `The skip comment on ${job.owner}/${job.repo}#${job.number} could not be posted ` +
      `(${redact(errorDetail(error))}). Status comments are optional; the job is unaffected.`,
    );
  }
}

/** Hidden prefix of the answer to a question asked by mention; one answer per asking comment. */
const questionAnswerPrefix = '<!-- open-greptile-answer';

/** Posts a chat answer as a PR comment, at most once per asking comment (a redelivery finds the first). */
export async function postQuestionAnswerWith(
  client: Pick<SkipCommentClient, 'listComments' | 'createComment'>,
  target: { owner: string; repo: string; number: number; commentId: number },
  answer: string,
) {
  const issue = { owner: target.owner, repo: target.repo, issue_number: target.number };
  const marker = `${questionAnswerPrefix}:${target.commentId} -->`;
  const expectedBot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  const existing = await client.listComments({ ...issue, per_page: 100 });
  // A participant can quote the marker, so only the bot's own comment counts as the answer.
  const answered = existing.some((comment) => comment.body?.includes(marker) &&
    (!expectedBot || comment.user?.login?.toLowerCase() === expectedBot));
  if (answered) return false;
  await client.createComment({ ...issue, body: `${marker}\n\n${githubText(answer)}` });
  return true;
}

/** Live-mode poster for a question answer; the caller owns error handling. */
export async function postQuestionAnswer(
  target: { installationId: number; owner: string; repo: string; number: number; commentId: number },
  answer: string,
) {
  const { octokit } = await installationClient(target.installationId);
  return postQuestionAnswerWith(skipCommentClient(octokit), target, answer);
}

/**
 * Settles the bot's approval for an automatic run (APPR-6, APPR-8). The decision uses the
 * loaded regular review filter. A run with no review (a skip) passes no policy, so the
 * decision withholds and dismisses any earlier bot approval. A GitHub failure only logs:
 * the review stands.
 */
export async function autoApproveReview(
  job: Job,
  review: AutoApprovalInput['review'] | undefined,
  policy: AutoApprovalInput['policy'],
  reviewFilter: AutoApprovalInput['reviewFilter'],
  options: { failedRun?: boolean } = {},
) {
  try {
    const { octokit } = await connection(job);
    const client: AutoApproveClient = {
      getPull: async (query) => await octokit.rest.pulls.get(query) as unknown as PullResponse,
      listReviews: async (query) => await octokit.paginate(octokit.rest.pulls.listReviews, { ...query, per_page: 100 }) as ReviewRecord[],
      createReview: (query) => octokit.rest.pulls.createReview(query),
      dismissReview: (query) => octokit.rest.pulls.dismissReview(query),
      listFiles: async (query) => await octokit.paginate(octokit.rest.pulls.listFiles, { ...query, per_page: 100 }),
    };
    const pull = await readPull(client, job, policy);
    // Without a review the decision withholds on `disabled` before it reads this placeholder.
    const decision = review
      ? decideAutoApproval({ policy, review, reviewedHead: job.head, pull, reviewFilter })
      : decideAutoApproval({ policy: undefined, review: noReview, reviewedHead: job.head, pull, reviewFilter });
    await applyAutoApproval(client, job, decision, options);
  } catch (error) {
    console.warn(`Auto-approval for ${job.owner}/${job.repo}#${job.number} failed; the review is unaffected: ${redact(errorDetail(error))}`);
  }
}

const noReview = { verdict: 'incomplete', findings: [], outsideDiff: [] } as unknown as AutoApprovalInput['review'];

/** Reactions mark a review's progress on the PR. They are optional: a failure only logs and never changes the review. */
export async function reactToPull(job: Job, content: 'eyes' | '+1' | 'confused') {
  try {
    const { octokit } = await connection(job);
    await octokit.rest.reactions.createForIssue({ owner: job.owner, repo: job.repo, issue_number: job.number, content });
  } catch (error) {
    console.warn(
      `The ${content} reaction on ${job.owner}/${job.repo}#${job.number} could not be posted ` +
      `(${redact(errorDetail(error))}). Reactions are optional; the review is unaffected.`,
    );
  }
}

/**
 * Updates the PR description block for a clean automatic review, which posts no
 * inline review. Without this, a description summary would keep the findings of
 * the last failing review after they are fixed.
 */
async function syncDescription(
  client: PublishClient,
  job: Job,
  result: StoredReview,
  beforePost?: () => Promise<void>,
) {
  const settings = result.summarySettings ?? defaultSummarySettings();
  if (settings.target === 'review') return false;
  const badgeUrl = settings.badge
    ? publicBadgeUrl(process.env.PUBLIC_URL, job.owner, job.repo, job.number)
    : undefined;
  const block = renderDescriptionBlock(result, { settings, badgeUrl });
  const pull = await freshPull(job, (query) => client.getPull(query), { allowDraft: job.draft === true });
  const next = mergeDescription(pull.body, block);
  if (next === pull.body) return false;
  await beforePost?.();
  await client.updatePull({ ...params(job), body: next });
  return true;
}

export async function syncSummaryDescriptionWith(
  client: PublishClient,
  job: Job,
  result: StoredReview,
  beforePost?: () => Promise<void>,
) {
  return syncDescription(client, job, result, beforePost);
}

export async function syncSummaryDescription(job: Job, result: StoredReview, beforePost?: () => Promise<void>) {
  const { octokit } = await connection(job);
  return syncDescription(publishClient(octokit), job, result, beforePost);
}

/**
 * The publish path with an injectable client, so a stub can assert the exact
 * review and description payloads (P1-06, P1-09).
 */
export async function publishReviewWith(
  client: PublishClient,
  job: Job,
  result: StoredReview,
  beforePost: () => Promise<void>,
  options: { statusCheck?: boolean } = {},
) {
  const key = `${job.installationId}/${job.owner}/${job.repo}/${job.number}/${job.head}`.toLowerCase();
  const marker = `<!-- open-greptile:${job.head} -->`;
  const settings: SummarySettings = result.summarySettings ?? defaultSummarySettings();
  const badgeUrl = settings.badge
    ? publicBadgeUrl(process.env.PUBLIC_URL, job.owner, job.repo, job.number)
    : undefined;
  let body = renderSummary(result, { marker, settings, badgeUrl });
  // The table reflects where findings landed after anchoring, so the description
  // is regenerated from the anchored result before it is written.
  let syncTarget = result;
  const sync = () => syncDescription(client, job, syncTarget, beforePost);
  /** Publishing also reports the verdict as a check run, whatever path publishes (P2-02). */
  const reportCheck = async () => {
    if (!client.checks || options.statusCheck === false) return;
    try {
      await upsertReviewCheck(client.checks, job, syncTarget);
    } catch {
      console.warn(`The review check run for ${job.owner}/${job.repo}#${job.number} could not be updated.`);
    }
  };

  const saved = publication(key);
  if (typeof saved?.review_id === 'number') {
    if (settings.target !== 'review') await sync();
    await reportCheck();
    return saved.review_id;
  }
  const priorReviews = await client.listReviews({ ...params(job), per_page: 100 });
  const expectedBot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  const previous = expectedBot && priorReviews.find((review) => review.user?.login?.toLowerCase() === expectedBot && review.body?.startsWith(marker));
  if (previous) {
    recordPublication(key, previous.id);
    if (settings.target !== 'review') await sync();
    await reportCheck();
    return previous.id;
  }
  await freshPull(job, (query) => client.getPull(query), { allowDraft: job.draft === true });
  const anchored = await githubAnchors((query) => client.listFiles(query), job, result);
  body = renderSummary(anchored.result, { marker, settings, badgeUrl });
  syncTarget = anchored.result;
  await freshPull(job, (query) => client.getPull(query), { allowDraft: job.draft === true });
  // Sync the description before reserving the review. Its block is idempotent,
  // and a failed GET or PATCH must not strand a publication reservation that
  // would then block every retry for this head.
  if (settings.target !== 'review') await sync();
  await beforePost();
  if (!beginPublication(key)) throw new WorkerError('publication_uncertain');
  try {
    const reviewBody = settings.target === 'description'
      ? [marker, `The review summary is in the [pull request description](https://github.com/${job.owner}/${job.repo}/pull/${job.number}).`].join('\n\n')
      : body;
    const { data } = await client.createReview({
      ...params(job), commit_id: job.head, event: 'COMMENT', body: reviewBody,
      // `updateSummaryOnly` publishes the summary without inline comments (OUT-25).
      comments: settings.updateSummaryOnly ? [] : anchored.result.findings.map((finding) => ({
        path: finding.path, line: finding.line, side: finding.side,
        body: renderFindingComment(finding, anchored.patches.get(finding.path), settings.commentHeader, { fixWithAI: settings.fixWithAI }),
      })),
    });
    recordPublication(key, data.id);
    syncTarget = anchored.result;
    await reportCheck();
    return data.id;
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status && [401, 403, 404, 422, 429].includes(status)) {
      cancelPublication(key);
      throw new WorkerError('github_publish_rejected', status === 429);
    }
    throw new WorkerError('publication_uncertain', true);
  }
}

/** The chat permission the repository configured (UI-7): OWNER, MEMBER and COLLABORATOR unless its policy says otherwise. */
export async function answerThread(
  job: Job,
  provider: Provider,
  signal: AbortSignal,
  beforePost: () => Promise<void>,
  chatAllowed: (association: string) => boolean = (association) => ['OWNER', 'MEMBER', 'COLLABORATOR'].includes(association),
) {
  const { octokit } = await connection(job);
  const bot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  if (!bot || !job.commentId || !job.parentCommentId) return;
  const pull = await currentPull(job, octokit);
  const ownerAndRepo = { owner: job.owner, repo: job.repo };
  const [child, parent] = await Promise.all([
    octokit.rest.pulls.getReviewComment({ ...ownerAndRepo, comment_id: job.commentId }).then(({ data }) => data),
    octokit.rest.pulls.getReviewComment({ ...ownerAndRepo, comment_id: job.parentCommentId }).then(({ data }) => data),
  ]);
  const login = bot.replace(/\[bot\]$/, '');
  const mention = new RegExp('(?:^|[^a-z0-9_-])@' + login.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?:\\[bot\\])?(?![a-z0-9_-])', 'i');
  if (child.pull_request_url !== pull.url || parent.pull_request_url !== pull.url ||
      child.in_reply_to_id !== parent.id || parent.user?.login.toLowerCase() !== bot ||
      !chatAllowed(child.author_association) || !mention.test(child.body)) return;

  const key = `comment/${job.installationId}/${job.commentId}`;
  if (typeof publication(key)?.review_id === 'number') return;
  const marker = `<!-- open-greptile-reply:${job.commentId} -->`;
  const previous = (await octokit.paginate(octokit.rest.pulls.listReviewComments, { ...params(job), per_page: 100 }))
    .find((item) => item.user?.login.toLowerCase() === bot && item.body.startsWith(marker));
  if (previous) {
    recordPublication(key, previous.id);
    return;
  }
  const answer = await answerReviewQuestion(provider, {
    question: child.body, comment: parent.body, context: parent.diff_hunk, signal,
  });
  await currentPull(job, octokit);
  await beforePost();
  if (!beginPublication(key)) throw new WorkerError('publication_uncertain');
  try {
    const { data } = await octokit.rest.pulls.createReplyForReviewComment({
      ...params(job), comment_id: parent.id, body: marker + '\n\n' + githubText(answer),
    });
    recordPublication(key, data.id);
  } catch (error) {
    const status = (error as { status?: number }).status;
    if (status && [401, 403, 404, 422, 429].includes(status)) {
      cancelPublication(key);
      throw new WorkerError('github_publish_rejected', status === 429);
    }
    throw new WorkerError('publication_uncertain', true);
  }
}

/**
 * True when Convex refused a rerun outright (409, or another 4xx), so the automatic trigger can go back.
 * A timeout or 5xx leaves it unknown: the job may already be queued as the rerun.
 */
export function rerunRejected(error: unknown): boolean {
  return error instanceof WorkerError && (error.code === 'job_changed' || (error.code === 'convex_request_failed' && !error.retry));
}

/**
 * True when a rerun that ended without an answer (a timeout, a lost response) provably queued nothing: the job read back has the
 * status and generation it had before. Any read failure counts as unknown, so the trigger stays taken.
 */
export async function rerunNotApplied(
  before: { id: string; status: string; generation: number },
  jobs: () => Promise<Array<{ id: string; status: string; generation: number }>>,
): Promise<boolean> {
  try {
    const now = (await jobs()).find((item) => item.id === before.id);
    return now !== undefined && now.status === before.status && now.generation === before.generation;
  } catch {
    return false;
  }
}

/** One commit on a pull request, with every path it touched (a rename contributes both names). Read-only. */
export interface CommitFiles {
  sha: string;
  /** The author date: a rebase rewrites the committer date of every commit, which would look like a fix. */
  authoredAt: number;
  files: string[];
}

/**
 * True when a file's content differs between two commits, so a fix amended into the reviewed commit is seen (its author date
 * does not move) while a rebase that leaves the file alone is not. `read` returns the file's blob id at a commit, or null when absent.
 * A failed read rejects: the answer is unknown, and a caller that keeps earlier states on failure relies on that.
 */
export async function fileChangedBetween(read: (ref: string) => Promise<string | null>, from: string, to: string): Promise<boolean> {
  if (from === to) return false;
  const [before, after] = await Promise.all([read(from), read(to)]);
  return before !== null && before !== after;
}

/** Whether `path` differs between the commit a finding was reviewed at and the pull request's head. Read-only. Rejects when GitHub cannot be read. */
export async function fileChangedSince(job: Job, path: string, reviewedSha: string): Promise<boolean> {
  const head = job.pullHead ?? job.head;
  if (reviewedSha === head) return false;
  const { octokit } = await connection(job);
  const read = async (ref: string) => {
    try {
      const { data } = await octokit.rest.repos.getContent({ owner: job.owner, repo: job.repo, path, ref });
      return Array.isArray(data) ? null : data.sha;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return null;
      throw error;
    }
  };
  return fileChangedBetween(read, reviewedSha, head);
}

/** The commits on a pull request made after `sinceMs`, each with the files it modified. Read-only: nothing is written to GitHub. */
export async function pullRequestCommitFiles(job: Job, sinceMs: number): Promise<CommitFiles[]> {
  const { octokit } = await connection(job);
  const commits = await octokit.paginate(octokit.rest.pulls.listCommits, { ...params(job), per_page: 100 });
  const later = commits.filter((commit) => {
    const authoredAt = Date.parse(commit.commit.author?.date ?? '');
    return Number.isFinite(authoredAt) && authoredAt > sinceMs;
  });
  const result: CommitFiles[] = [];
  for (const commit of later) {
    const { data } = await octokit.rest.repos.getCommit({ owner: job.owner, repo: job.repo, ref: commit.sha });
    const files = (data.files ?? []).flatMap((file) => (file.previous_filename ? [file.filename, file.previous_filename] : [file.filename]));
    result.push({ sha: commit.sha, authoredAt: Date.parse(commit.commit.author?.date ?? ''), files });
  }
  return result;
}

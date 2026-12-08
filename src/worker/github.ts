import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { Octokit } from '@octokit/rest';
import { createAppAuth } from '@octokit/auth-app';
import { dataDir, github } from './config.ts';
import { beginPublication, cancelPublication, publication, recordPublication } from './store.ts';
import type { Job, StoredReview } from './types.ts';
import { answerReviewQuestion, type Provider } from '../review/index.ts';

const git = promisify(execFile);
const fullSha = /^[a-f0-9]{40}$/i;

export class WorkerError extends Error {
  code: string;
  retry: boolean;
  constructor(code: string, retry = false) {
    super(code);
    this.code = code;
    this.retry = retry;
  }
}

function connection(job: Job) {
  if (!/^[\w-]+$/.test(job.owner) || !/^[\w.-]+$/.test(job.repo) || ['.', '..'].includes(job.repo) || !fullSha.test(job.head)) {
    throw new WorkerError('invalid_repository');
  }
  return installationClient(job.installationId);
}

async function installationClient(installationId: number) {
  if (!github.success || installationId !== github.data.installationId) throw new WorkerError('github_installation_mismatch');
  const auth = createAppAuth({
    appId: github.data.appId,
    privateKey: readFileSync(github.data.privateKeyFile, 'utf8'),
    installationId: github.data.installationId,
  });
  return auth({ type: 'installation' }).then(({ token }) => ({ token, octokit: new Octokit({ auth: token }) }));
}

let installedCache: { expiresAt: number; entries: Array<{ owner: string; repo: string }> } | undefined;

export async function installedRepositories() {
  if (!github.success) return [];
  if (installedCache && installedCache.expiresAt > Date.now()) return installedCache.entries;
  const { octokit } = await installationClient(github.data.installationId);
  const records = await octokit.paginate(octokit.rest.apps.listReposAccessibleToInstallation, { per_page: 100 });
  const entries = records.map((repo) => ({ owner: repo.owner.login, repo: repo.name }));
  installedCache = { entries, expiresAt: Date.now() + 60_000 };
  return entries;
}

function params(job: Job) {
  return { owner: job.owner, repo: job.repo, pull_number: job.number };
}

async function currentPull(job: Job, octokit: Octokit) {
  const { data } = await octokit.rest.pulls.get(params(job));
  if (data.head.sha !== job.head || data.state !== 'open' || data.draft) throw new WorkerError('stale_revision');
  return data;
}

export async function fetchRepository(job: Job, signal?: AbortSignal) {
  const { octokit, token } = await connection(job);
  const pull = await currentPull(job, octokit);
  const repoPath = join(dataDir, 'git', job.owner.toLowerCase(), job.repo.toLowerCase());
  mkdirSync(repoPath, { recursive: true, mode: 0o700 });
  if (!existsSync(join(repoPath, 'HEAD'))) await git('git', ['init', '--bare', repoPath], { signal });
  const authorization = Buffer.from(`x-access-token:${token}`).toString('base64');
  const env = {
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
  const remote = `https://github.com/${job.owner}/${job.repo}.git`;
  try {
    await git('git', ['-C', repoPath, 'fetch', '--no-tags', '--no-write-fetch-head', '--', remote, pull.base.sha, job.head], { env, signal, timeout: 180_000 });
  } catch {
    throw new WorkerError('git_fetch_failed', true);
  }
  const { stdout } = await git('git', ['-C', repoPath, 'merge-base', pull.base.sha, job.head], { env, signal });
  const [checks, discussion] = await Promise.all([
    octokit.rest.checks.listForRef({ owner: job.owner, repo: job.repo, ref: job.head, per_page: 30 })
      .then(({ data }) => data.check_runs.map((check) => ({
        name: check.name.slice(0, 100), status: check.status, conclusion: check.conclusion, url: check.html_url,
      }))).catch(() => []),
    previousDiscussion(job, octokit),
  ]);
  return {
    repositoryPath: repoPath,
    base: stdout.trim(),
    policyRef: pull.base.sha,
    head: job.head,
    checks: checks.filter((check) => check.url?.startsWith('https://github.com/')).map((check) => ({ ...check, url: check.url! })),
    ciEvidence: checks.length ? JSON.stringify(checks) : undefined,
    previousDiscussion: discussion,
  };
}

export async function pullMergeStatus(job: Job) {
  const { octokit } = await connection(job);
  const { data: pull } = await octokit.rest.pulls.get(params(job));
  if (pull.head.sha !== job.head) throw new WorkerError('stale_revision');
  const checks = await octokit.rest.checks.listForRef({ owner: job.owner, repo: job.repo, ref: pull.head.sha, per_page: 50 })
    .then(({ data }) => data.check_runs.map((check) => ({
      name: check.name.slice(0, 100), status: check.status, conclusion: check.conclusion,
      url: check.html_url ?? '',
    })).filter((check) => check.url.startsWith('https://github.com/')))
    .catch(() => []);
  return {
    title: pull.title,
    author: pull.user?.login,
    state: pull.state,
    draft: pull.draft,
    mergeable: pull.mergeable,
    mergeState: pull.mergeable_state,
    baseBranch: pull.base.ref,
    headBranch: pull.head.ref,
    headSha: pull.head.sha,
    additions: pull.additions,
    deletions: pull.deletions,
    changedFiles: pull.changed_files,
    checks,
    checkedAt: Date.now(),
  };
}

const pullSummaryCache = new Map<string, { expiresAt: number; value: Pick<Job, 'title' | 'author' | 'changedFiles' | 'baseBranch'> }>();

export async function pullRequestSummary(job: Job, ttlMs = 60_000) {
  const key = `${job.owner}/${job.repo}#${job.number}:${job.head}`.toLowerCase();
  const cached = pullSummaryCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.value;
  const { octokit } = await connection(job);
  const { data: pull } = await octokit.rest.pulls.get(params(job));
  const value = { title: pull.title, author: pull.user?.login, changedFiles: pull.changed_files, baseBranch: pull.base.ref };
  pullSummaryCache.set(key, { expiresAt: Date.now() + ttlMs, value });
  return value;
}

type PriorComment = { url: string; title: string; path: string; down: number; up: number };

async function previousDiscussion(job: Job, octokit: Octokit) {
  const bot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  if (!bot) return { unresolved: [] as PriorComment[], feedback: [] as PriorComment[] };
  try {
    type Thread = { isResolved: boolean; comments: { nodes: {
      body: string; path: string; url: string; author: { login: string; __typename: string } | null;
      reactionGroups: { content: string; users: { totalCount: number } }[];
    }[] } };
    const { repository } = await octokit.graphql<{ repository: { pullRequest: { reviewThreads: { nodes: Thread[] } } } }>(`
      query PreviousFindings($owner: String!, $repo: String!, $number: Int!) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            reviewThreads(last: 50) {
              nodes {
                isResolved
                comments(first: 1) {
                  nodes { body path url author { login __typename } reactionGroups { content users { totalCount } } }
                }
              }
            }
          }
        }
      }
    `, { owner: job.owner, repo: job.repo, number: job.number });
    const unresolved: PriorComment[] = [];
    const feedback: PriorComment[] = [];
    for (const thread of repository.pullRequest.reviewThreads.nodes) {
      const comment = thread.comments.nodes[0];
      if (!comment?.author || comment.author.__typename !== 'Bot' || comment.author.login.toLowerCase().replace(/\[bot\]$/, '') !== bot.replace(/\[bot\]$/, '')) continue;
      const title = /^\*\*[A-Z]+ · (.+)\*\*/.exec(comment.body)?.[1]?.slice(0, 180);
      if (!title || !comment.url.startsWith('https://github.com/')) continue;
      const count = (content: string) => comment.reactionGroups.find((group) => group.content === content)?.users.totalCount ?? 0;
      const entry = { url: comment.url, path: comment.path, title, up: count('THUMBS_UP'), down: count('THUMBS_DOWN') };
      if (!thread.isResolved) unresolved.push(entry);
      feedback.push(entry);
    }
    return { unresolved, feedback };
  } catch {
    return { unresolved: [], feedback: [] };
  }
}

function githubText(text: string) {
  return text.replace(/[\\`*_{}\[\]<>~|]/g, '\\$&').replaceAll('@', '@\u200b');
}

function renderMarkdown(result: StoredReview, marker: string) {
  const labels = { clean: 'No actionable findings', findings: 'Review findings', incomplete: 'Review incomplete' };
  const lines = [marker, `### ${labels[result.verdict]}`, githubText(result.summary), `Files reviewed: ${result.filesReviewed} · Confidence: ${result.confidence}/5`];
  if (result.outsideDiff.length) {
    lines.push('### Outside the diff', ...result.outsideDiff.map((finding) =>
      `- **${finding.severity.toUpperCase()}** · \`${githubText(finding.path)}:${finding.line}\` · ${githubText(finding.title)}\n  ${githubText(finding.body)}`));
  }
  if (result.unresolved?.length) {
    lines.push('### Unresolved from earlier reviews', ...result.unresolved.map((item) =>
      `- ${githubText(item.path)} · [${githubText(item.title)}](<${item.url}>)`));
  }
  if (result.checks?.length) {
    lines.push('### CI at review time', ...result.checks.slice(0, 6).map((item) =>
      `- [${githubText(item.name)}](<${item.url}>) · ${githubText(item.conclusion ?? item.status)}`));
  }
  return lines.join('\n\n').slice(0, 60_000);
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

async function githubAnchors(octokit: Octokit, job: Job, result: StoredReview) {
  if (!result.findings.length) return result;
  const needed = new Set(result.findings.map(({ path }) => path));
  const files = new Map<string, string>();
  for await (const page of octokit.paginate.iterator(octokit.rest.pulls.listFiles, { ...params(job), per_page: 100 })) {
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
  return { ...result, findings, outsideDiff };
}

export async function publishReview(job: Job, result: StoredReview, beforePost: () => Promise<void>) {
  const { octokit } = await connection(job);
  const key = `${job.installationId}/${job.owner}/${job.repo}/${job.number}/${job.head}`.toLowerCase();
  const marker = `<!-- open-greptile:${job.head} -->`;
  const saved = publication(key);
  if (typeof saved?.review_id === 'number') return saved.review_id;
  const priorReviews = await octokit.paginate(octokit.rest.pulls.listReviews, { ...params(job), per_page: 100 });
  const expectedBot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  const previous = expectedBot && priorReviews.find((review) => review.user?.login.toLowerCase() === expectedBot && review.body?.startsWith(marker));
  if (previous) {
    recordPublication(key, previous.id);
    return previous.id;
  }
  await currentPull(job, octokit);
  result = await githubAnchors(octokit, job, result);
  await currentPull(job, octokit);
  await beforePost();
  if (!beginPublication(key)) throw new WorkerError('publication_uncertain');
  try {
    const { data } = await octokit.rest.pulls.createReview({
      ...params(job), commit_id: job.head, event: 'COMMENT', body: renderMarkdown(result, marker),
      comments: result.findings.map((finding) => ({
        path: finding.path, line: finding.line, side: finding.side,
        body: `**${finding.severity.toUpperCase()} · ${githubText(finding.title)}**\n\n${githubText(finding.body)}${finding.suggestion ? `\n\nSuggested fix: ${githubText(finding.suggestion)}` : ''}`,
      })),
    });
    recordPublication(key, data.id);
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

export async function answerThread(job: Job, provider: Provider, signal: AbortSignal, beforePost: () => Promise<void>) {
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
      !['OWNER', 'MEMBER', 'COLLABORATOR'].includes(child.author_association) || !mention.test(child.body)) return;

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

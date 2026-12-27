import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { diffChangedLines } from '../flowcheck/changes.ts';
import { journeyCommentContent } from '../flowcheck/journeys/comment.ts';
import {
  FLOWCHECK_COMMENT_MARKER, flowcheckOwnershipMarker, readFlowcheckOwnership, reasonWords,
  renderFlowcheckComment, truncate,
} from '../flowcheck/publish-summary.ts';
import type { Artifact, FlowcheckRun, FlowFinding } from '../flowcheck/types.ts';
import { github } from './config.ts';
import { githubApiUrl } from './config-schema.ts';
import { errorDetail, redact } from './redact.ts';
import { resolvePublicUrl } from './status.ts';
import type { Job } from './types.ts';

/** The check run Flowcheck reports its verdict in. One per head commit, updated in place. */
export const FLOWCHECK_CHECK_NAME = 'OpenGreptile Flowcheck';

const COMMENT_PAGE_SIZE = 100;
const MAX_COMMENT_PAGES = 10;
const MAX_REVIEW_COMMENT_PAGES = 10;
const MAX_CHANGED_PAGES = 30;
const MAX_LOG_LENGTH = 200;
const MAX_TITLE_LENGTH = 200;
const MAX_TEXT_LENGTH = 500;

/** The hidden line that identifies one anchored Flowcheck finding, so a rerun updates it instead. */
const FINDING_MARKER_PREFIX = '<!-- open-greptile:flowcheck-finding:';
const FINDING_MARKER_PATTERN = /<!-- open-greptile:flowcheck-finding:([0-9a-f]{24}) -->/;

export interface FlowcheckCommentRecord {
  id: number;
  body?: string | null;
  user?: { login?: string | null } | null;
}

export interface FlowcheckCheckRecord {
  id: number;
  name: string;
  head_sha: string;
}

export type CommentQuery = { owner: string; repo: string; issue_number: number; per_page: number; page: number };
export type CommentWrite = { owner: string; repo: string; issue_number: number; body: string };
export type CommentUpdate = { owner: string; repo: string; comment_id: number; body: string };
export type CheckListQuery = { owner: string; repo: string; ref: string; filter: 'all'; per_page: number };
export type CheckWrite = {
  owner: string;
  repo: string;
  name: string;
  head_sha: string;
  status: 'completed';
  conclusion: 'success' | 'failure' | 'neutral';
  output: { title: string; summary: string };
  details_url?: string;
};
export type CheckUpdate = {
  owner: string;
  repo: string;
  check_run_id: number;
  status: 'completed';
  conclusion: 'success' | 'failure' | 'neutral';
  output: { title: string; summary: string };
  details_url?: string;
};
export type PullQuery = { owner: string; repo: string; pull_number: number };
export type FileQuery = { owner: string; repo: string; pull_number: number; per_page: number; page: number };
export type ReviewCommentWrite = { owner: string; repo: string; pull_number: number; commit_id: string; path: string; line: number; side: 'RIGHT'; body: string };
export type ReviewCommentQuery = { owner: string; repo: string; pull_number: number; per_page: number; page: number };
export type ReviewCommentUpdate = { owner: string; repo: string; comment_id: number; body: string };

/** One inline review comment as GitHub lists it, narrowed to what Flowcheck recognises. */
export interface FlowcheckReviewCommentRecord {
  id: number;
  body?: string | null;
  path?: string;
  line?: number | null;
  original_line?: number | null;
  commit_id?: string;
  user?: { login?: string | null } | null;
}

/**
 * The GitHub capabilities Flowcheck publication uses. Every capability is optional: a worker whose
 * App lacks a permission skips that part of the publication with a diagnostic instead of failing.
 */
export interface FlowcheckPublishClient {
  listComments?(query: CommentQuery): Promise<{ data: FlowcheckCommentRecord[] }>;
  createComment?(query: CommentWrite): Promise<unknown>;
  updateComment?(query: CommentUpdate): Promise<unknown>;
  listCheckRuns?(query: CheckListQuery): Promise<{ data: { check_runs: FlowcheckCheckRecord[] } }>;
  createCheckRun?(query: CheckWrite): Promise<unknown>;
  updateCheckRun?(query: CheckUpdate): Promise<unknown>;
  getPullRequest?(query: PullQuery): Promise<{ data: { head: { sha: string }; base: { sha: string } } }>;
  listChangedFiles?(query: FileQuery): Promise<{ data: Array<{ filename: string; patch?: string }> }>;
  createReviewComment?(query: ReviewCommentWrite): Promise<unknown>;
  listReviewComments?(query: ReviewCommentQuery): Promise<{ data: FlowcheckReviewCommentRecord[] }>;
  updateReviewComment?(query: ReviewCommentUpdate): Promise<unknown>;
}

type PublishJob = Pick<Job, 'id' | 'owner' | 'repo' | 'number'>;

/**
 * Maps the REST surface of an installation Octokit onto the publication capabilities. Octokit's
 * parameter and response types are unions of endpoint shapes; each method is narrowed to the one
 * shape its Flowcheck call uses, which the endpoint name already fixes.
 */
export function octokitPublishClient(octokit: Octokit): FlowcheckPublishClient {
  return {
    listComments: async (query) =>
      octokit.rest.issues.listComments(query) as unknown as { data: FlowcheckCommentRecord[] },
    createComment: (query) => octokit.rest.issues.createComment(query),
    updateComment: (query) => octokit.rest.issues.updateComment(query),
    listCheckRuns: async (query) =>
      octokit.rest.checks.listForRef(query) as unknown as { data: { check_runs: FlowcheckCheckRecord[] } },
    createCheckRun: (query) => octokit.rest.checks.create(query),
    updateCheckRun: (query) => octokit.rest.checks.update(query),
    getPullRequest: async (query) =>
      octokit.rest.pulls.get(query) as unknown as { data: { head: { sha: string }; base: { sha: string } } },
    listChangedFiles: async (query) =>
      octokit.rest.pulls.listFiles(query) as unknown as { data: Array<{ filename: string; patch?: string }> },
    createReviewComment: (query) => octokit.rest.pulls.createReviewComment(query),
    listReviewComments: async (query) =>
      octokit.rest.pulls.listReviewComments(query) as unknown as { data: FlowcheckReviewCommentRecord[] },
    updateReviewComment: (query) => octokit.rest.pulls.updateReviewComment(query),
  };
}

/** An installation auth request yields a token; anything else is a configuration fault. */
function installationToken(credentials: unknown): string {
  if (typeof credentials === 'object' && credentials !== null && 'token' in credentials && typeof credentials.token === 'string') {
    return credentials.token;
  }
  throw new Error('github_installation_token_missing');
}

/**
 * A publication client authenticated as the GitHub App installation. The token path mirrors
 * installationClient in github.ts, which is not exported.
 */
export async function installationPublishClient(installationId?: number): Promise<FlowcheckPublishClient> {
  if (!github.success) throw new Error('the GitHub App settings are incomplete');
  if (installationId && installationId !== github.data.installationId) throw new Error('github_installation_mismatch');
  const privateKey = readFileSync(github.data.privateKeyFile, 'utf8');
  const baseUrl = githubApiUrl(process.env);
  const app = new Octokit({
    baseUrl,
    authStrategy: createAppAuth,
    auth: { appId: github.data.appId, privateKey, installationId: github.data.installationId },
  });
  return octokitPublishClient(new Octokit({ auth: installationToken(await app.auth({ type: 'installation' })), baseUrl }));
}

const logLine = (job: PublishJob, message: string, error?: unknown) => {
  const detail = error === undefined ? '' : `: ${redact(errorDetail(error), process.env, MAX_LOG_LENGTH)}`;
  console.error(`flowcheck ${job.owner}/${job.repo}#${job.number}: ${message}${detail}`);
};

/**
 * Where the run is on the public dashboard, when the worker has a public address: the review's
 * Flowcheck tab for a review run, and the repository's flow list for a run a comment started,
 * which has no dashboard review of its own.
 */
function dashboardLink(job: PublishJob): string | undefined {
  const base = resolvePublicUrl(process.env);
  if (!base) return undefined;
  try {
    const url = new URL(base);
    url.search = job.id
      ? new URLSearchParams({ review: job.id, tab: 'flowcheck' }).toString()
      : new URLSearchParams({ page: 'flowcheck', tab: 'flows', repo: `${job.owner}/${job.repo}` }).toString();
    return url.toString();
  } catch {
    return undefined;
  }
}

/**
 * A position in one journey, on the review's Flowcheck tab. Only a review run has that tab. The
 * dashboard addresses a step and check by their 1-based position, while a finding records the
 * 0-based index it was read from, so the link shifts both.
 */
function flowLink(reviewUrl: string | undefined, journeyId: string, step?: number, check?: number): string | undefined {
  if (!reviewUrl) return undefined;
  try {
    const url = new URL(reviewUrl);
    url.searchParams.set('flow', journeyId);
    if (step !== undefined) url.searchParams.set('step', String(step + 1));
    if (check !== undefined) url.searchParams.set('check', String(check + 1));
    return url.toString();
  } catch {
    return undefined;
  }
}

/** Repository-scoped configuration destinations, independent of the selected review. */
function configurationLink(dashboard: string | undefined, run: FlowcheckRun, tab: 'flows' | 'environments', journeyId?: string): string | undefined {
  if (!dashboard) return undefined;
  try {
    const url = new URL(dashboard);
    url.search = new URLSearchParams({ page: 'flowcheck', tab, repo: `${run.owner}/${run.repo}` }).toString();
    if (journeyId !== undefined) {
      url.searchParams.set('flow', journeyId);
      url.searchParams.set('edit', '1');
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

/**
 * ASCII punctuation except `@`: a backslash escape before `@` renders as a live mention, so an
 * account is neutralised with a zero-width space instead (see oneLine).
 */
const MARKDOWN_PUNCTUATION = /[!-\/:-?\[-`{-~]/g;

/**
 * One line of untrusted text: control characters and newlines collapse to spaces, so a finding or
 * journey title cannot open a section of its own, and the length is capped on characters rather
 * than UTF-16 units.
 */
function flatten(value: string | undefined, max: number, fallback = ''): string {
  const flat = Array.from((value ?? '').replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim());
  if (flat.length === 0) return fallback;
  return flat.length > max ? `${flat.slice(0, max - 1).join('')}…` : flat.join('');
}

/**
 * Markdown punctuation in model-written prose is escaped, so it cannot inject markup, and every
 * `@` gains a zero-width space so page text cannot address a GitHub account.
 */
function oneLine(value: string | undefined, max: number, fallback = ''): string {
  return flatten(value, max, fallback).replaceAll('@', '@\u200b').replace(MARKDOWN_PUNCTUATION, '\\$&');
}


/** Artifacts grouped by flow id: a name belongs to the longest flow id it starts with, then "-". */
function artifactsByFlow(run: FlowcheckRun, artifacts: Artifact[]): Record<string, Artifact[]> {
  const flowIds = (run.results?.flows ?? []).map((flow) => flow.flowId).sort((a, b) => b.length - a.length);
  const byFlow: Record<string, Artifact[]> = {};
  for (const artifact of artifacts) {
    const flowId = flowIds.find((id) => artifact.name.startsWith(`${id}-`));
    if (flowId !== undefined) (byFlow[flowId] ??= []).push(artifact);
  }
  return byFlow;
}

/** The comment body for one run state: the flow table, then the user-flow report and its links. */
function renderBody(
  run: FlowcheckRun,
  artifacts: Artifact[],
  dashboard: string | undefined,
  reviewUrl: string | undefined,
): string {
  const ownership = { id: run.id, startedAt: run.startedAt };
  let content = run.report ? journeyCommentContent({
    phase: 'finished',
    report: run.report,
    links: {
      environment: configurationLink(dashboard, run, 'environments'),
      edit: (id) => configurationLink(dashboard, run, 'flows', id),
      journey: (id, step, check) => flowLink(reviewUrl, id, step, check),
    },
  }) : undefined;
  if (content && (run.results?.flows.length ?? 0) > 0) {
    content.summary = `User flows: ${content.summary}`;
  }
  if (!content && run.status !== 'running' && run.flowCount === 0) {
    const environment = configurationLink(dashboard, run, 'environments');
    content = {
      summary: 'No flows tested. This is not a pass. See Blockers below.',
      sections: '### Blockers\n\nNo blocker details were recorded in this run.' +
        (environment ? `\n\nTo investigate, [configure your Flowcheck environment](${environment}).` : ''),
    };
  }
  return renderFlowcheckComment({
    run, artifacts: artifactsByFlow(run, artifacts), dashboardUrl: dashboard, reviewUrl, ownership,
    ...content,
  });
}

type MarkerLookup =
  | { status: 'found'; id: number; body: string }
  | { status: 'missing' }
  | { status: 'unavailable' };

/** Only a comment the bot account itself wrote may be updated; anyone can quote the marker. */
async function findMarkerComment(job: PublishJob, listComments: NonNullable<FlowcheckPublishClient['listComments']>): Promise<MarkerLookup> {
  const bot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  if (!bot) {
    logLine(job, 'GITHUB_BOT_LOGIN is not set, so Flowcheck cannot tell its own comment apart');
    return { status: 'unavailable' };
  }
  try {
    for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
      const { data } = await listComments({
        owner: job.owner, repo: job.repo, issue_number: job.number, per_page: COMMENT_PAGE_SIZE, page,
      });
      const match = data.find(
        (comment) => comment.user?.login?.toLowerCase() === bot && (comment.body ?? '').startsWith(FLOWCHECK_COMMENT_MARKER),
      );
      if (match) return { status: 'found', id: match.id, body: match.body ?? '' };
      if (data.length < COMMENT_PAGE_SIZE) return { status: 'missing' };
    }
    // A full last page means the list was cut off, so an absence here proves nothing: publishing
    // on it would open a second comment beside the one this worker could not see.
    logLine(job, `the pull-request comments did not end within ${MAX_COMMENT_PAGES} pages, so Flowcheck cannot tell whether its comment exists`);
    return { status: 'unavailable' };
  } catch (error) {
    logLine(job, 'could not list the pull-request comments', error);
    return { status: 'unavailable' };
  }
}

type RunIdentity = { id: string; startedAt: number };

function sameRun(left: RunIdentity, right: RunIdentity): boolean {
  return left.id === right.id && left.startedAt === right.startedAt;
}

/** A total order over publications: an earlier start writes first, and the id breaks a shared instant. */
function startedAfter(left: RunIdentity, right: RunIdentity): boolean {
  if (left.startedAt !== right.startedAt) return left.startedAt > right.startedAt;
  return left.id > right.id;
}

type CommentOutcome = 'published' | 'superseded' | 'skipped';

/**
 * Writes one comment state, but never on behalf of a run the comment does not belong to. A newer
 * run owns the comment once it has written it, so a late update from an older run is dropped
 * instead of restating an old result under the newer run's name.
 */
async function publishComment(
  job: PublishJob,
  run: FlowcheckRun,
  body: string,
  client: FlowcheckPublishClient,
  allowCreate: boolean,
): Promise<CommentOutcome> {
  const { listComments, createComment, updateComment } = client;
  if (!listComments || !createComment || !updateComment) {
    logLine(job, 'GitHub pull-request comment capabilities are unavailable, so the Flowcheck comment was skipped');
    return 'skipped';
  }
  const existing = await findMarkerComment(job, listComments);
  if (existing.status === 'unavailable') return 'skipped';
  if (existing.status === 'found') {
    const owner = readFlowcheckOwnership(existing.body);
    if (owner && !sameRun(owner, run) && startedAfter(owner, run)) {
      logLine(job, 'a newer Flowcheck run owns the pull-request comment, so this run neither overwrote it nor stated its own verdict');
      return 'superseded';
    }
    try {
      await updateComment({ owner: job.owner, repo: job.repo, comment_id: existing.id, body });
      return 'published';
    } catch (error) {
      logLine(job, 'could not post the Flowcheck comment', error);
      return 'skipped';
    }
  }
  // A skipped run never opens a comment of its own; it only explains an earlier run's comment.
  // A caller may also withhold the opening comment until the run has a result.
  if (run.status === 'skipped' || !allowCreate) return 'skipped';
  try {
    await createComment({ owner: job.owner, repo: job.repo, issue_number: job.number, body });
    return 'published';
  } catch (error) {
    logLine(job, 'could not post the Flowcheck comment', error);
    return 'skipped';
  }
}

/**
 * A run whose revision the pull request no longer has must not leave its own comment claiming it
 * is still running, but it must not restate that over another run's result either. Only a comment
 * whose ownership line names this exact run is corrected, and it is read again immediately before
 * the write: GitHub has no compare-and-swap update, so re-reading is the only way to keep the
 * window in which a concurrent newer publisher could be overwritten as small as possible.
 */
async function retractComment(job: PublishJob, run: FlowcheckRun, client: FlowcheckPublishClient): Promise<void> {
  const { listComments, updateComment } = client;
  if (!listComments || !updateComment) {
    logLine(job, 'GitHub comment capabilities are unavailable, so a replaced run could not withdraw its comment');
    return;
  }
  const first = await findMarkerComment(job, listComments);
  if (first.status !== 'found') return;
  const owned = readFlowcheckOwnership(first.body);
  if (!owned || !sameRun(owned, run)) return;
  const body = [
    FLOWCHECK_COMMENT_MARKER,
    flowcheckOwnershipMarker(run),
    '',
    '## Flowcheck',
    '',
    `This run's result was not reported: ${reasonWords('stale_revision')}.`,
    '',
    'Run Flowcheck again on the newest revision to see how it behaves.',
  ].join('\n');
  const current = await findMarkerComment(job, listComments);
  // Another publisher may have taken the comment over since the first read; its result stands.
  if (current.status !== 'found' || current.id !== first.id) return;
  const owner = readFlowcheckOwnership(current.body);
  if (!owner || !sameRun(owner, run)) {
    logLine(job, 'the Flowcheck comment changed hands while this run was withdrawing it, so it was left alone');
    return;
  }
  try {
    await updateComment({ owner: job.owner, repo: job.repo, comment_id: first.id, body });
  } catch (error) {
    logLine(job, 'could not withdraw the Flowcheck comment for a replaced revision', error);
  }
}

function checkFacts(run: FlowcheckRun): { conclusion: 'success' | 'failure' | 'neutral'; output: { title: string; summary: string } } {
  const counts = `${run.passedCount} of ${run.flowCount} flows passed; ${run.failedCount} failed.`;
  switch (run.status) {
    case 'passed':
      return { conclusion: 'success', output: { title: 'OpenGreptile Flowcheck: passed', summary: counts } };
    case 'failed':
      return { conclusion: 'failure', output: { title: 'OpenGreptile Flowcheck: failed', summary: counts } };
    case 'skipped':
      return {
        conclusion: 'neutral',
        output: {
          title: 'OpenGreptile Flowcheck: skipped',
          summary: `Flowcheck did not run: ${reasonWords(run.reason) ?? 'this build does not recognise the reason it recorded'}.`,
        },
      };
    case 'error':
      return {
        conclusion: 'neutral',
        output: {
          title: 'OpenGreptile Flowcheck: could not run',
          summary: `Flowcheck could not run (${reasonWords(run.reason) ?? 'this build does not recognise the reason it recorded'}); the review is unaffected.`,
        },
      };
    case 'running':
      return { conclusion: 'neutral', output: { title: 'OpenGreptile Flowcheck: running', summary: 'Flowcheck is running.' } };
  }
}

async function publishCheck(job: PublishJob, run: FlowcheckRun, client: FlowcheckPublishClient, dashboard: string | undefined): Promise<void> {
  const { createCheckRun, listCheckRuns, updateCheckRun } = client;
  if (!createCheckRun) {
    logLine(job, 'GitHub check-run capabilities are unavailable, so the Flowcheck check was skipped');
    return;
  }
  const { conclusion, output } = checkFacts(run);
  const details: { details_url?: string } = dashboard ? { details_url: dashboard } : {};
  try {
    let existing: FlowcheckCheckRecord | undefined;
    if (listCheckRuns) {
      const { data } = await listCheckRuns({ owner: job.owner, repo: job.repo, ref: run.head, filter: 'all', per_page: 100 });
      // GitHub lists newest first; the highest id is the run this head actually shows.
      existing = data.check_runs
        .filter((check) => check.name === FLOWCHECK_CHECK_NAME && check.head_sha === run.head)
        .sort((a, b) => b.id - a.id)[0];
    }
    if (existing) {
      if (!updateCheckRun) {
        logLine(job, 'GitHub cannot update the existing Flowcheck check run, so it was left as it was');
        return;
      }
      await updateCheckRun({
        owner: job.owner, repo: job.repo, check_run_id: existing.id, status: 'completed', conclusion, output, ...details,
      });
      return;
    }
    await createCheckRun({
      owner: job.owner, repo: job.repo, name: FLOWCHECK_CHECK_NAME, head_sha: run.head, status: 'completed', conclusion, output, ...details,
    });
  } catch (error) {
    logLine(job, 'could not publish the Flowcheck check run', error);
  }
}

/**
 * The right-hand numbers of the lines a patch adds. GitHub's per-file patch begins at its first
 * hunk, so inside a hunk a row starting `+++` is an added line whose own text begins `++`, never a
 * file header; only rows before the first hunk can be headers. Deleted rows advance nothing on the
 * right, and a trailing `\ No newline at end of file` row is not content.
 */
function changedLinesFromPatch(patch: string | undefined): Set<number> {
  const lines = new Set<number>();
  if (!patch) return lines;
  let line = 0;
  let inHunk = false;
  for (const row of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
    if (hunk) {
      line = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || row === '') continue;
    if (row.startsWith('+')) {
      lines.add(line++);
      continue;
    }
    if (row.startsWith(' ')) line++;
  }
  return lines;
}

/**
 * The right-hand lines this revision adds, from the local checkout first and the API second. The
 * local diff runs from the pull request's merge base, the revision the review engine also diffs
 * from, so a base branch that moved on does not make untouched lines look changed.
 */
async function changedLineMap(
  job: PublishJob,
  run: FlowcheckRun,
  client: FlowcheckPublishClient,
  repositoryPath?: string,
  diffBaseSha?: string,
): Promise<Map<string, Set<number>> | undefined> {
  if (repositoryPath && diffBaseSha) {
    try {
      const changed = await diffChangedLines(repositoryPath, diffBaseSha, run.head);
      return new Map(changed.map((file): [string, Set<number>] => [file.path, new Set(file.lines)]));
    } catch (error) {
      logLine(job, 'could not read the changed lines locally; asking GitHub instead', error);
    }
  }
  const { listChangedFiles } = client;
  if (!listChangedFiles) {
    logLine(job, 'GitHub changed-file capabilities are unavailable, so Flowcheck did not anchor its findings');
    return undefined;
  }
  try {
    const allowed = new Map<string, Set<number>>();
    for (let page = 1; page <= MAX_CHANGED_PAGES; page++) {
      const files = (await listChangedFiles({
        owner: job.owner, repo: job.repo, pull_number: job.number, per_page: 100, page,
      })).data;
      for (const file of files) allowed.set(file.filename, changedLinesFromPatch(file.patch));
      if (files.length < 100) break;
    }
    return allowed;
  } catch (error) {
    logLine(job, 'could not read the changed lines from GitHub, so Flowcheck did not anchor its findings', error);
    return undefined;
  }
}

/**
 * The bot-owned inline comments GitHub already shows for this pull request, keyed by their finding
 * marker. A finding is identified by the issue it states, not by the generated journey that
 * surfaced it nor by the sentence it was worded with, so the same issue found again updates its
 * comment while a distinct issue keeps its own.
 *
 * A list that does not end within the page limit is reported as unknown, never as an empty one:
 * creating a comment because a page walk stopped would duplicate a finding it did not see.
 */
async function publishedFindings(
  job: PublishJob,
  client: FlowcheckPublishClient,
): Promise<Map<string, FlowcheckReviewCommentRecord> | undefined> {
  const bot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  if (!bot) {
    logLine(job, 'GITHUB_BOT_LOGIN is not set, so Flowcheck cannot tell its own review comments apart');
    return undefined;
  }
  const { listReviewComments } = client;
  if (!listReviewComments) {
    logLine(job, 'GitHub cannot list review comments, so Flowcheck cannot tell whether a finding was already posted');
    return undefined;
  }
  try {
    const byIdentity = new Map<string, FlowcheckReviewCommentRecord>();
    for (let page = 1; page <= MAX_REVIEW_COMMENT_PAGES; page++) {
      const { data } = await listReviewComments({
        owner: job.owner, repo: job.repo, pull_number: job.number, per_page: 100, page,
      });
      for (const comment of data) {
        if (comment.user?.login?.toLowerCase() !== bot) continue;
        const match = FINDING_MARKER_PATTERN.exec(comment.body ?? '');
        if (match) byIdentity.set(match[1], comment);
      }
      if (data.length < 100) return byIdentity;
    }
    // The list was cut off with a full final page, so a finding missing from it may still be
    // posted; creating on that guess is exactly the duplicate this lookup exists to prevent.
    logLine(job, `the review comments did not end within ${MAX_REVIEW_COMMENT_PAGES} pages, so Flowcheck cannot tell which findings are already posted`);
    return undefined;
  } catch (error) {
    logLine(job, 'could not list the review comments this pull request already has', error);
    return undefined;
  }
}

/**
 * One finding's stable identity: the revision, the line it sits on, the severity and the issue's
 * title. A finding is an issue, and issues recur across runs even though the generator gives each
 * proposed journey a fresh id, so the journey id and the step it was read at are both left out:
 * rewording the same issue updates its one comment, while a distinct issue, even on the same line,
 * keeps its own.
 */
function findingIdentity(finding: FlowFinding, run: FlowcheckRun): string {
  return createHash('sha256')
    .update(JSON.stringify([
      run.head, finding.path ?? '', finding.line ?? 0, finding.severity, finding.title,
    ]))
    .digest('hex')
    .slice(0, 24);
}

/** The inline body: the same bounded, Markdown-safe rendering the summary comment uses. */
function findingBody(finding: FlowFinding, identity: string): string {
  return [
    `${FINDING_MARKER_PREFIX}${identity} -->`,
    `**OpenGreptile Flowcheck — ${finding.severity}: ${oneLine(finding.title, MAX_TITLE_LENGTH, 'Untitled finding')}**`,
    '',
    oneLine(finding.detail, MAX_TEXT_LENGTH, 'no detail recorded'),
  ].join('\n');
}

/**
 * Findings become review comments only on a line this revision actually adds. When GitHub cannot
 * say which findings are already posted, nothing is created: a duplicate finding is worse than a
 * late one, and the comment's own Findings section still reports every finding.
 */
async function publishFindings(job: PublishJob, run: FlowcheckRun, client: FlowcheckPublishClient, repositoryPath?: string, diffBaseSha?: string): Promise<void> {
  const findings = run.report?.findings ?? [];
  if (findings.length === 0) return;
  const { createReviewComment, updateReviewComment } = client;
  if (!createReviewComment) {
    logLine(job, 'GitHub review-comment capabilities are unavailable, so Flowcheck did not anchor its findings');
    return;
  }
  const existing = await publishedFindings(job, client);
  if (!existing) return;
  const allowed = await changedLineMap(job, run, client, repositoryPath, diffBaseSha);
  if (!allowed) return;
  for (const finding of findings) {
    if (!finding.path || !finding.line || !allowed.get(finding.path)?.has(finding.line)) continue;
    const identity = findingIdentity(finding, run);
    const body = findingBody(finding, identity);
    const posted = existing.get(identity);
    try {
      if (posted) {
        // The comment already sits on this line of this head; the run only restates it if the
        // finding's own words changed, and never opens a second comment for the same issue.
        if (posted.id > 0 && posted.body !== body && updateReviewComment) {
          await updateReviewComment({ owner: job.owner, repo: job.repo, comment_id: posted.id, body });
        }
        continue;
      }
      await createReviewComment({
        owner: job.owner, repo: job.repo, pull_number: job.number, commit_id: run.head,
        path: finding.path, line: finding.line, side: 'RIGHT', body,
      });
      existing.set(identity, { id: 0, body });
    } catch (error) {
      logLine(job, 'could not publish a changed-line finding', error);
    }
  }
}

/**
 * Whether this run's revision is still the pull request's head. `unconfirmed` means GitHub could
 * not say, which is not the same as `replaced`: an unconfirmed run states nothing and withdraws
 * nothing, while a replaced run's own running comment is corrected.
 */
type HeadState = 'current' | 'replaced' | 'unconfirmed';

/**
 * The current PR head, so a result for a replaced revision never lands. When GitHub cannot be
 * asked, the run is not published either: a verdict nobody can confirm is worse than a missing
 * one.
 */
async function headIsCurrent(job: PublishJob, run: FlowcheckRun, client: FlowcheckPublishClient): Promise<HeadState> {
  const { getPullRequest } = client;
  // Without the pull request itself there is nothing to compare this result against.
  if (!getPullRequest) {
    logLine(job, 'GitHub cannot report the pull-request head, so this Flowcheck result cannot be confirmed as current and was not published');
    return 'unconfirmed';
  }
  try {
    const { data } = await getPullRequest({ owner: job.owner, repo: job.repo, pull_number: job.number });
    if (data.head.sha !== run.head) {
      logLine(job, 'the pull request head moved on, so this Flowcheck result was not published');
      return 'replaced';
    }
    return 'current';
  } catch (error) {
    logLine(job, 'could not confirm the pull request head, so this Flowcheck result was not published', error);
    return 'unconfirmed';
  }
}

/**
 * One publication per pull request at a time in this worker. Two runs that both read "no comment
 * yet" would each open one, and two runs that both read "no such finding" would each post it, so
 * the read-decide-write sequence of a publication runs alone per repository and pull-request
 * number. This orders this worker's own runs only: GitHub offers no compare-and-swap here, so a
 * second worker publishing the same pull request is not excluded by it.
 */
const publicationTails = new Map<string, Promise<void>>();

function serializePublication<T>(job: PublishJob, action: () => Promise<T>): Promise<T> {
  const key = `${job.owner.toLowerCase()}/${job.repo.toLowerCase()}#${job.number}`;
  const previous = publicationTails.get(key) ?? Promise.resolve();
  const running = previous.then(action);
  // The stored tail never rejects, so a failed publication cannot poison the next one's wait.
  const tail = running.then(() => undefined, () => undefined);
  publicationTails.set(key, tail);
  // A publication that is still the newest of its pull request leaves the entry for its successor;
  // the last one to finish removes it, so the map holds one entry per busy pull request only.
  void tail.then(() => {
    if (publicationTails.get(key) === tail) publicationTails.delete(key);
  });
  return running;
}

export interface FlowcheckPublication {
  job: PublishJob;
  run: FlowcheckRun;
  client: FlowcheckPublishClient;
  /** The run's evidence artifacts, grouped for the comment's flow table. */
  listArtifacts?: (runId: string) => Promise<Artifact[]>;
  repositoryPath?: string;
  /**
   * The pull request's merge base, used only to read the lines this revision changes. The current
   * base-branch tip is the policy ref, not the diff base, and must not be passed here.
   */
  diffBaseSha?: string;
  signal?: AbortSignal;
  /** The body a previous live update of this run published; an identical progress update is skipped. */
  previousBody?: string;
  /**
   * Whether this call may open the marker comment. False when a run still has no result, since a
   * review's Flowcheck waits for one, and for a skipped state that should not speak for itself.
   */
  allowCreate?: boolean;
}

/**
 * Publishes one run state: the marker comment, the check run and the changed-line findings. A
 * running state updates only the comment. Nothing here can fail the review: every capability is
 * attempted in isolation, and a failure is a redacted diagnostic.
 *
 * Publications of one pull request are serialized, because each of them decides what to write from
 * what it read. The lock is this worker's only: it does not make two workers atomic against GitHub.
 *
 * Returns the comment body it published, so a caller can skip an identical progress update.
 */
export async function publishFlowcheckRun(input: FlowcheckPublication): Promise<string | undefined> {
  if (input.signal?.aborted) return undefined;
  try {
    return await serializePublication(input.job, () => publishWithLock(input));
  } catch (error) {
    logLine(input.job, 'could not publish the Flowcheck result', error);
    return undefined;
  }
}

async function publishWithLock(input: FlowcheckPublication): Promise<string | undefined> {
  const { job, run, client } = input;
  // The lock may have queued this call behind another publication, so an abort during that wait
  // still wins.
  if (input.signal?.aborted) return undefined;
  const dashboard = dashboardLink(job);
  const terminal = run.status !== 'running';

  // A run that could not even resolve its pull request head has no verdict to attach; without a
  // head there is nothing to compare against, so only the comment may speak.
  if (terminal && run.head) {
    const head = await headIsCurrent(job, run, client);
    // A head nobody could confirm is not a replaced revision: the run states no verdict, no check
    // and no finding, and it does not withdraw a comment on a staleness it cannot prove.
    if (head === 'unconfirmed') return undefined;
    if (head === 'replaced') {
      // This run may already have opened the comment with its own running state. That comment
      // must not keep saying "running" for a revision the pull request no longer has, and a
      // newer run's comment must not be touched, so only this run's own comment is withdrawn.
      await retractComment(job, run, client);
      return undefined;
    }
  }

  let artifacts: Artifact[] = [];
  if (input.listArtifacts) {
    try {
      artifacts = await input.listArtifacts(run.id);
    } catch (error) {
      logLine(job, 'could not read the run evidence for the comment', error);
    }
  }
  // A deep link into one journey exists only on a review's Flowcheck tab; a comment run links
  // its repository's flow list instead.
  const body = renderBody(run, artifacts, dashboard, job.id ? dashboard : undefined);
  if (!terminal && input.previousBody === body) return undefined;
  const outcome = await publishComment(job, run, body, client, terminal ? input.allowCreate !== false : input.allowCreate === true);
  // A live update reports its body only when it landed, so an unchanged progress state is not
  // mistaken for a published one.
  if (!terminal) return outcome === 'published' ? body : undefined;
  // Another run's comment carries a newer result; this run must not add its check or findings
  // beside a verdict it was not allowed to state.
  if (outcome === 'superseded') return undefined;
  if (input.signal?.aborted || !run.head) return body;

  await publishCheck(job, run, client, dashboard);
  await publishFindings(job, run, client, input.repositoryPath, input.diffBaseSha);
  return body;
}

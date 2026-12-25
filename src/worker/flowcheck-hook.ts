import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createAppAuth } from '@octokit/auth-app';
import { Octokit } from '@octokit/rest';
import { diffChangedLines } from '../flowcheck/changes.ts';
import { EvidenceStore } from '../flowcheck/evidence.ts';
import { renderFlowcheckComment, FLOWCHECK_COMMENT_MARKER } from '../flowcheck/publish-summary.ts';
import { runFlowcheck, type FlowcheckRunInput } from '../flowcheck/runner.ts';
import { SandboxImage } from '../flowcheck/sandbox/image.ts';
import { openFlowcheckStore, type FlowcheckStore } from '../flowcheck/store.ts';
import type { Artifact, FlowcheckOverrides, FlowcheckRun } from '../flowcheck/types.ts';
import { dataDir, github } from './config.ts';
import { githubApiUrl } from './config-schema.ts';
import { errorDetail, redact } from './redact.ts';
import { resolvePublicUrl } from './status.ts';
import type { Job } from './types.ts';

/** The worker's one sandbox image. Runs build it when it is missing; the dashboard shows its status. */
export const sandboxImage = new SandboxImage();

/** The review's Findings tab on the public dashboard, when the worker has a public address. */
function dashboardLink(job: Job): string | undefined {
  const base = resolvePublicUrl(process.env);
  if (!base || !job.id) return undefined;
  try {
    const url = new URL(base);
    url.search = new URLSearchParams({ review: job.id, tab: 'findings' }).toString();
    return url.toString();
  } catch {
    return undefined;
  }
}

export interface FlowcheckHookResult {
  flowcheckStatus: 'passed' | 'failed' | 'error' | 'skipped';
  flowcheckFlowCount: number;
  flowcheckPassedCount: number;
}

export interface FlowcheckCommentRecord {
  id: number;
  body?: string | null;
  user?: { login?: string | null } | null;
}

/** The issue-comment calls Flowcheck needs. The Octokit `rest.issues` methods satisfy it. */
export interface FlowcheckCommentClient {
  listComments(query: {
    owner: string;
    repo: string;
    issue_number: number;
    per_page: number;
    page: number;
  }): Promise<{ data: FlowcheckCommentRecord[] }>;
  updateComment(query: { owner: string; repo: string; comment_id: number; body: string }): Promise<unknown>;
  createComment(query: { owner: string; repo: string; issue_number: number; body: string }): Promise<unknown>;
}

const COMMENT_PAGE_SIZE = 100;
const MAX_COMMENT_PAGES = 10;
const MAX_LOG_LENGTH = 200;
const FAILED: FlowcheckHookResult = { flowcheckStatus: 'error', flowcheckFlowCount: 0, flowcheckPassedCount: 0 };

let cachedStore: FlowcheckStore | undefined;
let cachedEvidence: EvidenceStore | undefined;

function openStores() {
  const root = join(dataDir, 'flowcheck');
  cachedStore ??= openFlowcheckStore(join(root, 'flowcheck.sqlite'));
  cachedEvidence ??= new EvidenceStore(join(root, 'evidence'));
  return { store: cachedStore, evidence: cachedEvidence, workRoot: join(root, 'work') };
}

function logLine(job: Job, message: string, error?: unknown) {
  const detail = error === undefined ? '' : `: ${redact(errorDetail(error), process.env, MAX_LOG_LENGTH)}`;
  console.error(`flowcheck ${job.owner}/${job.repo}#${job.number}: ${message}${detail}`);
}

function commentClient(octokit: Octokit): FlowcheckCommentClient {
  return {
    listComments: (query) => octokit.rest.issues.listComments(query as never) as unknown as Promise<{ data: FlowcheckCommentRecord[] }>,
    updateComment: (query) => octokit.rest.issues.updateComment(query as never),
    createComment: (query) => octokit.rest.issues.createComment(query as never),
  };
}

/**
 * An issue-comment client authenticated as the GitHub App installation. The
 * token path mirrors installationClient in github.ts, which is not exported.
 */
async function installationCommentClient(installationId: number): Promise<FlowcheckCommentClient> {
  if (!github.success) throw new Error('the GitHub App settings are incomplete');
  if (installationId !== github.data.installationId) throw new Error('github_installation_mismatch');
  const privateKey = readFileSync(github.data.privateKeyFile, 'utf8');
  const baseUrl = githubApiUrl(process.env);
  const app = new Octokit({
    baseUrl,
    authStrategy: createAppAuth,
    auth: { appId: github.data.appId, privateKey, installationId: github.data.installationId },
  });
  const { token } = (await app.auth({ type: 'installation' })) as { token: string };
  return commentClient(new Octokit({ auth: token, baseUrl }));
}

/** The marker comment the bot account wrote on this pull request, if one exists. */
async function findMarkerComment(client: FlowcheckCommentClient, job: Job): Promise<number | undefined> {
  const bot = process.env.GITHUB_BOT_LOGIN?.toLowerCase();
  if (!bot) return undefined;
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const { data } = await client.listComments({
      owner: job.owner,
      repo: job.repo,
      issue_number: job.number,
      per_page: COMMENT_PAGE_SIZE,
      page,
    });
    const match = data.find(
      (comment) => comment.user?.login?.toLowerCase() === bot && (comment.body ?? '').startsWith(FLOWCHECK_COMMENT_MARKER),
    );
    if (match) return match.id;
    if (data.length < COMMENT_PAGE_SIZE) break;
  }
  return undefined;
}

/** Artifacts grouped by flow id. A name belongs to the longest flow id it starts with, followed by "-". */
async function artifactsByFlow(evidence: EvidenceStore, run: FlowcheckRun): Promise<Record<string, Artifact[]>> {
  const flowIds = (run.results?.flows ?? []).map((flow) => flow.flowId).sort((a, b) => b.length - a.length);
  const byFlow: Record<string, Artifact[]> = {};
  for (const artifact of await evidence.listArtifacts(run.id)) {
    const flowId = flowIds.find((id) => artifact.name.startsWith(`${id}-`));
    if (flowId !== undefined) (byFlow[flowId] ??= []).push(artifact);
  }
  return byFlow;
}

/**
 * Creates or updates the one Flowcheck comment. A skipped run only updates a comment an earlier
 * run left, so a pull request where no flow ran gets no comment. Never throws and never changes
 * the run result.
 */
async function postComment(
  job: Job,
  run: FlowcheckRun,
  evidence: EvidenceStore,
  client: FlowcheckCommentClient | undefined,
): Promise<void> {
  try {
    const commentClient = client ?? (await installationCommentClient(job.installationId));
    const existing = await findMarkerComment(commentClient, job);
    if (run.status === 'skipped' && existing === undefined) return;
    const body = renderFlowcheckComment({
      run,
      artifacts: await artifactsByFlow(evidence, run),
      dashboardUrl: dashboardLink(job),
    });
    if (existing !== undefined) {
      await commentClient.updateComment({ owner: job.owner, repo: job.repo, comment_id: existing, body });
    } else {
      await commentClient.createComment({ owner: job.owner, repo: job.repo, issue_number: job.number, body });
    }
  } catch (error) {
    logLine(job, 'could not post the PR comment', error);
  }
}

/** Runs Flowcheck for one pull request job and posts its comment. Never throws. */
export async function runFlowcheckForJob(
  job: Job,
  facts: { repositoryPath: string; baseSha: string; headSha: string; overrides?: FlowcheckOverrides },
  options: { signal?: AbortSignal; ask?: (prompt: string) => Promise<string>; client?: FlowcheckCommentClient } = {},
): Promise<FlowcheckHookResult> {
  try {
    const { store, evidence, workRoot } = openStores();
    const changes = await diffChangedLines(facts.repositoryPath, facts.baseSha, facts.headSha, options.signal);
    const input: FlowcheckRunInput = {
      owner: job.owner,
      repo: job.repo,
      number: job.number,
      head: facts.headSha,
      baseSha: facts.baseSha,
      overrides: facts.overrides,
      repositoryPath: facts.repositoryPath,
      changes,
      trigger: 'pull_request',
      store,
      evidence,
      workRoot,
      image: sandboxImage.name,
      prepareSandbox: (signal) => sandboxImage.ensure(signal),
      ask: options.ask,
      signal: options.signal,
    };
    const run = await runFlowcheck(input);
    await postComment(job, run, evidence, options.client);
    return {
      flowcheckStatus: run.status === 'running' ? 'error' : run.status,
      flowcheckFlowCount: run.flowCount,
      flowcheckPassedCount: run.passedCount,
    };
  } catch (error) {
    logLine(job, 'Flowcheck run failed', error);
    return { ...FAILED };
  }
}

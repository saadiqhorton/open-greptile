import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, rm, stat } from 'node:fs/promises';
import { join, resolve, extname, sep } from 'node:path';
import { z } from 'zod';
import { coordinator, dataDir, defaultProvider, github, mode as defaultMode, providers, reloadConfig, settings } from './config.ts';
import { createSetup } from './setup-api.ts';
import { demoJobs, demoPolicy, demoReview, demoTimings } from './demo.ts';
import { badgeFacts, BadgeCache, renderBadge, reviewJobFor } from './badge.ts';
import { defaultBranchHead, fetchCommitsIntoClone, pullRequestForReview, pullRequestCommitFiles, fileChangedSince, forgetInstalledRepositories, installedRepositories, pullMergeStatus, pullRequestSummary, publishReview, rerunNotApplied, rerunRejected, WorkerError } from './github.ts';
import { repositoryPolicy as policyForRepository } from './policy-source.ts';
import { cancelActiveReviewForPull, learnFromClosedPull, reviewProgress, runKey, runWorker } from './jobs.ts';
import { liveModelSnapshotForJob } from './live-model.ts';
import { listJobs, request } from './remote.ts';
import { errorDetail, redact } from './redact.ts';
import { answerForReview } from './chat.ts';
import {
  clearFailureReason, deletePreference, deleteRepositoryData, getKnowledge, getOverview, getWorkerSetting, listFindingStates,
  listPreferences, loadBadge, loadFailureReason, loadFilterReason, isDurablePreview, loadReview, savePreferences, saveSettings,
  setKnowledge, setWorkerSetting, settingsFor, organizationReviewSettings, reviewDefaults, saveOrganizationReviewSettings,
  saveReviewTrigger, takeReviewTrigger, withPullDetails, saveReviewInstructions,
} from './store.ts';
import { reviewFiles } from './review-files.ts';
import { DEPLOYMENT_DISCOVERY_PATH, deploymentDiscovery } from './deployment-discovery.ts';
import { projectClosedStatus, projectOpenStatus, receiveWebhook } from './webhook.ts';
import { parseBody, rawBody, respond, sendEvidenceFile } from './http-util.ts';
import { configuredEmbedder, keywordIndexPath, semanticIndexPath } from './semantic.ts';
import { reviewRoutes } from './api-v1/reviews.ts';
import { failInterruptedCreatedReviews, reviewCreateRoutes } from './api-v1/review-create.ts';
import { checkoutCommits, applyDiffOnBase, refusedReviewCreateRoutes, runCommitReview } from './api-v1/review-create-runtime.ts';
import { reviewSettingsRoutes } from './api-v1/review-settings.ts';
import { settingsTools } from './mcp-tools/settings.ts';
import { analyticsReport, invalidQueryMessage, securityOverviewReport } from './analytics.ts';
import { slowReviewMs, summarizeTimings, timingStats } from './timings.ts';
import { repoKey, type Job } from './types.ts';
import { ReviewPolicy, reviewSettingsSchema } from '../review/policy.ts';
import { retentionDays } from '../review/durable-retention.ts';
import { policyPreview } from '../review/preview.ts';
import {
  authFromEnv, constantTimeEqual, hashPassword, issueSession, LoginLimiter, passwordProblem, readCookie, readSession, RevokedSessions,
  safeNext, sessionCookie, sessionCookieName, usernamePattern, usernameRule, verifyPassword, type PasswordMode,
} from './auth.ts';
import { accountPath, createAccount, loadAccount, newSessionSecret, replaceAccount, SetupCode } from './account-store.ts';
import { changePasswordPage, setupPage, signInPage, stylesheetFrom, unavailablePage, type PageMessage } from './sign-in-page.ts';
import { openEvidenceFile } from '../flowcheck/evidence.ts';
import { FlowcheckService, getFlowcheckService } from './flowcheck-service.ts';
import {
  approvalsHandler, approveHandler, artifactHandler, flowcheckRouteFor, listCandidatesHandler, listRunsHandler,
  manualRunHandler, onDemandRunHandler, revokeHandler, runHandler, sandboxBuildHandler, sandboxStatusHandler, type FlowcheckRoutesDeps, type RouteResult,
} from './flowcheck-routes.ts';
import { handleApiV1 } from './api-v1/router.ts';
import { apiV1Routes, type V1Repository } from './api-v1/routes.ts';
import { createApiKey, listApiKeys, revokeApiKey } from './api-v1/keys.ts';
import { ruleRoutes } from './api-v1/rules.ts';
import { handleMcpHttp } from './mcp-server.ts';
import { catalogTools } from './mcp-tools/catalog.ts';
import { analyticsTools } from './mcp-tools/analytics.ts';
import { findingTools } from './mcp-tools/findings.ts';
import { pullRequestTools } from './mcp-tools/pull-requests.ts';
import { commentTools } from './mcp-tools/comments.ts';
import { reportTools } from './mcp-tools/reports.ts';
import { reviewTools } from './mcp-tools/reviews.ts';
import type { McpDeps } from './mcp-tools/types.ts';

const demo = process.argv.includes('--demo');
const host = process.env.DASHBOARD_HOST ?? '127.0.0.1';
const port = Number(process.env.DASHBOARD_PORT ?? 4311);
const dashboardHosts = new Set([
  `127.0.0.1:${port}`, `localhost:${port}`, '[::1]:' + port, 'localhost:4310', '127.0.0.1:4310',
  ...(process.env.DASHBOARD_ALLOWED_HOSTS ?? '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean),
]);
/** Live: the Setup page can complete the configuration while the worker runs. */
const isConfigured = () => coordinator.success && github.success;
const publicUrl = process.env.PUBLIC_URL;
if (publicUrl) {
  try {
    dashboardHosts.add(new URL(publicUrl).host.toLowerCase());
  } catch {
    console.warn('PUBLIC_URL is not a valid URL; badge embeds stay disabled.');
  }
}
// Dashboard sign-in (see auth.ts). The account is created in the browser and kept in DATA_DIR;
// DASHBOARD_* variables override it. Anything broken fails closed.
const accountFile = accountPath(dataDir);
let auth = authFromEnv(process.env, { demo, stored: loadAccount(accountFile) });
/** Only while no account exists: printed to the log, never sent over the network. */
const setupCode = auth.kind === 'setup' ? new SetupCode() : undefined;
const secureCookie = process.env.DASHBOARD_HTTPS_PROXY === 'true';
const cookieName = sessionCookieName(secureCookie);
const revokedSessions = new RevokedSessions();
const loginLimiter = new LoginLimiter();
const publicAsset = /^\/assets\/[\w-]+\.(?:css|woff2)$/;
const badgeCache = new BadgeCache();
const dist = resolve('dist');
const stop = new AbortController();
const contentTypes: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };
const idSchema = z.object({ id: z.string().regex(/^[\w-]{1,100}$/) });
const repoSchema = z.object({ owner: z.string(), repo: z.string() });
const settingsSchema = repoSchema.extend({
  mode: z.enum(['preview', 'automatic']).nullish(),
  provider: z.enum(['ollama', 'openai', 'anthropic', 'openai-compatible', 'opencode', 'codex-agent', 'claude-code']).nullish(),
  review: reviewSettingsSchema.nullish(),
});
const knowledgeSchema = repoSchema.extend({ content: z.string().max(30_000) });
const previewSchema = repoSchema.extend({ diff: z.string().trim().min(1).max(40_000) });
// A key the deriver can emit: `area:<path segment>` or `type:<category>`, where either side
// may carry non-ASCII letters (`area:café`). Letters and digits of any script, plus the separators.
const memoryKey = z.string().regex(/^[\p{L}\p{N}.:_-]{1,200}$/u);
const memorySchema = repoSchema.extend({ key: memoryKey, statement: z.string().trim().min(1).max(500) });
const memoryDeleteSchema = repoSchema.extend({ key: memoryKey });
// `0` disables expiry and a non-numeric value falls back to the default, so the body accepts
// anything and `retentionDays` decides; that keeps a junk value from becoming a 500.
const retentionSchema = z.object({ days: z.union([z.number(), z.string()]) });
const chatSchema = z.object({
  question: z.string().trim().min(1).max(8_000),
  findingIndex: z.number().int().min(0).max(11).optional(),
  history: z.array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.string().max(1200) })).max(8).optional(),
});
const apiKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
  expiresInDays: z.union([z.literal(30), z.literal(90), z.literal(365), z.null()]),
  role: z.enum(['VIEWER', 'MEMBER', 'ADMIN']).optional(),
});



async function history() {
  if (demo) return demoJobs;
  if (!isConfigured()) return [];
  const jobs = withPullDetails(await listJobs());
  // The reason a job was filtered, and the reason it failed, are worker data: the
  // coordinator stores the outcome and the fixed error code, not the explanation
  // (P2-03, first-run doctor).
  return jobs.map((job) => {
    const filterReason = loadFilterReason(job.id);
    const failureReason = job.status === 'failed' ? loadFailureReason(job.id) : undefined;
    return {
      ...job,
      ...(filterReason ? { filterReason } : {}),
      ...(failureReason ? { failureReason } : {}),
    };
  });
}

/** Longer than the 10 s coordinator request timeout, so a rerun that timed out has landed or never will. */
const RERUN_SETTLE_MS = 15_000;
const historyPageSize = 20;
// Convex `jobs.history` returns at most the 100 newest jobs.
const historyMaxLimit = 100;

function historyLimit(value: string | null) {
  const parsed = Number(value);
  if (value === null || !Number.isInteger(parsed) || parsed < 1) return historyPageSize;
  return Math.min(parsed, historyMaxLimit);
}

/**
 * The policy in force for a repository, read from the head of its newest review,
 * or from the default branch before the repository's first review.
 */
async function repositoryPolicy(owner: string, repo: string) {
  const jobs = (await history()).filter((job) => repoKey(job.owner, job.repo) === repoKey(owner, repo));
  return policyForRepository({
    owner,
    repo,
    defaults: reviewDefaults(owner, repo),
    jobs,
    repositoryPath: resolve(dataDir, 'git', owner.toLowerCase(), repo.toLowerCase()),
    ...(!demo && isConfigured() ? { defaultBranch: async () => (await defaultBranchHead(owner, repo)).ref } : {}),
  });
}

async function dashboardRepos() {
  if (demo) return demoJobs;
  if (!isConfigured()) return [];
  return installedRepositories().catch(() => history());
}

/** `/v1` and `/mcp` read the same repository list the dashboard shows. */
const apiRepositories = async () => (await dashboardRepos() as V1Repository[]).map(({ owner, repo, repositoryId }) => ({ owner, repo, repositoryId }));

// Interrupted creations from before this start can never finish, so they are marked failed first.
failInterruptedCreatedReviews();
// Demo mode refuses review creation before any record is written; the created-review reads still answer.
const reviewCreate = demo
  ? refusedReviewCreateRoutes()
  : reviewCreateRoutes({
      repositories: apiRepositories,
      checkout: (input) => checkoutCommits(input, (request) => fetchCommitsIntoClone(request.owner, request.repo, request.shas, request.signal)),
      review: runCommitReview,
      applyDiff: applyDiffOnBase,
      pullRequest: (input) => pullRequestForReview(input.owner, input.repo, input.number),
    });

const v1Routes = [
  ...apiV1Routes({ repositories: apiRepositories }),
  ...ruleRoutes(),
  ...reviewCreate,
  ...reviewRoutes({ jobs: history }),
  ...reviewSettingsRoutes({ repositories: apiRepositories }),
];

/** The `/mcp` tools read the same repository and job lists as `/v1`. */
const mcpDeps: McpDeps = { repositories: apiRepositories, jobs: history };
const mcpTools = [...reviewTools(mcpDeps), ...catalogTools(mcpDeps), ...settingsTools(mcpDeps), ...analyticsTools(mcpDeps), ...findingTools(mcpDeps), ...pullRequestTools(mcpDeps), ...reportTools(mcpDeps),
  // Demo mode never contacts GitHub, so no later commit can mark a demo comment addressed.
  ...commentTools({ ...mcpDeps, commitFiles: demo ? async () => [] : pullRequestCommitFiles, fileChangedSince: demo ? async () => false : fileChangedSince })];

function getRepo(repositories: Array<{ owner: string; repo: string }>, owner: string, repo: string) {
  const match = repositories.find((entry) => repoKey(entry.owner, entry.repo) === repoKey(owner, repo));
  if (!match) throw new WorkerError('repository_not_found');
  return settingsFor(match.owner, match.repo);
}

/** HTTP and queued reviews share the same worker-local Flowcheck composition. */
const flowcheckService = demo
  ? new FlowcheckService({ root: join(dataDir, 'flowcheck'), simulate: true })
  : getFlowcheckService();
flowcheckService.migrateLegacySettings();

const flowcheck: FlowcheckRoutesDeps = {
  store: flowcheckService.store,
  evidence: flowcheckService.evidence,
  findDraftHash: async (owner, repo, flowId) => flowcheckService.store.findCandidateHash(owner, repo, flowId),
  startRun: (input) => flowcheckService.startRun(input),
  startOnDemandRun: (input) => flowcheckService.startOnDemandRun(input),
  sandbox: {
    status: () => flowcheckService.sandbox.status(),
    startBuild: () => {
      if (demo) return false;
      flowcheckService.sandbox.build().catch((error: unknown) => console.error(`Flowcheck sandbox image build failed: ${redact(errorDetail(error))}`));
      return true;
    },
  },
};

/** The Flowcheck dashboard API. flowcheck-routes.ts holds the rules; this maps them to HTTP. */
async function flowcheckApi(req: IncomingMessage, res: ServerResponse, url: URL) {
  const method = req.method ?? '';
  const route = flowcheckRouteFor(method, url.pathname);
  const administrative = /^\/api\/flowcheck\/(?:settings|author-preferences|environment|journeys|proposals)(?:\/|$)/.test(url.pathname);
  if (!route && !administrative) return respond(res, 404, { error: 'route_not_found' });
  if (demo && method === 'POST' && ['/api/flowcheck/runs', '/api/flowcheck/environment/build', '/api/flowcheck/environment/simulate'].includes(url.pathname)) {
    return respond(res, 409, { error: 'demo_read_only' });
  }
  const query = Object.fromEntries(url.searchParams);
  const approvedBy = auth.kind === 'password' ? auth.username : 'dashboard';
  // Only environment configuration needs a larger envelope for a 100,000-character script.
  const body = method === 'GET' || method === 'HEAD'
    ? undefined
    : await parseBody(req, z.unknown(), method === 'PUT' && url.pathname === '/api/flowcheck/environment' ? 1_048_576 : 128_000);
  const administered = await flowcheckService.api({ method, path: url.pathname, query, body, actor: approvedBy });
  if (administered) return respond(res, administered.status, administered.body);
  if (!route) return respond(res, 404, { error: 'route_not_found' });
  const { params } = route;
  let outcome: RouteResult;
  switch (route.handler) {
    case 'listRunsHandler': outcome = await listRunsHandler(flowcheck, query); break;
    case 'listCandidatesHandler': outcome = await listCandidatesHandler(flowcheck, query); break;
    case 'approvalsHandler': outcome = await approvalsHandler(flowcheck, query); break;
    case 'runHandler': outcome = await runHandler(flowcheck, params.id); break;
    case 'manualRunHandler': outcome = await manualRunHandler(flowcheck, body); break;
    case 'onDemandRunHandler': outcome = await onDemandRunHandler(flowcheck, body); break;
    case 'approveHandler': outcome = await approveHandler(flowcheck, body, approvedBy); break;
    case 'revokeHandler': outcome = await revokeHandler(flowcheck, body); break;
    case 'sandboxStatusHandler': outcome = await sandboxStatusHandler(flowcheck); break;
    case 'sandboxBuildHandler': outcome = sandboxBuildHandler(flowcheck); break;
    case 'artifactHandler': {
      outcome = await artifactHandler(flowcheck, params.id, params.name);
      if (outcome.status !== 200) break;
      // The dashboard links to artifacts, so the bytes are streamed with byte-range support. The file path stays
      // on the worker; sendEvidenceFile closes the handle on completion, abort and error.
      const { file, contentType } = outcome.body as { file: string; contentType: string };
      const opened = await openEvidenceFile(file).catch(() => undefined);
      if (!opened) return respond(res, 404, { error: 'artifact_not_found' });
      await sendEvidenceFile(req, res, opened, contentType);
      return;
    }
    default: return respond(res, 404, { error: 'route_not_found' });
  }
  return respond(res, outcome.status, outcome.body);
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const path = url.pathname;
  const method = req.method;
  if (method !== 'GET' && req.headers.origin !== url.origin) return respond(res, 403, { error: 'invalid_origin' });
  // The Setup page's routes: same session and origin rules as the rest of the API.
  if (await setup.api(req, res, url)) return;
  if (path === '/api/api-keys' && method === 'GET') return respond(res, 200, { keys: listApiKeys() });
  if (path === '/api/api-keys' && method === 'POST') {
    const { name, expiresInDays, role } = await parseBody(req, apiKeySchema);
    // The body can arrive long after the gate ran, so a session signed out meanwhile must not mint a key.
    if (auth.kind === 'password' && !currentSession(req)) return respond(res, 401, { error: 'unauthenticated' });
    return respond(res, 201, createApiKey({ name, expiresInDays, role, creator: auth.kind === 'password' ? auth.username : 'dashboard' }));
  }
  const apiKeyMatch = /^\/api\/api-keys\/([\w-]{1,100})$/.exec(path);
  if (apiKeyMatch && method === 'DELETE') {
    if (!revokeApiKey(apiKeyMatch[1]!)) return respond(res, 404, { error: 'api_key_not_found' });
    res.writeHead(204);
    res.end();
    return;
  }
  if (path.startsWith('/api/flowcheck/')) return await flowcheckApi(req, res, url);
  if (method === 'GET' && path === '/api/analytics') {
    try {
      const load = demo ? (job: Job) => (job.findingCount ? demoReview(job) : undefined) : undefined;
      return respond(res, 200, analyticsReport(await history(), Object.fromEntries(url.searchParams), new Date(), load));
    } catch (error) {
      if (error instanceof z.ZodError) return respond(res, 400, { error: 'invalid_request', message: invalidQueryMessage(error) });
      if (error instanceof RangeError) return respond(res, 400, { error: 'invalid_request', message: error.message });
      throw error;
    }
  }
  if (method === 'GET' && path === '/api/security') {
    const load = demo ? (job: Job) => (job.findingCount ? demoReview(job) : undefined) : undefined;
    return respond(res, 200, securityOverviewReport(await history(), new Date(), load));
  }
  if (method === 'GET' && path === '/api/history') {
    const limit = historyLimit(url.searchParams.get('limit'));
    let coordinatorUnavailable = false;
    const jobs = await history().catch((error: unknown) => {
      if (!(error instanceof WorkerError) || error.code !== 'convex_request_failed') throw error;
      coordinatorUnavailable = true;
      return [];
    });
    const page = jobs.slice(0, limit);
    // Older pages change rarely, so their PR summaries are cached longer to bound GitHub API use while polling.
    const enriched = demo ? page : await Promise.all(page.map(async (job, index) => {
      const summaryTtl = index < historyPageSize ? 60_000 : 600_000;
      let summary = await pullRequestSummary(job, summaryTtl).catch(() => undefined);
      if (summary && summary.lifecycle.pullState !== (job.pullState ?? 'open')) {
        summary = await pullRequestSummary(job, summaryTtl, true).catch(() => undefined);
      }
      let pullState = job.pullState ?? 'open';
      let mergedAt: string | null = null;
      let cancelledByLifecycle = false;
      if (summary?.lifecycle.pullState === pullState) mergedAt = summary.lifecycle.mergedAt ?? null;
      if (summary && summary.lifecycle.pullState !== pullState) {
        if (summary.lifecycle.pullState === 'open' && (job.pullState === 'closed' || job.pullState === 'merged')) {
          const reopened = projectOpenStatus(job, summary.lifecycle);
          if (reopened) {
            const result = await request<{ ok: boolean }>('enqueue', reopened).catch(() => ({ ok: false }));
            if (result.ok) { pullState = 'open'; mergedAt = null; }
          }
        } else if (summary.lifecycle.pullState !== 'open') {
          const closed = projectClosedStatus(job, summary.lifecycle);
          if (closed) {
            const result = await request<{ ok: boolean }>('close', closed).catch(() => ({ ok: false }));
            if (result.ok) {
              pullState = summary.lifecycle.pullState;
              mergedAt = summary.lifecycle.mergedAt ?? null;
              cancelledByLifecycle = job.status === 'queued' || job.status === 'running';
              cancelActiveReviewForPull(closed.repositoryId, closed.number);
            }
          }
        }
      }
      const progress = reviewProgress(job);
      const { lifecycle, ...summaryFields } = summary ?? {};
      const durablePreview = job.status === 'completed' && !job.reviewId && (job.findingCount ?? 0) > 0 && isDurablePreview(runKey(job));
      return {
        ...job,
        ...(summary ? summaryFields : {}),
        ...(lifecycle ? { pullState, mergedAt } : {}),
        ...(cancelledByLifecycle ? { status: 'cancelled', updatedAt: Date.now() } : {}),
        ...(progress ? { progress } : {}),
        // Running in Convex with no progress on this worker: the lease belongs to a worker
        // that stopped (this worker reviews one job at a time). It waits to be claimed again,
        // so the dashboard says Waiting, not Reviewing. With several workers, each dashboard
        // shows the jobs its peers run this way too.
        ...(job.status === 'running' && !progress && !cancelledByLifecycle ? { idle: true } : {}),
        ...(durablePreview ? { durablePreview } : {}),
      };
    }));
    return respond(res, 200, {
      jobs: enriched, hasMore: jobs.length > limit,
      worker: {
        mode: defaultMode, provider: defaultProvider, active: (demo || isConfigured()) && !coordinatorUnavailable,
        configured: isConfigured(), demo, ...(coordinatorUnavailable ? { coordinatorUnavailable } : {}),
        ...(auth.kind === 'password' ? { signedIn: auth.username } : {}),
      },
    });
  }
  if (method === 'GET' && path === '/api/stats') {
    // Stage timings are measured and stored on this worker (P2-01). Percentiles
    // are nearest-rank, so every number is one review's real measurement.
    const summary = demo ? summarizeTimings(demoTimings) : timingStats();
    return respond(res, 200, { ...summary, slowMs: slowReviewMs, window: demo ? demoTimings.length : 200, demo });
  }
  if (method === 'POST' && path === '/api/policy/preview') {
    // The rule tester answers from the policy alone, with no model call (P2-06).
    const { owner, repo, diff } = await parseBody(req, previewSchema);
    let policy: ReviewPolicy | undefined;
    try {
      policy = demo ? await demoPolicy(reviewDefaults(owner, repo)) : await repositoryPolicy(owner, repo);
    } catch (error) {
      // The reason is worker-side and carries no configuration content.
      const reason = error instanceof WorkerError ? error.detail ?? error.code : 'the repository configuration could not be read';
      console.warn(`The rule tester could not read ${owner}/${repo}: ${redact(errorDetail(error))}`);
      return respond(res, 409, { error: 'preview_unavailable', reason });
    }
    if (!policy) return respond(res, 409, { error: 'preview_unavailable' });
    return respond(res, 200, policyPreview(policy, diff));
  }
  if (method === 'GET' && path === '/api/settings') {
    const repos = new Map((await dashboardRepos()).map(({ owner, repo }) => [repoKey(owner, repo), settingsFor(owner, repo)]));
    return respond(res, 200, { providers: demo ? providers.map((item) => ({ ...item, available: item.id !== 'codex-agent' && item.id !== 'claude-code' })) : providers, repositories: [...repos.values()], organizationReview: organizationReviewSettings() });
  }
  if (method === 'PATCH' && path === '/api/settings') {
    // Custom context alone may carry several entries of 102,400 bytes each.
    const { owner, repo, provider, mode, review } = await parseBody(req, settingsSchema, 1_000_000);
    // `*` and `*` names the organization defaults, which carry review settings only.
    if (owner === '*' && repo === '*') {
      if (review === undefined || mode !== undefined || provider !== undefined) throw new WorkerError('invalid_request');
      saveOrganizationReviewSettings(review ?? undefined);
      return respond(res, 200, { organizationReview: organizationReviewSettings() });
    }
    const settings = getRepo(await dashboardRepos(), owner, repo);
    if (provider && !demo && !providers.some((entry) => entry.id === provider && entry.available)) {
      throw new WorkerError('provider_unavailable');
    }
    const updated = {
      ...settings,
      mode: mode === null ? undefined : mode ?? settings.mode,
      provider: provider === null ? undefined : provider ?? settings.provider,
      review: review === null ? undefined : review ?? settings.review,
    };
    saveSettings(updated);
    return respond(res, 200, updated);
  }
  if (path === '/api/knowledge' && method === 'GET') {
    const { owner, repo } = getRepo(await dashboardRepos(), url.searchParams.get('owner') ?? '', url.searchParams.get('repo') ?? '');
    return respond(res, 200, { content: getKnowledge(owner, repo), overview: getOverview(owner, repo) });
  }
  if (path === '/api/knowledge' && method === 'PUT') {
    const payload = await parseBody(req, knowledgeSchema);
    const { owner, repo } = getRepo(await dashboardRepos(), payload.owner, payload.repo);
    setKnowledge(owner, repo, payload.content);
    return respond(res, 200, { ok: true });
  }
  if (path === '/api/memory' && method === 'GET') {
    const { owner, repo } = getRepo(await dashboardRepos(), url.searchParams.get('owner') ?? '', url.searchParams.get('repo') ?? '');
    // Newest observations first; the dashboard only ever shows the recent half of a busy repo.
    return respond(res, 200, { preferences: listPreferences(repoKey(owner, repo)), findings: listFindingStates(repoKey(owner, repo)).slice(0, 200) });
  }
  if (path === '/api/memory' && method === 'PATCH') {
    const { owner, repo, key, statement } = await parseBody(req, memorySchema);
    const { owner: knownOwner, repo: knownRepo } = getRepo(await dashboardRepos(), owner, repo);
    const name = repoKey(knownOwner, knownRepo);
    // Editing a statement keeps the evidence count it was derived from; a hand-written statement starts at zero.
    // `manual` makes it sticky: the next review merges derived statements around it instead of overwriting it.
    const evidence = listPreferences(name).find((pref) => pref.key === key)?.evidence ?? 0;
    savePreferences(name, [{ key, statement, evidence, manual: true }]);
    return respond(res, 200, listPreferences(name).find((pref) => pref.key === key) ?? { key, statement, evidence, manual: true, updatedAt: Date.now() });
  }
  if (path === '/api/memory' && method === 'DELETE') {
    const { owner, repo, key } = await parseBody(req, memoryDeleteSchema);
    const { owner: knownOwner, repo: knownRepo } = getRepo(await dashboardRepos(), owner, repo);
    deletePreference(repoKey(knownOwner, knownRepo), key);
    return respond(res, 200, { ok: true });
  }
  if (path === '/api/repo-data' && method === 'DELETE') {
    const { owner, repo } = await parseBody(req, repoSchema);
    const { owner: knownOwner, repo: knownRepo } = getRepo(await dashboardRepos(), owner, repo);
    const name = repoKey(knownOwner, knownRepo);
    const counts = deleteRepositoryData(name);
    // Both indexes hold source excerpts — the semantic one embedded chunks, the keyword one
    // the FTS5 text — so they go with the rest of the repository's data.
    await removeIndexFiles(semanticIndexPath(knownOwner, knownRepo));
    await removeIndexFiles(keywordIndexPath(knownOwner, knownRepo));
    return respond(res, 200, counts);
  }
  if (path === '/api/retention' && method === 'GET') {
    // The window a review would actually honour: the dashboard's stored setting, else the
    // environment fallback `jobs.ts` uses.
    return respond(res, 200, { days: retentionDays(getWorkerSetting('retentionDays') ?? process.env.REVIEW_RETENTION_DAYS) });
  }
  if (path === '/api/retention' && method === 'PATCH') {
    const { days } = await parseBody(req, retentionSchema);
    const parsed = retentionDays(String(days));
    setWorkerSetting('retentionDays', String(parsed));
    return respond(res, 200, { days: parsed });
  }
  if (method === 'GET' && path.startsWith('/api/reviews/') && path.endsWith('/files')) {
    // The reviewed diff is persisted on this worker and served here, never from Convex (P1-01).
    const id = path.slice('/api/reviews/'.length, -'/files'.length);
    const job = (await history()).find((item) => item.id === id);
    if (!job) return respond(res, 404, { error: 'job_not_found' });
    const result = demo && job.status === 'completed' ? demoReview(job) : loadReview(runKey(job));
    if (!result) return respond(res, 404, { error: 'review_not_found' });
    return respond(res, 200, reviewFiles(result));
  }
  if (method === 'GET' && /^\/api\/reviews\/[\w-]{1,100}\/live$/.test(path)) {
    const id = path.slice('/api/reviews/'.length, -'/live'.length);
    const job = (await history()).find((item) => item.id === id);
    if (!job) return respond(res, 404, { error: 'job_not_found' });
    return respond(res, 200, liveModelSnapshotForJob(job));
  }
  if (method === 'GET' && path.startsWith('/api/reviews/')) {
    const job = (await history()).find(({ id }) => path === '/api/reviews/' + id);
    const result = job && (demo && job.status === 'completed' ? demoReview(job) : loadReview(runKey(job)));
    if (!result) return respond(res, 404, { error: 'review_not_found' });
    // The diff can be tens of kilobytes, so the review detail leaves it out and the viewer asks /files.
    const { diff: _diff, ...detail } = result;
    return respond(res, 200, {
      ...detail, findings: result.findings.map((item) => ({ ...item, detail: item.body })),
      outsideDiff: result.outsideDiff.map((item) => ({ ...item, detail: item.body })),
    });
  }
  if (method === 'GET' && path.startsWith('/api/merge-status/')) {
    const id = path.slice('/api/merge-status/'.length);
    const job = (await history()).find((item) => item.id === id);
    if (!job) return respond(res, 404, { error: 'job_not_found' });
    if (demo) {
      return respond(res, 200, {
        title: job.title,
        author: job.author,
        state: 'open', draft: false, mergeable: job.number !== 142, mergeState: job.number === 142 ? 'unstable' : 'clean',
        baseBranch: 'main', headBranch: `feature/pr-${job.number}`, headSha: job.head,
        additions: 52, deletions: 14, changedFiles: 4,
        checks: [
          { name: 'Unit tests', status: 'completed', conclusion: 'success', url: `https://github.com/${job.owner}/${job.repo}/actions` },
          ...(job.number === 142 ? [{ name: 'Payment contract', status: 'completed', conclusion: 'failure', url: `https://github.com/${job.owner}/${job.repo}/actions` }] : []),
        ], checkedAt: Date.now(), demo: true,
      });
    }
    const status = await pullMergeStatus(job);
    if (job.pullState !== 'closed' && job.pullState !== 'merged') {
      const closed = projectClosedStatus(job, status);
      if (closed) {
        const result = await request<{ ok: boolean }>('close', closed).catch(() => ({ ok: false }));
        if (result.ok) cancelActiveReviewForPull(closed.repositoryId, closed.number);
      }
    }
    return respond(res, 200, status);
  }
  if (method === 'POST' && path.startsWith('/api/reviews/') && path.endsWith('/tour')) {
    const id = path.slice('/api/reviews/'.length, -'/tour'.length);
    await parseBody(req, z.object({}).strict());
    const job = (await history()).find((item) => item.id === id && item.status === 'completed');
    if (!job) return respond(res, 404, { error: 'job_not_found' });
    const review = demo ? demoReview(job) : loadReview(runKey(job));
    if (!review) return respond(res, 404, { error: 'review_not_found' });
    if (demo) {
      const groups = new Map<string, Array<(typeof review.outsideDiff)[number]>>();
      for (const finding of [...review.findings, ...review.outsideDiff]) {
        const group = groups.get(finding.path) ?? [];
        group.push(finding);
        groups.set(finding.path, group);
      }
      const tour = [
        `## PR #${job.number} · ${job.owner}/${job.repo}`,
        review.summary,
        ...[...groups].map(([file, findings]) => `### ${file}\n${findings.map((item) => `- ${item.title} (${item.severity}, line ${item.line}): ${item.body}`).join('\n')}`),
        groups.size ? '' : 'No files have actionable findings in this demo review.',
      ].filter(Boolean).join('\n\n');
      return respond(res, 200, { tour, demo: true });
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    try {
      const tour = await answerForReview(job, review, { tour: true }, controller.signal);
      return respond(res, 200, { tour });
    } catch (error) {
      if (error instanceof WorkerError && error.code === 'stale_revision') return respond(res, 409, { error: 'stale_revision' });
      return respond(res, 503, { error: 'tour_unavailable' });
    } finally {
      clearTimeout(timeout);
    }
  }
  if (method === 'POST' && path.startsWith('/api/reviews/') && path.endsWith('/chat')) {
    const id = path.slice('/api/reviews/'.length, -'/chat'.length);
    const { question, history: turns, findingIndex } = await parseBody(req, chatSchema);
    const job = (await history()).find((item) => item.id === id && item.status === 'completed');
    if (!job) return respond(res, 404, { error: 'job_not_found' });
    const review = demo ? demoReview(job) : loadReview(runKey(job));
    if (!review) return respond(res, 404, { error: 'review_not_found' });
    if (demo) {
      const findings = [...review.findings, ...review.outsideDiff];
      const focused = findingIndex === undefined ? undefined : findings[findingIndex];
      const answer = focused
        ? `**${focused.title}** (\`${focused.path}:${focused.line}\`)\n\n${focused.body}${focused.suggestion ? `\n\n**Suggested fix:** ${focused.suggestion}` : ''}`
        : `${review.summary}${findings.length ? `\n\nFindings to review:\n\n${findings.map((item) => `- **${item.severity.toUpperCase()}** — ${item.title} (\`${item.path}:${item.line}\`)`).join('\n')}` : ''}`;
      return respond(res, 200, { answer, demo: true });
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120_000);
    try {
      const answer = await answerForReview(job, review, { question, history: turns, selectedFinding: findingIndex }, controller.signal);
      return respond(res, 200, { answer });
    } catch (error) {
      if (error instanceof WorkerError && error.code === 'stale_revision') return respond(res, 409, { error: 'stale_revision' });
      return respond(res, 503, { error: 'chat_unavailable' });
    } finally {
      clearTimeout(timeout);
    }
  }
  if (method === 'POST' && path === '/api/rerun') {
    const { id } = await parseBody(req, idSchema);
    if (demo) {
      const job = demoJobs.find((item) => item.id === id);
      if (!job) return respond(res, 404, { error: 'job_not_found' });
      if (job.pullState === 'closed' || job.pullState === 'merged') return respond(res, 409, { error: 'pull_request_closed' });
      job.status = 'queued';
      job.updatedAt = Date.now();
      job.errorCode = undefined;
      job.findingCount = undefined;
      job.reviewId = undefined;
      job.generation += 1;
    } else {
      // A rerun starts from a clean diagnostic slate; a stale reason would
      // describe the previous attempt on the next result.
      clearFailureReason(id);
      // A redelivered event can leave a trigger for a head that queued nothing; a person's rerun must not consume it.
      const job = (await history()).find((item) => item.id === id);
      // It is taken before the job can be claimed, and put back for a still-queued job only when the rerun was
      // rejected: after a lost response the job may already be queued as this person's rerun.
      const stale = job && takeReviewTrigger(job);
      const restore = () => { if (job && stale) saveReviewTrigger({ ...job, trigger: stale }); };
      try {
        if (await request<boolean>('rerun', { id }) === false) restore();
      } catch (error) {
        if (rerunRejected(error)) restore();
        else if (job !== undefined && stale) {
          // After a timeout the rerun may still be committing. Once the request could no longer be in flight the job is read
          // again, off the request path: unchanged means no rerun was queued, so the trigger goes back.
          const timer = setTimeout(() => {
            rerunNotApplied(job, history)
              .then((untouched) => { if (untouched) restore(); })
              .catch((failure) => console.warn(`The automatic trigger of a timed-out rerun could not be restored: ${redact(errorDetail(failure))}`));
          }, RERUN_SETTLE_MS);
          timer.unref();
        }
        throw error;
      }
    }
    return respond(res, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/publish') {
    const { id } = await parseBody(req, idSchema);
    const job = (await history()).find((item) => item.id === id && item.status === 'completed');
    if (!job || !job.findingCount || job.pullState === 'closed' || job.pullState === 'merged') return respond(res, 409, { error: 'job_changed' });
    if (demo) {
      job.reviewId = 5000;
    } else {
      const result = loadReview(runKey(job));
      if (!result) return respond(res, 404, { error: 'review_not_found' });
      if (result.durablePreview) return respond(res, 409, { error: 'preview_not_publishable' });
      const reviewId = await publishReview(job, result, async () => {
        const fresh = (await history()).find((item) => item.id === id);
        if (!fresh || fresh.generation !== job.generation || fresh.status !== 'completed') throw new WorkerError('job_changed');
      });
      await request('published', { id, generation: job.generation, reviewId });
    }
    return respond(res, 200, { ok: true });
  }
  respond(res, 404, { error: 'route_not_found' });
}

/**
 * Deletes an SQLite index and the journal files that sit beside it.
 *
 * A WAL can hold committed rows the main file never received — an unclean shutdown leaves
 * exactly that — so removing only `foo.sqlite` would keep indexed source excerpts on disk
 * while the route reports success. The sidecars go with it.
 */
async function removeIndexFiles(path: string) {
  for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
    await rm(file, { force: true });
  }
}


async function webhook(req: IncomingMessage, res: ServerResponse) {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret || !github.success || req.method !== 'POST') return respond(res, 404, { error: 'route_not_found' });
  const bytes = await rawBody(req, 1_048_576);
  const outcome = await receiveWebhook({
    bytes,
    event: req.headers['x-github-event'] as string | null,
    signature: req.headers['x-hub-signature-256'] as string ?? '',
    secret,
    allowedInstallationId: github.data.installationId,
    onPullClosed: (pull) => void learnFromClosedPull(pull).catch((error) => {
      console.warn(`What was left on ${pull.owner}/${pull.repo}#${pull.number} could not be read (${redact(errorDetail(error))}).`);
    }),
    onReviewEvent: saveReviewTrigger,
    onReviewInstructions: saveReviewInstructions,
  });
  if ('accessChanged' in outcome) forgetInstalledRepositories();
  if (outcome.status === 204) {
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
    return;
  }
  return respond(res, outcome.status, { error: 'invalid_webhook' });
}

/**
 * A public, unauthenticated badge for one review (P1-10). It carries the verdict,
 * the finding count and the highest P-level, never a path or any source text.
 */
async function badge(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (req.method !== 'GET') return respond(res, 405, { error: 'method_not_allowed' });
  const match = /^\/badge\/([\w.-]+)\/([\w.-]+)\/([1-9]\d{0,8})\.svg$/.exec(url.pathname);
  if (!match || ['.', '..'].includes(match[1]) || ['.', '..'].includes(match[2])) return respond(res, 404, { error: 'review_not_found' });
  const [, owner, repo, number] = match;
  const key = repoKey(owner, repo) + '/' + number;
  const cached = badgeCache.get(key);
  if (cached) {
    if (req.headers['if-none-match'] === cached.etag) {
      res.writeHead(304, { 'cache-control': 'public, max-age=60', etag: cached.etag });
      res.end();
      return;
    }
    res.writeHead(200, {
      'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=60',
      etag: cached.etag, 'x-content-type-options': 'nosniff',
    });
    res.end(cached.body);
    return;
  }
  // A review writes its badge facts to the worker store, so an old badge keeps
  // working even after the coordinator's 100-job history window has moved on.
  let facts = demo ? undefined : loadBadge(owner, repo, Number(number));
  if (!facts) {
    const job = reviewJobFor(await history(), owner, repo, Number(number));
    const result = job && (demo ? demoReview(job) : loadReview(runKey(job)));
    if (!result) return respond(res, 404, { error: 'review_not_found' });
    facts = badgeFacts(result);
  }
  const value = {
    body: renderBadge(facts),
    etag: `"${facts.verdict}-${facts.findings}-${facts.highest ?? 'none'}"`,
  };
  badgeCache.set(key, value);
  if (req.headers['if-none-match'] === value.etag) {
    res.writeHead(304, { 'cache-control': 'public, max-age=60', etag: value.etag });
    res.end();
    return;
  }
  res.writeHead(200, {
    'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=60',
    etag: value.etag, 'x-content-type-options': 'nosniff',
  });
  res.end(value.body);
}

function currentSession(req: IncomingMessage) {
  const mode = auth;
  if (mode.kind !== 'password') return undefined;
  const session = readSession(mode, readCookie(req.headers.cookie, cookieName));
  return session && !revokedSessions.has(session.nonce) ? session : undefined;
}

/** A state-changing account request must come from this origin. */
function sameOrigin(req: IncomingMessage, url: URL) {
  const origin = req.headers.origin;
  if (origin && origin !== 'null') return origin === url.origin;
  // A form POST under `referrer-policy: no-referrer` may send `Origin: null`; the
  // browser-set Sec-Fetch-Site header still proves the request came from this page.
  return req.headers['sec-fetch-site'] === 'same-origin';
}

/** Read per request, like index.html itself, so a rebuild's new hashed name is picked up. */
async function signInStylesheet() {
  return stylesheetFrom(await readFile(resolve(dist, 'index.html'), 'utf8').catch(() => undefined));
}

async function sendPage(res: ServerResponse, status: number, render: (stylesheet: string | undefined) => string, headers: Record<string, string> = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    // Keep the Origin header on the form POST (no-referrer can turn it into "null").
    'referrer-policy': 'same-origin',
    ...headers,
  });
  res.end(render(await signInStylesheet()));
}

function redirect(res: ServerResponse, location: string, headers: Record<string, string> = {}) {
  res.writeHead(303, { location, 'cache-control': 'no-store', ...headers });
  res.end();
}

function signedInCookie(mode: PasswordMode) {
  return sessionCookie(cookieName, issueSession(mode), Math.floor(mode.sessionMs / 1000), secureCookie);
}

async function readForm(req: IncomingMessage) {
  if (!req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) throw new WorkerError('invalid_request');
  return new URLSearchParams((await rawBody(req, 8_192)).toString('utf8'));
}

type Outcome = { status: number; error: string; retryAfter?: string } | { status: 'ok' };
const error = (status: number, text: string): Outcome => ({ status, error: text });

/**
 * Runs one credential check (sign-in, setup code, current password) under the shared
 * limit: 10 failures in 15 minutes pause all of them, and only one runs at a time.
 */
async function limited(check: () => Promise<Outcome>): Promise<Outcome> {
  const waitMs = loginLimiter.retryAfterMs();
  if (waitMs > 0) {
    const minutes = Math.ceil(waitMs / 60_000);
    return { status: 429, error: `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`, retryAfter: String(Math.ceil(waitMs / 1000)) };
  }
  if (!loginLimiter.tryAcquire()) return { status: 429, error: 'Another attempt is being checked. Try again in a moment.', retryAfter: '2' };
  try {
    return await check();
  } finally {
    loginLimiter.release();
  }
}

function newPasswordProblem(password: string, confirm: string) {
  return passwordProblem(password) ?? (password === confirm ? undefined : 'The two passwords do not match.');
}

/** `/login`: the sign-in form. */
async function loginRoute(req: IncomingMessage, res: ServerResponse, url: URL) {
  const mode = auth;
  const next = safeNext(url.searchParams.get('next'));
  if (mode.kind === 'setup') {
    if (req.method === 'GET') return redirect(res, '/setup' + (next === '/' ? '' : '?next=' + encodeURIComponent(next)));
    return respond(res, 409, { error: 'setup_required' });
  }
  if (mode.kind !== 'password') return respond(res, 404, { error: 'route_not_found' });
  if (req.method === 'GET') {
    if (currentSession(req)) return redirect(res, next);
    return await sendPage(res, 200, (stylesheet) => signInPage({ stylesheet, next }));
  }
  if (req.method !== 'POST') return respond(res, 405, { error: 'method_not_allowed' });
  if (!sameOrigin(req, url)) return respond(res, 403, { error: 'invalid_origin' });
  const form = await readForm(req);
  const username = (form.get('username') ?? '').trim().slice(0, 64);
  const password = form.get('password') ?? '';
  const destination = safeNext(form.get('next'));
  const outcome = await limited(async () => {
    // The password is always checked, so a wrong username takes as long as a wrong password.
    const passwordValid = await verifyPassword(password, mode.passwordHash);
    if (constantTimeEqual(username, mode.username) && passwordValid) return { status: 'ok' };
    loginLimiter.fail();
    console.warn('Dashboard sign-in failed.');
    return error(401, 'The username or password is wrong.');
  });
  if (outcome.status !== 'ok') {
    return await sendPage(res, outcome.status, (stylesheet) => signInPage({ stylesheet, next: destination, username, message: { tone: 'error', text: outcome.error } }), outcome.retryAfter ? { 'retry-after': outcome.retryAfter } : {});
  }
  loginLimiter.succeed();
  redirect(res, destination, { 'set-cookie': signedInCookie(mode) });
}

/** `/setup`: create the first account with the one-time code from the worker log. */
async function setupRoute(req: IncomingMessage, res: ServerResponse, url: URL) {
  const mode = auth;
  if (mode.kind === 'password') {
    // Setup is refused for good once an account exists.
    if (req.method === 'GET') return redirect(res, '/login');
    return respond(res, 409, { error: 'account_exists' });
  }
  if (mode.kind !== 'setup' || !setupCode) return respond(res, 404, { error: 'route_not_found' });
  const next = safeNext(url.searchParams.get('next'));
  if (req.method === 'GET') {
    if (!setupCode.usable()) return await sendPage(res, 410, (stylesheet) => setupPage({ stylesheet, next, expired: true }));
    return await sendPage(res, 200, (stylesheet) => setupPage({ stylesheet, next }));
  }
  if (req.method !== 'POST') return respond(res, 405, { error: 'method_not_allowed' });
  if (!sameOrigin(req, url)) return respond(res, 403, { error: 'invalid_origin' });
  const form = await readForm(req);
  const code = form.get('code') ?? '';
  const username = (form.get('username') ?? '').trim();
  const password = form.get('password') ?? '';
  const confirm = form.get('confirm') ?? '';
  const destination = safeNext(form.get('next'));
  if (!setupCode.usable()) return await sendPage(res, 410, (stylesheet) => setupPage({ stylesheet, next: destination, expired: true }));
  let created: PasswordMode | undefined;
  const outcome = await limited(async () => {
    if (auth.kind !== 'setup') return error(409, 'An account already exists. Sign in instead.');
    if (!setupCode.matches(code)) {
      loginLimiter.fail();
      console.warn('Dashboard setup was tried with a wrong or expired setup code.');
      return error(401, 'The setup code is wrong. Copy it from the worker log.');
    }
    if (!usernamePattern.test(username)) return error(400, `That username will not work. ${usernameRule}`);
    const problem = newPasswordProblem(password, confirm);
    if (problem) return error(400, problem);
    const account = { username, passwordHash: await hashPassword(password), sessionSecret: newSessionSecret() };
    if (!createAccount(accountFile, account)) return error(409, 'An account already exists. Sign in instead.');
    setupCode.consume();
    loginLimiter.succeed();
    const next = authFromEnv(process.env, { demo, stored: loadAccount(accountFile) });
    auth = next;
    if (next.kind !== 'password') return error(500, 'The account was saved but could not be read back. Check the worker log.');
    created = next;
    console.info(`Dashboard account "${username}" created in ${accountFile}. The setup code is used up.`);
    return { status: 'ok' };
  });
  if (outcome.status === 'ok' && created) return redirect(res, destination, { 'set-cookie': signedInCookie(created) });
  if (outcome.status === 409) return respond(res, 409, { error: 'account_exists' });
  const failure = outcome.status === 'ok' ? { status: 500, error: 'Setup failed.' } : outcome;
  await sendPage(res, failure.status, (stylesheet) => setupPage({ stylesheet, next: destination, username, message: { tone: 'error', text: failure.error } }), 'retryAfter' in failure && failure.retryAfter ? { 'retry-after': failure.retryAfter } : {});
}

/** `/account/password`: change the password of the browser-created account. */
async function changePasswordRoute(req: IncomingMessage, res: ServerResponse, url: URL) {
  const mode = auth;
  if (mode.kind === 'open' || mode.kind === 'external') return respond(res, 404, { error: 'route_not_found' });
  if (mode.kind !== 'password' || !currentSession(req)) return await refuse(req, res, url);
  const page = (status: number, message?: PageMessage, headers: Record<string, string> = {}) =>
    sendPage(res, status, (stylesheet) => changePasswordPage({ stylesheet, username: mode.username, managedByEnv: mode.source === 'env', message }), headers);
  if (req.method === 'GET') {
    return await page(200, url.searchParams.get('changed') === '1' ? { tone: 'success', text: 'Password changed. Every other session is signed out.' } : undefined);
  }
  if (req.method !== 'POST') return respond(res, 405, { error: 'method_not_allowed' });
  if (!sameOrigin(req, url)) return respond(res, 403, { error: 'invalid_origin' });
  if (mode.source === 'env') return await page(409);
  const form = await readForm(req);
  const current = form.get('current') ?? '';
  const password = form.get('password') ?? '';
  const confirm = form.get('confirm') ?? '';
  let changed: PasswordMode | undefined;
  const outcome = await limited(async () => {
    if (!await verifyPassword(current, mode.passwordHash)) {
      loginLimiter.fail();
      return error(401, 'The current password is wrong.');
    }
    const problem = newPasswordProblem(password, confirm);
    if (problem) return error(400, problem);
    // A new session secret makes every cookie signed with the old one invalid.
    replaceAccount(accountFile, { username: mode.username, passwordHash: await hashPassword(password), sessionSecret: newSessionSecret() });
    const next = authFromEnv(process.env, { demo, stored: loadAccount(accountFile) });
    auth = next;
    if (next.kind !== 'password') return error(500, 'The new password was saved but could not be read back. Check the worker log.');
    changed = next;
    console.info('Dashboard password changed; every earlier session is signed out.');
    return { status: 'ok' };
  });
  if (outcome.status !== 'ok' || !changed) {
    if (outcome.status === 'ok') return await page(500, { tone: 'error', text: 'The password could not be changed.' });
    return await page(outcome.status, { tone: 'error', text: outcome.error }, outcome.retryAfter ? { 'retry-after': outcome.retryAfter } : {});
  }
  redirect(res, '/account/password?changed=1', { 'set-cookie': signedInCookie(changed) });
}

/** `/logout`: forget this session and clear the cookie. */
async function logoutRoute(req: IncomingMessage, res: ServerResponse, url: URL) {
  if (auth.kind === 'open' || auth.kind === 'external') return respond(res, 404, { error: 'route_not_found' });
  if (req.method !== 'POST') return respond(res, 405, { error: 'method_not_allowed' });
  if (!sameOrigin(req, url)) return respond(res, 403, { error: 'invalid_origin' });
  const session = currentSession(req);
  if (session) revokedSessions.revoke(session.nonce, session.expires);
  redirect(res, '/login', { 'set-cookie': sessionCookie(cookieName, '', 0, secureCookie) });
}

const setup = createSetup({
  env: process.env, settings, demo,
  onChange: () => {
    reloadConfig();
    startWorkerWhenConfigured();
  },
  sendPage,
});

const accountRoutes: Record<string, (req: IncomingMessage, res: ServerResponse, url: URL) => Promise<void>> = {
  '/login': loginRoute, '/setup': setupRoute, '/logout': logoutRoute, '/account/password': changePasswordRoute,
};

/** Answers a request that has no valid session. */
async function refuse(req: IncomingMessage, res: ServerResponse, url: URL) {
  const mode = auth;
  const page = req.method === 'GET' && !url.pathname.startsWith('/api/');
  if (mode.kind === 'closed') {
    if (page) return await sendPage(res, 503, (stylesheet) => unavailablePage({ stylesheet, reason: mode.reason }));
    return respond(res, 503, { error: 'dashboard_auth_not_configured' });
  }
  if (page) {
    const next = url.pathname + url.search;
    const target = mode.kind === 'setup' ? '/setup' : '/login';
    return redirect(res, next === '/' ? target : `${target}?next=${encodeURIComponent(next)}`);
  }
  return respond(res, 401, { error: 'unauthenticated' });
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  if (new URL(req.url ?? '/', 'http://worker').pathname === '/github/webhook') return await webhook(req, res);
  // Public: clients ask which web address this deployment serves before they know which host to use (DEPL-19).
  if (new URL(req.url ?? '/', 'http://worker').pathname === DEPLOYMENT_DISCOVERY_PATH) return respond(res, 200, deploymentDiscovery(process.env, req.socket.localPort));
  const host = req.headers.host?.toLowerCase();
  if (!host || !dashboardHosts.has(host)) return respond(res, 403, { error: 'invalid_host' });
  const protocol = process.env.DASHBOARD_HTTPS_PROXY === 'true' ? 'https:' : 'http:';
  const url = new URL(req.url ?? '/', protocol + '//' + host);
  if (url.host !== host) return respond(res, 403, { error: 'invalid_host' });
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'no-referrer');
  // The public API authenticates with its own bearer keys, so it runs before the dashboard session and Origin gates.
  if (url.pathname === '/v1' || url.pathname.startsWith('/v1/')) return await handleApiV1(req, res, v1Routes);
  // MCP clients use the same organization API keys as `/v1`, so `/mcp` also runs before the dashboard session and Origin gates.
  if (url.pathname === '/mcp') return await handleMcpHttp(req, res, mcpTools);
  // The badge is public by design: it carries no path, title or source text.
  if (url.pathname.startsWith('/badge/')) return await badge(req, res, url);
  const accountRoute = Object.hasOwn(accountRoutes, url.pathname) ? accountRoutes[url.pathname] : undefined;
  if (accountRoute) return await accountRoute(req, res, url);
  // GitHub's redirects back from App creation and installation; see setup-api.ts for how they are authorised.
  if (await setup.callback(req, res, url)) return;
  // The stylesheet and fonts hold no review data; the account pages need them before sign-in.
  const openAsset = req.method === 'GET' && publicAsset.test(url.pathname);
  if ((auth.kind === 'closed' || auth.kind === 'setup') && !openAsset) return await refuse(req, res, url);
  if (auth.kind === 'password' && !openAsset && !currentSession(req)) return await refuse(req, res, url);
  if (url.pathname.startsWith('/api/')) return await api(req, res, url);
  if (req.method !== 'GET') return respond(res, 405, { error: 'method_not_allowed' });
  const asset = resolve(dist, '.' + url.pathname);
  if (asset !== dist && !asset.startsWith(dist + sep)) return respond(res, 404, { error: 'route_not_found' });
  const info = await stat(asset).catch(() => null);
  if (openAsset && !info?.isFile()) return respond(res, 404, { error: 'route_not_found' });
  if (url.pathname.startsWith('/assets/') && !info?.isFile()) return respond(res, 404, { error: 'route_not_found' });
  const indexFile = resolve(dist, 'index.html');
  const file = info?.isFile() ? asset : indexFile;
  const body = await readFile(file).catch(() => null);
  if (!body) return respond(res, 503, { error: 'dashboard_build_missing' });
  res.writeHead(200, {
    'content-type': contentTypes[extname(file)] ?? 'application/octet-stream',
    'cache-control': file === indexFile ? 'no-store' : 'private, max-age=31536000, immutable',
  });
  res.end(body);
}

const server = createServer((req, res) => {
  void handle(req, res).catch((error: unknown) => {
    const code = error instanceof WorkerError ? error.code : 'worker_request_failed';
    const status = code === 'invalid_request' ? 400 : code === 'repository_not_found' ? 404 : code === 'worker_request_failed' ? 502 : 409;
    if (!res.headersSent) respond(res, status, { error: code });
  });
});
server.listen(port, host, () => {
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : port;
  if (port === 0) {
    dashboardHosts.add(`127.0.0.1:${boundPort}`);
    dashboardHosts.add(`localhost:${boundPort}`);
    dashboardHosts.add(`[::1]:${boundPort}`);
  }
  console.info(`Review dashboard listening on http://${host}:${boundPort}${demo ? ' (demo)' : ''}`);
  if (!demo && !isConfigured()) console.info('Worker is paused until Convex and GitHub App settings are configured.');
  if (auth.kind === 'password') console.info(`Dashboard sign-in is required (account from ${auth.source === 'env' ? 'DASHBOARD_* variables' : accountFile}).`);
  if (auth.kind === 'setup' && setupCode) {
    console.info([
      'No dashboard account exists yet. Open the dashboard, choose "Create your account" and enter this code.',
      `Dashboard setup code: ${setupCode.display()}`,
      'It works once and expires in 1 hour; restart the worker for a new one.',
    ].join('\n'));
  }
  if (auth.kind === 'external') console.info('Dashboard sign-in is left to the proxy in front of this worker (DASHBOARD_AUTH=external).');
  if (auth.kind === 'closed') console.error(`Dashboard sign-in is not working, so the dashboard is closed: ${auth.reason}`);
  // Reading the embedding settings at startup reports an invalid setting, and a key that would be sent over
  // cleartext http, before the first review instead of on it (T11).
  configuredEmbedder();
});
let workerStarted = false;
/** Starts the job loop once Convex and the GitHub App are configured, at start or from the Setup page. */
function startWorkerWhenConfigured() {
  if (demo || workerStarted || !isConfigured()) return;
  workerStarted = true;
  runWorker(stop.signal);
  console.info('Worker is configured; the review loop is running.');
}
startWorkerWhenConfigured();

for (const event of ['SIGTERM', 'SIGINT'] as const) {
  process.once(event, () => {
    stop.abort();
    flowcheckService.close();
    server.close();
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

import { z } from 'zod';
import { dataDir, defaultProvider, getProvider, mode } from './config.ts';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { answerThread, autoApproveReview, closedPullDiscussion, fetchRepository, fileChangedSince, postSkipComment, publishReview, pullRequestCommitFiles, reactToPull, reportReviewCheck, supersedeReviewCheckFor, syncSummaryDescription, WorkerError } from './github.ts';
import { request } from './remote.ts';
import {
  getKnowledge, clearFailureReason, clearFilterReason, deleteFindingStatesByPrefix, getWorkerSetting, isPreferenceKeyManual,
  listFindingStates, listFeedbackVotes, listPreferences, purgeReviewsBefore, reviewFeedback, saveBadge, saveFailureReason, saveFilterReason,
  saveFindingStates, saveOverview, savePreferences, priorReviewCount, saveReview, settingsFor, reviewDefaults, loadReview, storedReviewIds,
  savePullDetails, saveReviewTrigger, takeReviewTrigger,
  saveReviewInstructions, takeReviewInstructions, saveReviewTier, takeReviewTier,
} from './store.ts';
import { errorDetail, redact } from './redact.ts';
import { activeRulesFor } from './api-v1/rules.ts';
import { listStoredRules } from './api-v1/rules-store.ts';
import { recordReviewTimings, stageTimer } from './timings.ts';
import { badgeFacts } from './badge.ts';
import { runFlowcheckForJob, type FlowcheckHookResult } from './flowcheck-hook.ts';
import { getFlowcheckService } from './flowcheck-service.ts';
import { gateApprovalOnFlowcheck, type AutoApprovalInput } from './auto-approve.ts';
import { resolveRunSettings } from '../flowcheck/run-settings.ts';
import { keywordIndexPath, semanticRetriever, snapshotKey, updateSemanticIndex } from './semantic.ts';
import { ReviewEngineError, reviewPreflight, runReview } from '../review/index.ts';
import { resolveRunTier } from '../review/run-tier.ts';
import { Repository } from '../review/git.ts';
import { InvalidSettingsError, ReviewPolicy } from '../review/policy.ts';
import { severityCounts as countSeverities } from '../review/severity.ts';
import { repoKey, type FindingState, type Job, type LearnedPreference, type PriorFinding, type ReviewProgress, type ReviewStageName, type StoredReview } from './types.ts';
import type { ReviewTier, TierDecision, TierRequest } from '../review/tier-contract.ts';
import { derivePreferences, isRederivedKey, learnedSuppression, withoutSuppressed, type DerivedPreference } from '../review/preferences.ts';
import { retentionDays } from '../review/durable-retention.ts';
import { appendLiveModelText, clearLiveModel, recordLiveModelActivity, setLiveModelStage, startLiveModel, updateLiveModelBatchProgress, updateLiveModelReviewerProgress } from './live-model.ts';
import { parseReviewBatchChars, parseReviewBatchWorkers } from './config-schema.ts';
import { leaseHeartbeat } from './lease-heartbeat.ts';

const relatedSchema = z.record(z.string(), z.array(z.object({ label: z.string(), repositoryPath: z.string(), ref: z.string().optional() })).max(4));
const relatedRepositories = relatedSchema.parse(JSON.parse(process.env.REVIEW_RELATED_REPOS_JSON ?? '{}'));

export const runKey = (job: Job) => `${job.id}:${job.generation}`;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const git = promisify(execFile);
/** The reviewed head's link and full message, read from the worker's clone. A missing message leaves an empty one. */
async function reviewedCommit(repositoryPath: string, job: Job, signal: AbortSignal) {
  const url = `https://github.com/${job.owner}/${job.repo}/commit/${job.head}`;
  const message = await git('git', ['-C', repositoryPath, 'log', '-1', '--format=%B', job.head], { signal })
    .then(({ stdout }) => stdout.trim())
    .catch(() => '');
  return { sha: job.head, url, message };
}
/** The tier this run uses, or the reason it must not run. An automatic run that resolves to no tier is skipped (TIER-4). */
async function runTier(
  job: Job,
  snapshot: { repositoryPath: string; base: string; policyRef?: string },
  facts: { labels: string[]; baseBranch?: string } | undefined,
  trigger: ReviewTrigger,
  requested: TierRequest | undefined,
  signal: AbortSignal,
): Promise<{ tier: ReviewTier } | { skipped: string }> {
  let decision: TierDecision;
  try {
    decision = await resolveRunTier({
      repositoryPath: snapshot.repositoryPath,
      base: snapshot.base,
      head: job.head,
      policyRef: snapshot.policyRef ?? job.head,
      settingsDefaults: reviewDefaults(job.owner, job.repo),
      facts: { labels: facts?.labels ?? [], targetBranch: facts?.baseBranch ?? job.baseBranch ?? '' },
      request: requested,
      dryRun: false,
      manual: trigger === 'manual' || trigger === 'draft',
      signal,
    });
  } catch (error) {
    console.warn(`Review settings for ${job.owner}/${job.repo}#${job.number} could not be read; the review runs at base depth: ${redact(errorDetail(error))}`);
    return { tier: 'BASE' };
  }
  if (decision.tier) return { tier: decision.tier };
  if (trigger !== 'manual' && trigger !== 'draft') return { skipped: 'automatic reviews are off for this pull request' };
  return { skipped: 'no review tier applies to this pull request' };
}

/** The coordinator's attempt ceiling (`maxAttempts` in convex/jobs.ts): a retry from the last attempt is recorded as failed. */
const maxReviewAttempts = 5;

// Keep the coordinator's diagnostic vocabulary smaller than the worker's.
// Provider bodies, prompts, and source excerpts never cross this boundary.
const coordinatorCodes = new Set([
  'git_fetch_failed', 'github_failed', 'github_installation_mismatch',
  'github_publish_rejected', 'invalid_repository', 'lease_expired',
  'provider_failed', 'provider_unavailable', 'provider_invalid_response',
  'publication_uncertain', 'repository_disabled', 'review_failed', 'stale_revision',
]);

function coordinatorCode(code: string) {
  const mapped = {
    provider_credentials: 'provider_failed',
    provider_quota: 'provider_unavailable',
    provider_response: 'provider_invalid_response',
    // The doctor owns the detail of these; Convex keeps the smaller vocabulary.
    github_auth_failed: 'github_failed',
    github_private_key: 'github_failed',
    convex_request_failed: 'review_failed',
    convex_not_configured: 'review_failed',
  }[code] ?? code;
  return coordinatorCodes.has(mapped) ? mapped : 'review_failed';
}

// Live progress belongs to the worker running this attempt. It never goes to Convex.
const activeReviews = new Map<string, { attempt: Job['attempts']; progress: ReviewProgress }>();
const activeReviewControllers = new Map<string, Set<AbortController>>();

const pullKey = (job: Pick<Job, 'repositoryId' | 'owner' | 'repo' | 'number'>) =>
  job.repositoryId === undefined ? `${job.owner}/${job.repo}#${job.number}`.toLowerCase() : `${job.repositoryId}:${job.number}`;

/** How many learned statements one review may carry into the prompt (T03). */
const learningsCap = 8;
/** The prompt's knowledge block never grows past this many entries. */
const knowledgeCap = 8;
const learningsTitle = 'Learnings from past reviews';

/**
 * How an earlier finding ended, from GitHub's thread flags and the reactions on
 * its comment. Precedence: `outdated` wins only when the thread is unresolved but
 * its line changed; a resolved thread is `addressed`, because the line moving no
 * longer says anything once the thread was closed. A resolved thread maintainers
 * down-voted is `dismissed`, which is the negative signal preferences read. Every
 * other thread is still `open`.
 */
function findingState(finding: PriorFinding, approval: number): FindingState {
  if (finding.resolved) return approval < 0 ? 'dismissed' : 'addressed';
  return finding.lineChanged ? 'outdated' : 'open';
}

/**
 * Records how the bot's comments ended on a closed or merged pull request. A comment nobody resolved, reacted to
 * or changed the line of was ignored; it is stored as `dismissed`, which preferences count towards suppressing its
 * type. Comments on an open pull request are never counted as ignored.
 */
export async function learnFromClosedPull(
  pull: { installationId: number; owner: string; repo: string; number: number },
  read: (job: Job) => Promise<Awaited<ReturnType<typeof closedPullDiscussion>>> = closedPullDiscussion,
) {
  const discussion = await read(pull as Job);
  if (discussion.readFailed) return;
  const repository = repoKey(pull.owner, pull.repo);
  const approval = approvalByUrl(discussion.feedback);
  const reacted = new Set(discussion.feedback.filter(({ up, down }) => up + down > 0).map(({ url }) => url));
  reviewFeedback(pull.owner, pull.repo, discussion.feedback);
  // A finding a later commit addressed leaves its thread unresolved and its line unchanged; it was not ignored.
  const addressed = new Set(listFindingStates(repository).filter((row) => row.state === 'addressed').map((row) => row.url));
  deleteFindingStatesByPrefix(repository, `pending:${repository}#${pull.number}:`);
  saveFindingStates(repository, (discussion.findings ?? []).map((finding) => ({
    ...finding,
    state: !finding.resolved && !finding.lineChanged && !reacted.has(finding.url)
      ? addressed.has(finding.url) ? 'addressed' as const : 'dismissed' as const
      : findingState(finding, approval.get(finding.url) ?? 0),
  })));
}

/** Up-votes minus down-votes per finding comment URL, so one thread's reactions follow it. */
function approvalByUrl(feedback: Array<{ url: string; up: number; down: number }>) {
  return new Map(feedback.map(({ url, up, down }) => [url, up - down]));
}

/** The identity a review's own finding shares with the thread GitHub opened for it. */
const findingKey = (finding: { path: string; title: string }) => `${finding.path}:${finding.title.toLowerCase()}`;

/**
 * Merges what this run derived with what the repo already learned, then keeps
 * the strongest statements by absolute evidence so a strongly negative one is
 * not lost behind weak positives. A `manual` row is the maintainer's own
 * wording, so a derived statement never replaces it and the cap never drops
 * one; a key the maintainer deleted (`removed`) is not derived back at all.
 */
function mergePreferences(stored: LearnedPreference[], derived: DerivedPreference[], removed: ReadonlySet<string>) {
  const derivedKeys = new Set(derived.map(({ key }) => key));
  // Type and pattern rows are re-derived from the current history on every run, so a stored
  // one that no longer derives has lapsed (its ignores aged out, or no thumbs-down is left)
  // and must not keep steering the prompt.
  const live = stored.filter((preference) => preference.manual || !isRederivedKey(preference.key) || derivedKeys.has(preference.key));
  const merged = new Map<string, DerivedPreference & { manual?: true }>(live.map((preference) => [preference.key, {
    key: preference.key, statement: preference.statement, evidence: preference.evidence,
    // Only a manual row carries the flag, so a derived write stays flag-free.
    ...(preference.manual ? { manual: true as const } : {}),
  }]));
  for (const preference of derived) {
    if (merged.get(preference.key)?.manual || removed.has(preference.key)) continue;
    merged.set(preference.key, preference);
  }
  const byStrength = (a: DerivedPreference, b: DerivedPreference) =>
    Math.abs(b.evidence) - Math.abs(a.evidence) || a.key.localeCompare(b.key);
  const ordered = [...merged.values()].sort(byStrength);
  // A hand-written statement outranks a derived one even at zero evidence, since
  // nothing else here is the maintainer speaking for themselves.
  const kept = [...ordered.filter((preference) => preference.manual), ...ordered.filter((preference) => !preference.manual)]
    .slice(0, learningsCap);
  return kept.sort(byStrength);
}

/**
 * The retention sweep for the worker's own review rows (T25). It reads the same
 * setting the dashboard writes, falling back to the environment, and treats `0`
 * as "keep forever". The caller catches, so a store problem only logs and never
 * fails the review it runs beside.
 */
async function purgeExpiredReviews() {
  const days = retentionDays(getWorkerSetting('retentionDays') ?? process.env.REVIEW_RETENTION_DAYS);
  if (days > 0) purgeReviewsBefore(Date.now() - days * 86_400_000);
}

/** Stop an in-flight local review as soon as an authenticated close event lands. */
export function cancelActiveReviewForPull(repositoryId: number, number: number) {
  for (const controller of activeReviewControllers.get(`${repositoryId}:${number}`) ?? []) controller.abort();
}

export function reviewProgress(job: Job) {
  const active = activeReviews.get(runKey(job));
  return job.status === 'running' && active && active.attempt === job.attempts ? active.progress : undefined;
}

/** What started a review. Automatic triggers obey `enabled` and `autoReview`; `manual` (a comment or a dashboard rerun) always runs. */
export type ReviewTrigger = 'open' | 'push' | 'rebase' | 'manual' | 'draft';

/**
 * The reason an automatic trigger may not start a review, or undefined when it may.
 * Reads the repository's own policy so `enabled` and `autoReview` follow the same
 * layers as every other setting (SET-3, TRIG-1, TRIG-30).
 */
async function automaticSkip(job: Job, snapshot: { repositoryPath: string; policyRef?: string }, trigger: Exclude<ReviewTrigger, 'manual' | 'draft'>, signal: AbortSignal) {
  const policy = await loadReviewPolicy(job, snapshot, signal);
  if (!policy.enabled()) return 'automatic reviews are disabled';
  if (policy.skipsAutomaticReviews()) return 'automatic reviews are skipped by skipReview';
  if (!policy.autoReviewAllows(trigger)) return `automatic review on ${trigger} is disabled`;
  return undefined;
}

async function loadReviewPolicy(job: Job, snapshot: { repositoryPath: string; policyRef?: string }, signal: AbortSignal) {
  const repository = new Repository(snapshot.repositoryPath, signal);
  const policy = new ReviewPolicy();
  await policy.load(repository, await repository.tree(snapshot.policyRef ?? job.head), reviewDefaults(job.owner, job.repo));
  return policy;
}

/** Whether a clean automatic review publishes its summary; unset keeps it quiet (OUT-9, OUT-39). */
async function cleanSummaryEnabled(job: Job, snapshot: { repositoryPath: string; policyRef?: string }, signal: AbortSignal) {
  try {
    return (await loadReviewPolicy(job, snapshot, signal)).postCleanSummary();
  } catch (error) {
    console.warn(`Review settings for ${job.owner}/${job.repo}#${job.number} could not be read; the clean review stays quiet: ${redact(errorDetail(error))}`);
    return false;
  }
}

/**
 * Settles the bot's approval for an automatic publication (APPR-6, APPR-8). An unreadable
 * policy fails closed: the approval is withheld and any earlier bot approval is dismissed.
 * Approval never fails the job.
 */
async function settleApproval(
  job: Job,
  label: string,
  review: StoredReview | undefined,
  policy: AutoApprovalInput['policy'],
  snapshot: { repositoryPath: string; policyRef?: string },
  signal: AbortSignal,
  options: { failedRun?: boolean } = {},
) {
  let reviewFilter: AutoApprovalInput['reviewFilter'] = () => undefined;
  let decided = review;
  if (review) {
    try {
      const reviewPolicy = await loadReviewPolicy(job, snapshot, signal);
      reviewFilter = (facts) => reviewPolicy.filter(facts);
    } catch (error) {
      console.warn(`Review filters for ${label} could not be read; approval is withheld: ${redact(errorDetail(error))}`);
      decided = undefined;
    }
  }
  try {
    await autoApproveReview(job, decided, policy, reviewFilter, options);
  } catch (error) {
    console.warn(`Approval for ${label} could not be settled; the review is unaffected: ${redact(errorDetail(error))}`);
  }
}

/**
 * FIX-13: an open finding is marked addressed once a commit pushed after the review that flagged it modified its
 * file. Only the worker's finding state changes; the thread stays unresolved on GitHub. Runs on every review, so the
 * mark holds for as long as the commit does. Each finding's flagging time is the earliest stored review that carried it.
 */
/** The URLs of the open earlier findings whose file a later commit touched. */
async function addressedByLaterCommits(job: Job, repository: string, priorFindings: PriorFinding[], approval: Map<string, number>) {
  const open = priorFindings.filter((finding) => {
    const state = findingState(finding, approval.get(finding.url) ?? 0);
    return state === 'open' || state === 'outdated';
  });
  if (open.length === 0) return new Set<string>();
  const flaggedAt = new Map<string, { at: number; sha?: string }>();
  for (const entry of storedReviewIds()) {
    if (entry.savedAt === undefined || entry.pull?.repo !== repository || entry.pull.number !== job.number) continue;
    const review = loadReview(entry.id);
    for (const finding of [...(review?.findings ?? []), ...(review?.outsideDiff ?? [])]) {
      // Keyed with the line as well, so a later finding of the same title does not inherit an older one's time.
      for (const key of [findingKey(finding), `${findingKey(finding)}:${finding.line}`]) {
        const earliest = flaggedAt.get(key);
        if (earliest === undefined || entry.savedAt < earliest.at) flaggedAt.set(key, { at: entry.savedAt, sha: review?.commit?.sha });
      }
    }
  }
  const flagged = open.flatMap((finding) => {
    const flaggedFor = flaggedAt.get(`${findingKey(finding)}:${finding.line}`) ?? flaggedAt.get(findingKey(finding));
    return flaggedFor === undefined ? [] : [{ finding, at: flaggedFor.at, sha: flaggedFor.sha }];
  });
  if (flagged.length === 0) return new Set<string>();
  const commits = await pullRequestCommitFiles(job, Math.min(...flagged.map(({ at }) => at)));
  const touched: typeof flagged = [];
  // Findings in one file reviewed at one commit share one comparison.
  const compared = new Map<string, Promise<boolean>>();
  const changedSince = (path: string, sha: string) => {
    const key = `${sha}:${path}`;
    if (!compared.has(key)) compared.set(key, fileChangedSince(job, path, sha));
    return compared.get(key)!;
  };
  let unreadable = false;
  for (const entry of flagged) {
    const later = commits.some((commit) => commit.authoredAt > entry.at && commit.files.includes(entry.finding.path));
    if (later) {
      touched.push(entry);
      continue;
    }
    if (entry.sha === undefined) continue;
    // A fix amended into the reviewed commit keeps its author date, so it is found by comparing the file itself.
    try {
      if (await changedSince(entry.finding.path, entry.sha)) touched.push(entry);
    } catch (error) {
      unreadable = true;
      console.warn(`A file of ${job.owner}/${job.repo}#${job.number} could not be compared with its reviewed commit; saved states are kept: ${redact(errorDetail(error))}`);
    }
  }
  // What was found stays found; findings a failed comparison could not settle keep the state they were saved with.
  if (unreadable) return new Set([...touched.map(({ finding }) => finding.url), ...listFindingStates(repository).filter((row) => row.state === 'addressed').map((row) => row.url)]);
  return new Set(touched.map(({ finding }) => finding.url));
}

export async function processJob(job: Job, trigger: ReviewTrigger = 'manual') {
  const controller = new AbortController();
  const lease = { id: job.id, lease: job.lease };
  const label = `${job.owner}/${job.repo}#${job.number}`;
  const key = runKey(job);
  const progress: ReviewProgress = { stage: 'fetch', completed: [], automatic: false };
  const active = { attempt: job.attempts, progress };
  let durablePreviewRun = false;
  const activeForPull = activeReviewControllers.get(pullKey(job)) ?? new Set<AbortController>();
  activeForPull.add(controller);
  activeReviewControllers.set(pullKey(job), activeForPull);
  if (!job.commentId) {
    activeReviews.set(key, active);
    startLiveModel(key, job.attempts);
  }
  function beginStage(stage: ReviewStageName) {
    if (stage === progress.stage) return;
    progress.completed.push(progress.stage);
    progress.stage = stage;
    setLiveModelStage(key, stage);
  }
  const renew = async () => {
    if (controller.signal.aborted) throw new WorkerError('job_changed');
    await request('renew', lease);
  };
  const stopHeartbeat = leaseHeartbeat(renew, (code) => {
    console.error(`Review of ${label} stopped: its coordinator lease could not be renewed (${code}). Another claim will run it again.`);
    controller.abort();
  });
  // Read once from the store, and put back if the coordinator will retry this run.
  let instructions: string | undefined;
  let requestedTier: TierRequest | undefined;
  try {
    const settings = settingsFor(job.owner, job.repo);
    const providerName = settings.provider ?? defaultProvider;
    const provider = getProvider(providerName);
    const configuredMode = settings.mode ?? mode;
    const durablePreview = !job.commentId && process.env.REVIEW_ENGINE === 'pi-durable-preview' &&
      providerName === 'opencode' && process.env.OPENCODE_PLAN === 'go';
    durablePreviewRun = durablePreview;
    const publicationMode = durablePreview ? 'preview' : configuredMode;
    progress.automatic = publicationMode === 'automatic';
    if (job.commentId) {
      beginStage('model');
      if (publicationMode === 'automatic') {
        // The chat permission comes from the repository's policy (UI-7). When the policy cannot be read, the
        // default roles apply, which is what a repository without a setting gets.
        let chatAllowed: ((association: string) => boolean) | undefined;
        try {
          const chatSnapshot = await fetchRepository(job, controller.signal);
          const chatPolicy = await loadReviewPolicy(job, chatSnapshot, controller.signal);
          chatAllowed = (association) => chatPolicy.chatAllowed(association);
        } catch (error) {
          controller.signal.throwIfAborted();
          console.warn(`The chat permission for ${job.owner}/${job.repo}#${job.number} could not be read; the default roles apply: ${redact(errorDetail(error))}`);
        }
        await answerThread(job, provider, controller.signal, renew, chatAllowed);
      }
      await request('finish', { ...lease, status: 'completed' });
      clearFailureReason(job.id);
      return;
    }
    const timer = stageTimer();
    const { previousDiscussion, checks, facts, ...snapshot } = await fetchRepository(job, controller.signal);
    timer.lap('fetch');
    // The author and branch filters of the API, MCP tools and analytics read these; they must never fail a review.
    if (facts?.author !== undefined) {
      try {
        savePullDetails(repoKey(job.owner, job.repo), job.number, facts);
      } catch (error) {
        console.warn(`The pull request details of ${label} could not be saved (${redact(errorDetail(error))}).`);
      }
    }
    beginStage('preflight');
    // Per-PR filters and the draft opt-in are decided here, before any index or
    // model work and before anything is published (P2-03, P2-04). A skipped pull
    // request finishes with the `filtered` outcome and the rule that matched.
    //
    // The draft state has two sources: the flag the webhook intake recorded on the
    // job, and the live pull. The live pull wins when it answers, so a draft that
    // was promoted to ready is reviewed without the opt-in. When the live pull
    // carries no draft field at all, the intake flag decides, so a draft is never
    // reviewed by accident.
    // A comment asking to review this draft lifts the draft filter for this run only (TRIG-4).
    const draft = trigger !== 'draft' && (facts?.draft === true || (facts?.draft === undefined && job.draft === true));
    // The check run toggle comes from the base-branch policy, resolved with the snapshot (OUT-22, OUT-35, OUT-47).
    const statusCheck = snapshot.statusCheck !== false;
    // A pushed or newly opened pull request obeys the repository's `enabled` and `autoReview` settings (SET-3, TRIG-1, TRIG-30).
    // A comment or a dashboard rerun is an explicit request and always runs.
    if (trigger !== 'manual' && trigger !== 'draft') {
      const automatic = await automaticSkip(job, snapshot, trigger, controller.signal);
      if (automatic) {
        if (publicationMode === 'automatic') await settleApproval(job, label, undefined, undefined, snapshot, controller.signal);
        saveFilterReason(job.id, automatic);
        clearFailureReason(job.id);
        await request('finish', { ...lease, status: 'filtered', draft: job.draft === true });
        return;
      }
    }
    const skipped = await reviewPreflight({
      repositoryPath: snapshot.repositoryPath,
      head: job.head,
      policyRef: snapshot.policyRef,
      settingsDefaults: reviewDefaults(job.owner, job.repo),
      facts,
      draft,
      signal: controller.signal,
    });
    if (skipped) {
      if (publicationMode === 'automatic') await settleApproval(job, label, undefined, undefined, snapshot, controller.signal);
      // A status comment on a skipped pull request is optional and only posts when the repository opts in (OUT-23, OUT-36, OUT-48).
      if (snapshot.statusComments === true) await postSkipComment(job, skipped);
      saveFilterReason(job.id, skipped);
      clearFailureReason(job.id);
      await request('finish', { ...lease, status: 'filtered', draft: job.draft === true });
      return;
    }
    // A rerun that no longer matches its filters must not keep the old reason.
    clearFilterReason(job.id);
    // The tier a comment, CLI or API request asked for is read once, by the run of this head (TIER-23).
    requestedTier = trigger === 'manual' || trigger === 'draft' ? takeReviewTier(job) : undefined;
    const tiered = await runTier(job, snapshot, facts, trigger, requestedTier, controller.signal);
    if ('skipped' in tiered) {
      if (publicationMode === 'automatic') await settleApproval(job, label, undefined, undefined, snapshot, controller.signal);
      saveFilterReason(job.id, tiered.skipped);
      clearFailureReason(job.id);
      await request('finish', { ...lease, status: 'filtered', draft: job.draft === true });
      return;
    }
    // The eyes reaction marks a review that really runs: a filtered pull request gets no reaction.
    if (progress.automatic && !job.commentId) await reactToPull(job, 'eyes');
    // Retention runs beside the review and must never fail it: a store problem only logs.
    await purgeExpiredReviews().catch((error) => {
      console.warn(`Old reviews could not be purged (${redact(errorDetail(error))}).`);
    });
    const repository = repoKey(job.owner, job.repo);
    // A failed read is not evidence that the findings are gone: the comments still
    // exist on GitHub, so this run leaves the rows it already holds untouched
    // rather than sweeping the `pending:` placeholders and saving nothing over them.
    if (!previousDiscussion.readFailed) {
      const approval = approvalByUrl(previousDiscussion.feedback);
      const priorFindings = previousDiscussion.findings ?? [];
      // A finding this run posted earlier is keyed `pending:` until GitHub exposes
      // its discussion URL. Now that the real URL is known, that placeholder row is
      // replaced rather than left beside it as a second entry for one finding.
      deleteFindingStatesByPrefix(repository, `pending:${repository}#${job.number}:`);
      // FIX-13: a commit pushed after the flagging review may have changed the finding's file; the thread stays unresolved.
      // A failed commit read keeps what an earlier run established, so an addressed finding does not reopen.
      const later = await addressedByLaterCommits(job, repository, priorFindings, approval).catch((error) => {
        console.warn(`Commits since the earlier reviews of ${label} could not be read; their findings keep their state: ${redact(errorDetail(error))}`);
        return new Set(listFindingStates(repository).filter((row) => row.state === 'addressed').map((row) => row.url));
      });
      // Persist how each earlier finding stands before the model looks at the diff,
      // so a state this run cannot re-derive (a dismissed thread) survives.
      saveFindingStates(repository, priorFindings.map((finding) => {
        const state = findingState(finding, approval.get(finding.url) ?? 0);
        const addressed = (state === 'open' || state === 'outdated') && later.has(finding.url);
        return { ...finding, state: addressed ? 'addressed' as const : state };
      }));
    }
    const indexPath = keywordIndexPath(job.owner, job.repo);
    beginStage('index');
    if (!durablePreview) await updateSemanticIndex(job.owner, job.repo, snapshot, { signal: controller.signal });
    const notes = getKnowledge(job.owner, job.repo);
    const feedback = reviewFeedback(job.owner, job.repo, previousDiscussion.feedback);
    const knowledge = notes ? [{ title: 'Maintainer notes', content: notes }] : [];
    if (feedback.length) knowledge.push({ title: 'Prior review feedback (up/down counts)', content: JSON.stringify(feedback) });
    instructions = takeReviewInstructions(job);
    if (instructions) knowledge.unshift({ title: 'Review instructions', content: instructions });
    const stored = listPreferences(repository);
    const preferenceInput = { findings: listFindingStates(repository), feedback: listFeedbackVotes(job.owner, job.repo) };
    const derived = derivePreferences(preferenceInput);
    // The same history that derives the statements decides what the bot stops posting.
    const suppression = learnedSuppression(preferenceInput);
    // A key whose manual row the maintainer deleted stays deleted, however strong
    // the evidence gets; only a manual edit brings it back.
    const removed = new Set(derived.map(({ key }) => key).filter((key) => isPreferenceKeyManual(repository, key)));
    const learnings = mergePreferences(stored, derived, removed);
    savePreferences(repository, learnings);
    if (learnings.length) {
      knowledge.push({ title: learningsTitle, content: learnings.map(({ statement }) => statement).join('\n') });
    }
    // The engine appends policy and repository knowledge after this block, so the
    // block is bounded from the tail: learnings are the newest and least
    // authoritative entry, so they are what goes if it ever overflows.
    while (knowledge.length > knowledgeCap) {
      const learningsAt = knowledge.findLastIndex((entry) => entry.title === learningsTitle);
      if (learningsAt >= 0) knowledge.splice(learningsAt, 1);
      else knowledge.pop();
    }
    // `leaseHeartbeat` renews on an interval, but a heartbeat that has not fired
    // yet is not proof the lease is still ours: a fetched snapshot only shows the
    // coordinator accepted a claim at some earlier moment. Renew explicitly before
    // committing to the model run so a lease lost mid-review is caught here rather
    // than after the work.
    if (durablePreview) await renew();
    const storedRules = listStoredRules();
    const result = await runReview({
      ...snapshot, provider, signal: controller.signal,
      tier: tiered.tier,
      settingsDefaults: reviewDefaults(job.owner, job.repo),
      customRules: (path) => activeRulesFor(job.owner, job.repo, path, storedRules),
      ...(durablePreview ? {
        durable: {
          storageRoot: join(dataDir, 'durable-reviews'),
          scope: JSON.stringify([repoKey(job.owner, job.repo), job.id]),
          generation: job.generation,
        },
      } : {}),
      indexPath,
      // Hybrid retrieval when an embedding provider is configured; keyword search otherwise.
      semantic: durablePreview ? undefined : semanticRetriever(job.owner, job.repo, snapshotKey(snapshot.head)),
      knowledge,
      relatedRepositories: relatedRepositories[repoKey(job.owner, job.repo)] ?? [],
      extras: process.env.REVIEW_EXTRAS === 'true',
      batchConcurrency: parseReviewBatchWorkers(process.env.REVIEW_BATCH_WORKERS),
      batchChars: parseReviewBatchChars(process.env.REVIEW_BATCH_CHARS),
      onModelText: (text, reset, channel) => appendLiveModelText(key, text, reset === true, job.attempts, channel),
      onModelActivity: () => recordLiveModelActivity(key),
      onModelBatchProgress: (batchProgress) => updateLiveModelBatchProgress(key, batchProgress),
      onReviewerProgress: (reviewerProgress) => updateLiveModelReviewerProgress(key, reviewerProgress),
      record: (name, ms) => {
        timer.record(name, ms);
        // The engine reports index before the model request and model before the
        // worker publishes, so this keeps the failure stage accurate.
        if (name === 'index') beginStage('model');
        if (name === 'model') beginStage('save');
      },
    });
    beginStage('save');
    const seen = new Set(previousDiscussion.unresolved.map((entry) => `${entry.path}:${entry.title.toLowerCase()}`));
    result.findings = result.findings.filter((entry) => !seen.has(`${entry.path}:${entry.title.toLowerCase()}`));
    // A learned suppression drops the comments the team has repeatedly ignored or downvoted.
    // P0 and protected categories are exempt inside withoutSuppressed.
    const posted = result.findings.length + result.outsideDiff.length;
    result.findings = withoutSuppressed(result.findings, suppression);
    result.outsideDiff = withoutSuppressed(result.outsideDiff, suppression);
    // Nothing left to post must not stay a failing verdict; unreviewed files still make it incomplete.
    if (result.verdict === 'findings' && posted > 0 && !result.findings.length && !result.outsideDiff.length && !previousDiscussion.unresolved.length) {
      result.verdict = result.coverage?.some((entry) => entry.kind !== 'reviewed') ? 'incomplete' : 'clean';
    }
    // Only a published review counts toward the pull request's `Reviews (N)`; a durable preview is never posted.
    const reviewed = durablePreview ? undefined : { repo: repoKey(job.owner, job.repo), number: job.number };
    const finalReview: StoredReview = {
      ...result, ...(durablePreview ? { durablePreview: true } : {}),
      tier: tiered.tier,
      unresolved: previousDiscussion.unresolved.map(({ path, title, url }) => ({ path, title, url })), checks,
      ...(reviewed ? { reviews: priorReviewCount(key, reviewed) + 1 } : {}),
      commit: await reviewedCommit(snapshot.repositoryPath, job, controller.signal),
    };
    // As above: the interval heartbeat may not have fired since the review began,
    // so renew immediately before the save rather than trusting a stale lease.
    await renew();
    saveReview(key, finalReview, reviewed);
    // After the save the review's own findings are what this run posts. Their
    // discussion URLs do not exist until GitHub accepts the review, so each row is
    // keyed by the pull request and the finding's own heading (`pending:`) and
    // recorded `open`; the next read of the threads supplies the real URLs.
    saveFindingStates(repository, result.findings.map((entry) => ({
      url: `pending:${repository}#${job.number}:${findingKey(entry)}:${entry.line}`,
      line: entry.line,
      path: entry.path,
      title: entry.title,
      severity: entry.severity,
      category: entry.category,
      resolved: false,
      lineChanged: false,
      state: 'open' as const,
    })));
    // Badge facts stay local and PR-scoped, so the badge does not depend on the
    // 100-job coordinator history window (P1-10).
    saveBadge(job.owner, job.repo, job.number, badgeFacts(finalReview));
    if (result.knowledgeOverview) saveOverview(job.owner, job.repo, result.knowledgeOverview);
    const allFindings = [...result.findings, ...result.outsideDiff];
    const findingCount = allFindings.length;
    const severityCounts = countSeverities(allFindings);
    // The publish stage starts after the engine reported index and model, so the
    // boundary is reset before it is measured (P2-01).
    timer.mark();
    if (progress.automatic) beginStage('publish');
    // A clean review stays quiet unless the repository opts in with postCleanSummary (OUT-9, OUT-39).
    const postsClean = publicationMode === 'automatic' && !findingCount && await cleanSummaryEnabled(job, snapshot, controller.signal);
    const quietClean = publicationMode === 'automatic' && !findingCount && !postsClean;
    const reviewId = publicationMode === 'automatic' && (findingCount || postsClean)
      ? await publishReview(job, finalReview, renew, { statusCheck })
      : undefined;
    // A quiet clean review posts no inline review, but it still has to clear a summary
    // that an earlier failing review wrote into the PR description (P1-09).
    if (quietClean && finalReview.summarySettings && finalReview.summarySettings.target !== 'review') {
      await syncSummaryDescription(job, finalReview, renew);
    }
    // A quiet clean automatic review posts no inline review, so nothing has published a
    // check run for this head yet (P2-02).
    if (quietClean && statusCheck) await reportReviewCheck(job, finalReview);
    if (reviewId !== undefined || publicationMode === 'automatic') timer.lap('publish');
    // Stage timings are worker data: Convex receives counts and codes only (P2-01).
    timer.timings.total = timer.elapsed();
    recordReviewTimings(job, timer.timings);
    // Flowcheck runs after review publication in both modes. Its failures never
    // affect the review result, and preview runs cannot publish.
    let flowcheck: FlowcheckHookResult | undefined;
    try {
      flowcheck = await runFlowcheckForJob(job, {
        repositoryPath: snapshot.repositoryPath,
        // The policy ref is the current base branch tip; the diff base is the pull request's merge base.
        baseSha: snapshot.policyRef,
        diffBaseSha: snapshot.base,
        headSha: snapshot.head,
        facts,
        event: getFlowcheckService().eventFor(job.owner, job.repo, job.number, snapshot.head),
      }, { signal: controller.signal, posting: publicationMode === 'automatic' });
    } catch (error) {
      console.error(`Flowcheck for ${label} failed; the review is unaffected: ${redact(errorDetail(error))}`);
    }
    // Off unless the repository's trusted policy enables it, and never from a preview.
    // Approval is settled for every automatic publication, so an earlier bot approval is dismissed when this head fails a gate (APPR-8).
    if (publicationMode === 'automatic') {
      // FLOW-1: with the repository's Flowcheck autoApprove setting on, only a passed run approves.
      // Fails closed: an unreadable setting waits for a passed run too.
      let gated = true;
      try {
        const { settings } = getFlowcheckService();
        gated = resolveRunSettings(settings.getOverrides('*'), settings.getOverrides(`${job.owner}/${job.repo}`)).settings.autoApprove;
      } catch (error) {
        console.warn(`Flowcheck settings for ${label} could not be read: ${redact(errorDetail(error))}`);
      }
      const policy = gateApprovalOnFlowcheck(finalReview.autoApprove, gated, flowcheck?.flowcheckStatus);
      await settleApproval(job, label, finalReview, policy, snapshot, controller.signal);
    }
    await request('finish', {
      ...lease, status: 'completed', findingCount, severityCounts, reviewId,
      ...(flowcheck === undefined ? {} : {
        flowcheckStatus: flowcheck.flowcheckStatus,
        flowcheckFlowCount: flowcheck.flowcheckFlowCount,
        flowcheckPassedCount: flowcheck.flowcheckPassedCount,
      }),
    });
    // Best-effort: a missing reactions permission only logs, the review is already complete.
    if (progress.automatic && !job.commentId) await reactToPull(job, '+1');
    clearFailureReason(job.id);
  } catch (error) {
    if (controller.signal.aborted) return;
    const disposition = error instanceof WorkerError ? error
      : error instanceof ReviewEngineError ? new WorkerError(error.code, ['provider_unavailable', 'provider_quota'].includes(error.code), error.detail)
      // A bad setting fails the same way every time, so it is not retried.
      : new WorkerError(error instanceof Error && error.message === 'provider_unavailable' ? 'provider_unavailable' : 'review_failed', !(error instanceof InvalidSettingsError), errorDetail(error));
    if (disposition.code === 'job_changed') return;
    // The operator-facing reason: which stage, which code, and the provider's or
    // API's own message. Secrets are stripped; the coordinator only gets the code.
    const detail = redact(disposition.detail ?? '');
    const reason = `failed at ${progress.stage}: ${disposition.code}${detail && detail !== disposition.code ? ` — ${detail}` : ''}`;
    saveFailureReason(job.id, reason);
    // Kept only while the coordinator will try again; a later rerun by a person starts clean.
    if (instructions && disposition.retry && (job.attempts ?? 0) < maxReviewAttempts) saveReviewInstructions({ ...job, instructions });
    if (requestedTier && disposition.retry && (job.attempts ?? 0) < maxReviewAttempts) saveReviewTier({ ...job, tier: requestedTier.tier });
    // Claiming consumed the event that asked for this review; the retry is the same request.
    if (trigger !== 'manual' && disposition.retry && (job.attempts ?? 0) < maxReviewAttempts) {
      saveReviewTrigger({ owner: job.owner, repo: job.repo, number: job.number, head: job.head, trigger });
    }
    // The new head has no passing review, so an approval of an earlier one must not stand (APPR-8).
    if (disposition.code !== 'stale_revision' && progress.automatic && !job.commentId) {
      await settleApproval(job, label, undefined, undefined, { repositoryPath: '' }, controller.signal, { failedRun: true });
    }
    console.error(
      `Review of ${label} ${reason}. ` +
      (disposition.retry ? 'The coordinator will retry it.' : 'It will not be retried; fix the configuration and rerun.'),
    );
    // A newer head replaced this revision: close the older head's check run so
    // the pull request does not keep a stale verdict (P2-02).
    if (disposition.code === 'stale_revision' && !durablePreviewRun) await supersedeReviewCheckFor(job);
    try {
      await request('finish', {
        ...lease,
        status: disposition.code === 'stale_revision' ? 'superseded' : disposition.retry ? 'retry' : 'failed',
        errorCode: coordinatorCode(disposition.code),
      });
      // Only a failure the coordinator recorded is final; a superseded or retried job says nothing.
      // A retry from the last attempt is recorded as failed by the coordinator, so it is final as well.
      const final = !disposition.retry || (job.attempts ?? 0) >= maxReviewAttempts;
      if (disposition.code !== 'stale_revision' && final && progress.automatic && !job.commentId) {
        await reactToPull(job, 'confused');
      }
    } catch {
      // The lease expires in Convex and another claim will recover the job.
      console.error(`Worker could not report the failed review of ${label}. Check the coordinator connection.`);
    }
  } finally {
    stopHeartbeat();
    if (activeReviews.get(key) === active) activeReviews.delete(key);
    activeForPull.delete(controller);
    if (!activeForPull.size) activeReviewControllers.delete(pullKey(job));
    clearLiveModel(key);
  }
}

export function runWorker(signal: AbortSignal) {
  void (async () => {
    while (!signal.aborted) {
      try {
        const job = await request<Job | null>('claim');
        if (job) {
          // A comment-driven job is always a person asking; only event-driven ones obey the automatic trigger settings.
          await processJob(job, job.commentId === undefined ? takeReviewTrigger(job) ?? 'manual' : 'manual');
          continue;
        }
      } catch (error) {
        if (!signal.aborted) console.error(`Worker could not reach the review coordinator (${redact(errorDetail(error))}). Retrying.`);
      }
      await wait(15_000);
    }
  })();
}

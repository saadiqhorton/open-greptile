import { createHmac, timingSafeEqual } from 'node:crypto';
import { currentPullLifecycle, invalidatePullRequestSummary, isHistoryRewrite, postQuestionAnswer } from './github.ts';
import { cancelActiveReviewForPull, runKey } from './jobs.ts';
import { projectIssueComment, type IssueCommentCommand } from './comment-command.ts';
import { startFlowcheckForPull } from './flowcheck-hook.ts';
import { getFlowcheckService } from './flowcheck-service.ts';
import { listJobs, request } from './remote.ts';
import { takeReviewTrigger, clearFailureReason, loadReview, saveReviewTier, settingsFor, storedReviewIds } from './store.ts';
import { mode } from './config.ts';
import type { Job } from './types.ts';
import { answerForReview } from './chat.ts';
import { errorDetail, redact } from './redact.ts';

const maxWebhookBytes = 1_048_576;
const githubName = /^[A-Za-z0-9_.-]{1,100}$/;
const validSha = /^[\da-f]{40}$/;
// Intake passes every association a repository can allow for chat replies; the repository policy then decides in answerThread, before any model work.
const replyAssociations = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'FIRST_TIMER', 'NONE']);
const supportedActions = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

type Projection = {
  installationId: number;
  repositoryId: number;
  owner: string;
  repo: string;
  number: number;
  head: string;
  sourceAt: number;
  reopened?: true;
  /** True when the pull request is a draft. The worker decides whether to review it (P2-04). */
  draft?: true;
  commentId?: number;
  parentCommentId?: number;
};

type ClosedProjection = {
  installationId: number;
  repositoryId: number;
  owner: string;
  repo: string;
  number: number;
  head: string;
  sourceAt: number;
  mergedAt?: number;
  authoritative?: true;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function signatureValid(bytes: Uint8Array, signature: string, secret: string) {
  const hex = /^sha256=([a-f0-9]{64})$/.exec(signature)?.[1];
  if (!hex) return false;
  const provided = Buffer.from(hex, 'hex');
  const expected = createHmac('sha256', secret).update(bytes).digest();
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function projectEvent(raw: unknown, allowedInstallationId: number, reply = false): Projection | null {
  const payload = object(raw);
  const action = payload?.action;
  if (!payload || typeof action !== 'string' ||
    (reply ? action !== 'created' : !supportedActions.has(action))) return null;
  const pull = object(payload.pull_request);
  const repository = object(payload.repository);
  const installationId = object(payload.installation)?.id;
  const repositoryId = repository?.id;
  const owner = object(repository?.owner)?.login;
  const repo = repository?.name;
  const number = reply ? pull?.number : payload.number;
  const head = object(pull?.head)?.sha;
  const sourceAt = typeof pull?.updated_at === 'string' ? Date.parse(pull.updated_at) : NaN;

  if (installationId !== allowedInstallationId || !positiveInteger(installationId) ||
    !positiveInteger(repositoryId) || !positiveInteger(number) ||
    typeof owner !== 'string' || !githubName.test(owner) ||
    typeof repo !== 'string' || !githubName.test(repo) || repo === '.' || repo === '..' ||
    typeof head !== 'string' || !validSha.test(head) || !Number.isFinite(sourceAt) ||
    pull?.state !== 'open') {
    return null;
  }

  // A draft is enqueued so the worker can decide from the repository policy
  // (P2-04). Without `reviewDrafts` it finishes as `filtered` without a review.
  const metadata: Projection = {
    installationId, repositoryId, owner, repo, number, head, sourceAt,
    ...(action === 'reopened' && !reply ? { reopened: true as const } : {}),
    ...(pull.draft === true ? { draft: true as const } : {}),
  };
  if (!reply) return metadata;

  const comment = object(payload.comment);
  const commentId = comment?.id;
  const parentCommentId = comment?.in_reply_to_id;
  const association = comment?.author_association;
  if (!positiveInteger(commentId) || !positiveInteger(parentCommentId) ||
    typeof association !== 'string' || !replyAssociations.has(association) ||
    object(comment?.user)?.type !== 'User') return null;
  return { ...metadata, commentId, parentCommentId };
}

export function projectClosedEvent(raw: unknown, allowedInstallationId: number): ClosedProjection | null {
  const payload = object(raw);
  const pull = object(payload?.pull_request);
  const repository = object(payload?.repository);
  const owner = object(repository?.owner)?.login;
  const repo = repository?.name;
  const installationId = object(payload?.installation)?.id;
  const repositoryId = repository?.id;
  const number = payload?.number;
  const head = object(pull?.head)?.sha;
  const sourceAt = typeof pull?.updated_at === 'string' ? Date.parse(pull.updated_at) : NaN;
  const mergedAt = typeof pull?.merged_at === 'string' ? Date.parse(pull.merged_at) : undefined;

  if (payload?.action !== 'closed' || pull?.state !== 'closed' ||
    installationId !== allowedInstallationId || !positiveInteger(installationId) ||
    !positiveInteger(repositoryId) || !positiveInteger(number) ||
    typeof owner !== 'string' || !githubName.test(owner) || typeof repo !== 'string' || !githubName.test(repo) || repo === '.' || repo === '..' ||
    typeof head !== 'string' || !validSha.test(head) || !Number.isFinite(sourceAt) ||
    (mergedAt !== undefined && !Number.isFinite(mergedAt))) return null;

  return {
    installationId, repositoryId, owner, repo, number, head, sourceAt,
    ...(mergedAt === undefined ? {} : { mergedAt }),
  };
}

/** Reconcile an already-closed PR from the dashboard's live GitHub status response. */
export function projectClosedStatus(
  job: { installationId: number; repositoryId?: number; owner: string; repo: string; number: number },
  status: { state: string; headSha: string; updatedAt?: string | null; mergedAt?: string | null },
): ClosedProjection | null {
  const sourceAt = typeof status.updatedAt === 'string' ? Date.parse(status.updatedAt) : NaN;
  const mergedAt = typeof status.mergedAt === 'string' ? Date.parse(status.mergedAt) : undefined;
  if (status.state !== 'closed' || !positiveInteger(job.installationId) || !positiveInteger(job.repositoryId) ||
    !positiveInteger(job.number) || !githubName.test(job.owner) || !githubName.test(job.repo) || job.repo === '.' || job.repo === '..' ||
    !validSha.test(status.headSha) || !Number.isFinite(sourceAt) ||
    (mergedAt !== undefined && !Number.isFinite(mergedAt))) return null;
  return {
    installationId: job.installationId, repositoryId: job.repositoryId, owner: job.owner, repo: job.repo, number: job.number,
    head: status.headSha, sourceAt, authoritative: true,
    ...(mergedAt === undefined ? {} : { mergedAt }),
  };
}

/** Reconcile a previously closed PR that GitHub now reports as open. */
export function projectOpenStatus(
  job: { installationId: number; repositoryId?: number; owner: string; repo: string; number: number; pullState?: string },
  status: { state: string; headSha: string; updatedAt?: string | null; draft?: boolean },
): Projection | null {
  const sourceAt = typeof status.updatedAt === 'string' ? Date.parse(status.updatedAt) : NaN;
  if (status.state !== 'open' || !positiveInteger(job.installationId) || !positiveInteger(job.repositoryId) ||
    !positiveInteger(job.number) || !githubName.test(job.owner) || !githubName.test(job.repo) ||
    job.repo === '.' || job.repo === '..' || !validSha.test(status.headSha) || !Number.isFinite(sourceAt)) return null;
  return {
    installationId: job.installationId, repositoryId: job.repositoryId, owner: job.owner, repo: job.repo,
    number: job.number, head: status.headSha, sourceAt,
    ...(job.pullState === 'closed' || job.pullState === 'merged' ? { reopened: true as const } : {}),
    ...(status.draft === true ? { draft: true as const } : {}),
  };
}

export async function receiveWebhook(input: {
  bytes: Uint8Array;
  event: string | null;
  signature: string;
  secret: string;
  allowedInstallationId: number;
  /** Records that a pull request event, not a person, asked for the review of this head. */
  onReviewEvent?: (event: { owner: string; repo: string; number: number; head: string; trigger: 'open' | 'push' | 'rebase' | 'draft' }) => void;
  /** A pull request has closed or merged, so what was left on it can be learned from. */
  onPullClosed?: (pull: { installationId: number; owner: string; repo: string; number: number }) => void;
  /** Records the instructions a person gave with an @-mention (`@bot review this RFC`) for the head they were given on. */
  onReviewInstructions?: (request: { owner: string; repo: string; number: number; head: string; instructions: string }) => void;
}) {
  if (input.bytes.length > maxWebhookBytes) return { status: 413 as const };
  if (!signatureValid(input.bytes, input.signature, input.secret)) return { status: 401 as const };
  // GitHub sends these when the App is installed, removed, or given different repositories;
  // the caller drops its cached repository list so the dashboard sees the change.
  if (input.event === 'installation' || input.event === 'installation_repositories') return { status: 204 as const, accessChanged: true as const };
  if (input.event !== 'pull_request' && input.event !== 'pull_request_review_comment' && input.event !== 'issue_comment') {
    return { status: 204 as const };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(input.bytes));
  } catch {
    return { status: 400 as const };
  }
  if (input.event === 'issue_comment') {
    const configuredBot = process.env.GITHUB_BOT_LOGIN?.replace(/\[bot\]$/i, '');
    if (!configuredBot) return { status: 204 as const };
    const command = projectIssueComment(raw, input.allowedInstallationId, configuredBot);
    if (command?.command === 'flowcheck') {
      await startFlowcheckForPull({
        owner: command.owner,
        repo: command.repo,
        number: command.number,
        commentId: command.commentId,
      });
    }
    if (command?.command === 'review') await reviewOnMention(command, input.onReviewInstructions, input.onReviewEvent);
    // Not awaited: GitHub gives a delivery ten seconds, and an answer can take longer. It logs its own failures.
    if (command?.command === 'question') void answerQuestion(command, input.onReviewInstructions);
    return { status: 204 as const };
  }
  if (input.event === 'pull_request') {
    const closed = projectClosedEvent(raw, input.allowedInstallationId);
    if (closed) {
      invalidatePullRequestSummary(closed.owner, closed.repo, closed.number);
      let result = await request<{ ok: boolean }>('close', closed);
      if (!result.ok) {
        const current = await currentPullLifecycle(closed.installationId, closed.owner, closed.repo, closed.number).catch(() => undefined);
        if (!current) return { status: 503 as const };
        if (current.state === 'open') return { status: 204 as const };
        const verified = projectClosedStatus(closed, current);
        if (!verified) return { status: 503 as const };
        result = await request<{ ok: boolean }>('close', verified).catch(() => ({ ok: false }));
        if (!result.ok) return { status: 503 as const };
      }
      if (result.ok) cancelActiveReviewForPull(closed.repositoryId, closed.number);
      input.onPullClosed?.({ installationId: closed.installationId, owner: closed.owner, repo: closed.repo, number: closed.number });
      return { status: 204 as const };
    }
  }
  const projection = projectEvent(raw, input.allowedInstallationId, input.event === 'pull_request_review_comment');
  if (projection) {
    if (input.event === 'pull_request') {
      const event = object(raw)?.action;
      if (event === 'opened' || event === 'synchronize' || event === 'reopened' || event === 'ready_for_review') {
        getFlowcheckService().recordPullEvent({
          owner: projection.owner,
          repo: projection.repo,
          number: projection.number,
          head: projection.head,
          event,
          sourceAt: projection.sourceAt,
        });
      }
      invalidatePullRequestSummary(projection.owner, projection.repo, projection.number);
      input.onReviewEvent?.({
        owner: projection.owner, repo: projection.repo, number: projection.number, head: projection.head,
        trigger: await pushTrigger(raw, projection, input.allowedInstallationId),
      });
    }
    await request('enqueue', projection);
  }
  return { status: 204 as const };
}

/**
 * What a pull request event started the review as (TRIG-2): a synchronize whose `before` head is no longer an ancestor
 * of `after` is a history rewrite (`rebase`); any other synchronize is a `push`; the rest are `open`.
 */
async function pushTrigger(raw: unknown, projection: Projection, installationId: number): Promise<'open' | 'push' | 'rebase'> {
  const payload = object(raw);
  if (payload?.action !== 'synchronize') return 'open';
  const before = payload.before;
  if (typeof before !== 'string' || !validSha.test(before) || before === projection.head) return 'push';
  let rewrite = false;
  try {
    rewrite = await isHistoryRewrite(installationId, projection.owner, projection.repo, before, projection.head);
  } catch {
    // An unknown answer is treated as an ordinary push, the behaviour before rewrites were told apart.
  }
  return rewrite ? 'rebase' : 'push';
}

/**
 * An @-mention of the bot asks for a review of the pull request's current head. A review already finished, failed or
 * skipped for that head is rerun; otherwise a fresh review is enqueued. The trusted-author check is in projectIssueComment. A problem only
 * logs: the webhook still acknowledges.
 */
async function reviewOnMention(
  command: IssueCommentCommand,
  onReviewInstructions?: (request: { owner: string; repo: string; number: number; head: string; instructions: string }) => void,
  onReviewEvent?: Parameters<typeof receiveWebhook>[0]['onReviewEvent'],
) {
  // The draft override saved for a request that has not been accepted yet; a refused or failed one withdraws it.
  let pendingDraft: Parameters<typeof takeReviewTrigger>[0] | undefined;
  const withdrawDraft = () => {
    if (pendingDraft) takeReviewTrigger(pendingDraft);
    pendingDraft = undefined;
  };
  // The tier a mention asked for, saved for this head before the request so the claiming worker finds it (TIER-23).
  let pendingTier: { owner: string; repo: string; number: number; head: string } | undefined;
  const withdrawTier = () => {
    if (pendingTier) saveReviewTier({ ...pendingTier });
    pendingTier = undefined;
  };
  try {
    const current = await currentPullLifecycle(command.installationId, command.owner, command.repo, command.number);
    if (current.state !== 'open') return;
    // The text after the keyword is stored for the review of this head only; comment text never reaches Convex.
    // It is kept only once the coordinator accepts the request, so a rejected one cannot leak into a later rerun.
    // A bare mention passes an empty string, which clears instructions an earlier mention left unread.
    const keepInstructions = (accepted: unknown) => {
      if (accepted === false) {
        withdrawTier();
        return withdrawDraft();
      }
      onReviewInstructions?.({
        owner: command.owner, repo: command.repo, number: command.number,
        head: current.headSha, instructions: command.instructions ?? '',
      });
    };
    // `review this draft` lets this one review of a draft through the draft opt-in (TRIG-4). It is saved just before
    // the request, so a worker that claims the job at once already finds it.
    const allowDraft = () => {
      if (!command.reviewDraft) return;
      pendingDraft = { owner: command.owner, repo: command.repo, number: command.number, head: current.headSha };
      onReviewEvent?.({ ...pendingDraft, trigger: 'draft' });
    };
    // A tier asked for in this mention is saved before the request, so the claiming worker finds it; a bare
    // mention clears one an earlier mention left unread (TIER-23).
    const keepTier = () => {
      pendingTier = { owner: command.owner, repo: command.repo, number: command.number, head: current.headSha };
      saveReviewTier({ ...pendingTier, tier: command.requestedTier });
    };
    // The coordinator keeps one job per head, so enqueueing a processed head does nothing: rerun it instead.
    const processed = (await listJobs()).find((job) => job.repositoryId === command.repositoryId &&
      job.number === command.number && job.head === current.headSha && job.commentId === undefined &&
      (job.status === 'completed' || job.status === 'failed' || job.status === 'filtered'));
    if (processed) {
      // A rerun starts from a clean diagnostic slate, as the dashboard's rerun route does.
      clearFailureReason(processed.id);
      allowDraft();
      keepTier();
      keepInstructions(await request('rerun', {
        id: processed.id,
        ...(command.reviewDraft && current.draft === true && processed.draft !== true ? { draft: true } : {}),
      }));
      return;
    }
    const sourceAt = typeof current.updatedAt === 'string' ? Date.parse(current.updatedAt) : NaN;
    if (!Number.isFinite(sourceAt)) return;
    allowDraft();
    keepTier();
    keepInstructions(await request('enqueue', {
      installationId: command.installationId, repositoryId: command.repositoryId, owner: command.owner,
      repo: command.repo, number: command.number, head: current.headSha, sourceAt,
      // Without the flag a mention on a draft is rejected later as a stale revision.
      ...(current.draft === true ? { draft: true as const } : {}),
    }));
  } catch (error) {
    withdrawTier();
    withdrawDraft();
    console.warn(
      `The review of ${command.owner}/${command.repo}#${command.number} could not be requested from a mention ` +
      `(${redact(errorDetail(error))}).`,
    );
  }
}

/** Questions being answered now, so a redelivery that arrives meanwhile does not post a second answer. */
const answering = new Set<number>();
const answerTimeoutMs = 5 * 60_000;

/** The review of this head: the listed job's, else a stored one, since the coordinator lists only the newest jobs. */
async function reviewOfHead(command: IssueCommentCommand, head: string) {
  const listed = (await listJobs()).find((item) => item.repositoryId === command.repositoryId &&
    item.number === command.number && item.head === head && item.commentId === undefined && item.status === 'completed');
  const review = listed ? loadReview(runKey(listed)) : undefined;
  if (listed && review) return { job: listed, review };
  const repo = `${command.owner}/${command.repo}`.toLowerCase();
  const stored = storedReviewIds()
    .filter((entry) => entry.pull?.repo.toLowerCase() === repo && entry.pull.number === command.number)
    .sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0));
  for (const { id } of stored) {
    const older = loadReview(id);
    if (older?.commit?.sha !== head) continue;
    const separator = id.lastIndexOf(':');
    const job: Job = {
      id: id.slice(0, separator), generation: Number(id.slice(separator + 1)), installationId: command.installationId,
      repositoryId: command.repositoryId, owner: command.owner, repo: command.repo, number: command.number, head,
      status: 'completed', createdAt: 0, updatedAt: 0, attempts: 0,
    };
    return { job, review: older };
  }
  return undefined;
}

/**
 * A question mention is answered from the completed review of the current head and posted as a PR comment.
 * With no completed review for that head the question goes to the review path as its instructions. A problem only logs.
 */
async function answerQuestion(
  command: IssueCommentCommand,
  onReviewInstructions?: (request: { owner: string; repo: string; number: number; head: string; instructions: string }) => void,
) {
  if (answering.has(command.commentId)) return;
  answering.add(command.commentId);
  try {
    const current = await currentPullLifecycle(command.installationId, command.owner, command.repo, command.number);
    if (current.state !== 'open') return;
    const found = await reviewOfHead(command, current.headSha);
    if (!found) {
      await reviewOnMention({ ...command, command: 'review' }, onReviewInstructions);
      return;
    }
    // A preview review is private to the dashboard: nothing drawn from it is posted. A durable preview stays one
    // whatever the publication setting says.
    if ((settingsFor(command.owner, command.repo).mode ?? mode) !== 'automatic' || found.review.durablePreview) return;
    const answer = await answerForReview(found.job, found.review, { question: command.instructions ?? '' }, AbortSignal.timeout(answerTimeoutMs));
    const after = await currentPullLifecycle(command.installationId, command.owner, command.repo, command.number);
    if (after.state !== 'open' || after.headSha !== current.headSha) return;
    await postQuestionAnswer({
      installationId: command.installationId, owner: command.owner, repo: command.repo,
      number: command.number, commentId: command.commentId,
    }, answer);
  } catch (error) {
    console.warn(
      `The question on ${command.owner}/${command.repo}#${command.number} could not be answered ` +
      `(${redact(errorDetail(error))}).`,
    );
  } finally {
    answering.delete(command.commentId);
  }
}

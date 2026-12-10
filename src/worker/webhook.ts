import { createHmac, timingSafeEqual } from 'node:crypto';
import { request } from './remote.ts';
import { savePullFacts, type StoredPullFacts } from './store.ts';

const maxWebhookBytes = 1_048_576;
const githubName = /^[A-Za-z0-9_.-]{1,100}$/;
const validSha = /^[\da-f]{40}$/;
const trustedAssociations = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const supportedActions = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

type Projection = {
  installationId: number;
  repositoryId: number;
  owner: string;
  repo: string;
  number: number;
  head: string;
  sourceAt: number;
  /** True when the pull request is a draft. The worker decides whether to review it (P2-04). */
  draft?: true;
  commentId?: number;
  parentCommentId?: number;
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
    ...(pull.draft === true ? { draft: true as const } : {}),
  };
  if (!reply) return metadata;

  const comment = object(payload.comment);
  const commentId = comment?.id;
  const parentCommentId = comment?.in_reply_to_id;
  const association = comment?.author_association;
  if (!positiveInteger(commentId) || !positiveInteger(parentCommentId) ||
    typeof association !== 'string' || !trustedAssociations.has(association) ||
    object(comment?.user)?.type !== 'User') return null;
  return { ...metadata, commentId, parentCommentId };
}

/**
 * The pull-request facts the filters need: labels, author, base branch, title
 * and description. They are read from the same payload that is projected into
 * the enqueue request, and stay on the worker (P2-03).
 */
export function projectFacts(raw: unknown, projection: Projection): StoredPullFacts | undefined {
  const pull = object(object(raw)?.pull_request);
  if (!pull) return undefined;
  const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : undefined);
  const labels = Array.isArray(pull.labels)
    ? pull.labels.map((label) => object(label)?.name).filter((name): name is string => typeof name === 'string')
      .slice(0, 50).map((name) => name.slice(0, 100))
    : [];
  return {
    owner: projection.owner,
    repo: projection.repo,
    number: projection.number,
    head: projection.head,
    draft: pull.draft === true,
    labels,
    author: text(object(pull.user)?.login, 100),
    baseBranch: text(object(pull.base)?.ref, 200),
    title: text(pull.title, 300),
    description: text(pull.body, 4_000),
    receivedAt: Date.now(),
  };
}

export async function receiveWebhook(input: {
  bytes: Uint8Array;
  event: string | null;
  signature: string;
  secret: string;
  allowedInstallationId: number;
}) {
  if (input.bytes.length > maxWebhookBytes) return { status: 413 as const };
  if (!signatureValid(input.bytes, input.signature, input.secret)) return { status: 401 as const };
  if (input.event !== 'pull_request' && input.event !== 'pull_request_review_comment') {
    return { status: 204 as const };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(input.bytes));
  } catch {
    return { status: 400 as const };
  }
  const projection = projectEvent(raw, input.allowedInstallationId, input.event === 'pull_request_review_comment');
  if (projection) {
    // A follow-up comment needs no pull-request facts; a review does (P2-03).
    if (input.event === 'pull_request') {
      const facts = projectFacts(raw, projection);
      if (facts) savePullFacts(facts);
    }
    await request('enqueue', projection);
  }
  return { status: 204 as const };
}

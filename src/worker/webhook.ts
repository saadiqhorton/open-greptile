import { createHmac, timingSafeEqual } from 'node:crypto';
import { request } from './remote.ts';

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

export async function receiveWebhook(input: {
  bytes: Uint8Array;
  event: string | null;
  signature: string;
  secret: string;
  allowedInstallationId: number;
}) {
  if (input.bytes.length > maxWebhookBytes) return { status: 413 as const };
  if (!signatureValid(input.bytes, input.signature, input.secret)) return { status: 401 as const };
  // GitHub sends these when the App is installed, removed, or given different repositories;
  // the caller drops its cached repository list so the dashboard sees the change.
  if (input.event === 'installation' || input.event === 'installation_repositories') return { status: 204 as const, accessChanged: true as const };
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
  if (projection) await request('enqueue', projection);
  return { status: 204 as const };
}

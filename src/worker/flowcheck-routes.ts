// Flowcheck dashboard API handlers. Each takes request parts that are already parsed and
// returns the status and body to send. Auth, origin checks and body parsing belong to main.ts.
import { resolve } from 'node:path';
import type { EvidenceStore } from '../flowcheck/evidence.ts';
import { contentTypeFor } from '../flowcheck/evidence.ts';
import { isEvidenceExpired } from '../flowcheck/retention.ts';
import type { SandboxStatus } from '../flowcheck/sandbox/image.ts';
import type { FlowcheckStore } from '../flowcheck/store.ts';
import type { FlowApproval } from '../flowcheck/types.ts';

export interface FlowcheckRoutesDeps {
  store: FlowcheckStore;
  evidence: EvidenceStore;
  /** Starts a run in the background and returns its runId. */
  startRun: (input: { owner: string; repo: string; number: number; head: string; trigger: 'manual' }) => Promise<string>;
  /** Starts a run of saved flows on the default branch, with no pull request. Throws OnDemandRefusal when it cannot start. */
  startOnDemandRun: (input: { owner: string; repo: string; flowIds?: string[] }) => Promise<string>;
  /** The sha256 of the current DRAFT flow with this id in the repo, or undefined when there is no draft. */
  findDraftHash: (owner: string, repo: string, flowId: string) => Promise<string | undefined>;
  /** The worker's sandbox image. startBuild returns false when this worker cannot build it (demo mode). */
  sandbox: { status: () => Promise<SandboxStatus>; startBuild: () => boolean };
}

/** An on-demand run that cannot start. The route turns it into a 409 and nothing is saved. */
export class OnDemandRefusal extends Error {
  readonly code: 'build_needed' | 'no_flows' | 'run_in_progress';

  constructor(code: 'build_needed' | 'no_flows' | 'run_in_progress') {
    super(code);
    this.name = 'OnDemandRefusal';
    this.code = code;
  }
}

export interface RouteResult {
  status: number;
  body: unknown;
}

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const FLOW_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
// Saved flows (journeys) are keyed by a UUID or a slug, never anything with a path or space.
const JOURNEY_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const CONTENT_HASH = /^[0-9a-f]{64}$/i;
const LIMIT = /^[0-9]{1,3}$/;
const NUMBER = /^[0-9]{1,15}$/;

const INVALID: RouteResult = { status: 400, body: { error: 'invalid_request' } };

function ok(body: unknown): RouteResult {
  return { status: 200, body };
}

function repoRef(owner: unknown, repo: unknown): { owner: string; repo: string } | undefined {
  if (typeof owner !== 'string' || typeof repo !== 'string') return undefined;
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return undefined;
  return { owner, repo };
}

function recordBody(body: unknown): Record<string, unknown> | undefined {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  return body as Record<string, unknown>;
}

function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function flowId(value: unknown): string | undefined {
  return typeof value === 'string' && FLOW_ID.test(value) ? value : undefined;
}

function commit(value: unknown): string | undefined {
  return typeof value === 'string' && COMMIT.test(value) ? value : undefined;
}

/** GET /api/flowcheck/runs?owner&repo&number&limit */
export async function listRunsHandler(deps: FlowcheckRoutesDeps, query: { owner?: string; repo?: string; number?: string; limit?: string }): Promise<RouteResult> {
  const ref = repoRef(query.owner, query.repo);
  if (!ref) return INVALID;
  let number: number | undefined;
  if (query.number !== undefined) {
    if (typeof query.number !== 'string' || !NUMBER.test(query.number)) return INVALID;
    number = positiveInteger(Number(query.number));
    if (number === undefined) return INVALID;
  }
  let limit = 20;
  if (query.limit !== undefined) {
    if (typeof query.limit !== 'string' || !LIMIT.test(query.limit)) return INVALID;
    limit = Number(query.limit);
    if (limit < 1 || limit > 100) return INVALID;
  }
  const runs = deps.store.listRuns({ ...ref, ...(number === undefined ? {} : { number }), limit });
  return ok({ runs });
}

/** GET /api/flowcheck/runs/:id */
export async function runHandler(deps: FlowcheckRoutesDeps, id: string): Promise<RouteResult> {
  const run = deps.store.loadRun(id);
  if (!run) return { status: 404, body: { error: 'run_not_found' } };
  const artifacts = await deps.evidence.listArtifacts(id);
  return ok({ run, artifacts });
}

/** GET /api/flowcheck/runs/:id/artifacts/:name. Returns the file path for the server to stream. */
export async function artifactHandler(deps: FlowcheckRoutesDeps, id: string, name: string): Promise<RouteResult> {
  const notFound: RouteResult = { status: 404, body: { error: 'artifact_not_found' } };
  if (typeof id !== 'string' || typeof name !== 'string') return notFound;
  const run = deps.store.loadRun(id);
  if (run && isEvidenceExpired(run, Date.now())) {
    return { status: 410, body: { error: 'artifact_expired' } };
  }
  try {
    const file = resolve(deps.evidence.resolveArtifact(id, name));
    return ok({ file, contentType: contentTypeFor(name) });
  } catch {
    return notFound;
  }
}

/** POST /api/flowcheck/flows/approve. The hash must equal the current draft hash, or the call is refused with 409. */
export async function approveHandler(deps: FlowcheckRoutesDeps, body: unknown, approvedBy: string): Promise<RouteResult> {
  const input = recordBody(body);
  const ref = repoRef(input?.owner, input?.repo);
  const id = flowId(input?.flowId);
  const hash = typeof input?.contentHash === 'string' && CONTENT_HASH.test(input.contentHash) ? input.contentHash.toLowerCase() : undefined;
  if (!ref || !id || !hash) return INVALID;
  const draftHash = await deps.findDraftHash(ref.owner, ref.repo, id);
  if (draftHash === undefined || draftHash.toLowerCase() !== hash) return { status: 409, body: { error: 'draft_mismatch' } };
  const approval: FlowApproval = { ...ref, flowId: id, contentHash: hash, approvedBy, approvedAt: Date.now() };
  deps.store.approveFlow(approval);
  return ok({ approval });
}

/** POST /api/flowcheck/flows/revoke. Revoking an approval that does not exist still succeeds. */
export async function revokeHandler(deps: FlowcheckRoutesDeps, body: unknown): Promise<RouteResult> {
  const input = recordBody(body);
  const ref = repoRef(input?.owner, input?.repo);
  const id = flowId(input?.flowId);
  if (!ref || !id) return INVALID;
  deps.store.revokeFlow(ref.owner, ref.repo, id);
  return ok({ ok: true });
}

/** POST /api/flowcheck/runs. Body: { owner, repo, number, head }. The worker resolves the base branch itself. */
export async function manualRunHandler(deps: FlowcheckRoutesDeps, body: unknown): Promise<RouteResult> {
  const input = recordBody(body);
  const ref = repoRef(input?.owner, input?.repo);
  const number = positiveInteger(input?.number);
  const head = commit(input?.head);
  if (!ref || number === undefined || !head) return INVALID;
  const runId = await deps.startRun({ ...ref, number, head, trigger: 'manual' });
  return { status: 202, body: { runId } };
}

/**
 * POST /api/flowcheck/runs/on-demand. Body: { owner, repo, flowIds? }. Runs the saved flows (all of
 * them without flowIds) on the default branch. 409 build_needed or no_flows when nothing can start.
 */
export async function onDemandRunHandler(deps: FlowcheckRoutesDeps, body: unknown): Promise<RouteResult> {
  const input = recordBody(body);
  const ref = repoRef(input?.owner, input?.repo);
  if (!ref) return INVALID;
  let flowIds: string[] | undefined;
  if (input?.flowIds !== undefined) {
    if (!Array.isArray(input.flowIds) || input.flowIds.length > 100) return INVALID;
    const ids = input.flowIds.map((value: unknown) => (typeof value === 'string' && JOURNEY_ID.test(value) ? value : undefined));
    if (ids.some((id) => id === undefined)) return INVALID;
    flowIds = ids as string[];
  }
  try {
    const runId = await deps.startOnDemandRun({ ...ref, ...(flowIds === undefined ? {} : { flowIds }) });
    return { status: 202, body: { runId } };
  } catch (error) {
    if (error instanceof OnDemandRefusal) return { status: 409, body: { error: error.code } };
    throw error;
  }
}

/** GET /api/flowcheck/candidates?owner&repo. Head-only flows seen on PR heads, newest first. */
export async function listCandidatesHandler(deps: FlowcheckRoutesDeps, query: { owner?: string; repo?: string }): Promise<RouteResult> {
  const ref = repoRef(query.owner, query.repo);
  if (!ref) return INVALID;
  return ok({ candidates: deps.store.listCandidates(ref.owner, ref.repo) });
}

/** GET /api/flowcheck/approvals?owner&repo */
export async function approvalsHandler(deps: FlowcheckRoutesDeps, query: { owner?: string; repo?: string }): Promise<RouteResult> {
  const ref = repoRef(query.owner, query.repo);
  if (!ref) return INVALID;
  return ok({ approvals: deps.store.listApprovals(ref.owner, ref.repo) });
}

/** GET /api/flowcheck/sandbox: whether Docker answers and whether the sandbox image is ready. */
export async function sandboxStatusHandler(deps: FlowcheckRoutesDeps): Promise<RouteResult> {
  return ok(await deps.sandbox.status());
}

/** POST /api/flowcheck/sandbox/build: starts building the sandbox image in the background. */
export function sandboxBuildHandler(deps: FlowcheckRoutesDeps): RouteResult {
  return deps.sandbox.startBuild() ? { status: 202, body: { state: 'building' } } : { status: 409, body: { error: 'build_unavailable' } };
}

type RouteEntry = { method: string; handler: string; pattern: RegExp };

// Exact paths only. Each pattern captures its params in order.
const ROUTES: RouteEntry[] = [
  { method: 'GET', handler: 'listRunsHandler', pattern: /^\/api\/flowcheck\/runs$/ },
  { method: 'POST', handler: 'manualRunHandler', pattern: /^\/api\/flowcheck\/runs$/ },
  { method: 'POST', handler: 'onDemandRunHandler', pattern: /^\/api\/flowcheck\/runs\/on-demand$/ },
  { method: 'GET', handler: 'runHandler', pattern: /^\/api\/flowcheck\/runs\/([^/]+)$/ },
  { method: 'GET', handler: 'artifactHandler', pattern: /^\/api\/flowcheck\/runs\/([^/]+)\/artifacts\/([^/]+)$/ },
  { method: 'POST', handler: 'approveHandler', pattern: /^\/api\/flowcheck\/flows\/approve$/ },
  { method: 'POST', handler: 'revokeHandler', pattern: /^\/api\/flowcheck\/flows\/revoke$/ },
  { method: 'GET', handler: 'approvalsHandler', pattern: /^\/api\/flowcheck\/approvals$/ },
  { method: 'GET', handler: 'listCandidatesHandler', pattern: /^\/api\/flowcheck\/candidates$/ },
  { method: 'GET', handler: 'sandboxStatusHandler', pattern: /^\/api\/flowcheck\/sandbox$/ },
  { method: 'POST', handler: 'sandboxBuildHandler', pattern: /^\/api\/flowcheck\/sandbox\/build$/ },
];

const PARAM_NAMES: Record<string, string[]> = {
  runHandler: ['id'],
  artifactHandler: ['id', 'name'],
};

/** Maps a method and pathname to the Flowcheck handler that serves them, with decoded path params. */
export function flowcheckRouteFor(method: string, pathname: string): { handler: string; params: Record<string, string> } | undefined {
  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const match = route.pattern.exec(pathname);
    if (!match) continue;
    const names = PARAM_NAMES[route.handler] ?? [];
    const params: Record<string, string> = {};
    for (const [index, name] of names.entries()) {
      try {
        params[name] = decodeURIComponent(match[index + 1] ?? '');
      } catch {
        return undefined;
      }
    }
    return { handler: route.handler, params };
  }
  return undefined;
}

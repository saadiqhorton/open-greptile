// Flowcheck journey API: journeys a person writes, and proposals the model made for a pull request.
// Returns undefined for paths it does not serve, so main.ts can try the next route module.
import type { AuditAction, AuditLog } from './audit-log.ts';
import type { RouteResult } from './flowcheck-routes.ts';
import type { ApiRequest } from './flowcheck-settings-routes.ts';
import { journeyDraftSchema, type JourneyStore } from '../flowcheck/journeys/store.ts';
import type { Journey, JourneyDraft } from '../flowcheck/types.ts';

export interface JourneyRoutesDeps {
  store: JourneyStore;
  audit: AuditLog;
  now?: () => number;
}

type Repo = { owner: string; repo: string };

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const JOURNEYS = '/api/flowcheck/journeys';
const JOURNEY = /^\/api\/flowcheck\/journeys\/([A-Za-z0-9_-]{1,100})$/;
const HISTORY = /^\/api\/flowcheck\/journeys\/([A-Za-z0-9_-]{1,100})\/history$/;
const PROPOSAL = /^\/api\/flowcheck\/proposals\/([A-Za-z0-9_-]{1,100})\/(approve|dismiss)$/;

export type JourneyRoute = (request: ApiRequest) => Promise<RouteResult | undefined>;

export function createJourneyRoutes(deps: JourneyRoutesDeps): JourneyRoute {
  return async (request) => {
    const { method, path } = request;
    if (path === JOURNEYS) {
      if (method === 'GET') return listJourneys(deps, request.query);
      if (method === 'POST') return createJourney(deps, request);
      return undefined;
    }
    const journey = JOURNEY.exec(path);
    if (journey) {
      if (method === 'PUT') return updateJourney(deps, request, journey[1]);
      if (method === 'DELETE') return deleteJourney(deps, request, journey[1]);
      return undefined;
    }
    const history = HISTORY.exec(path);
    if (history && method === 'GET') return { status: 200, body: { runs: deps.store.history(history[1]) } };
    const proposal = PROPOSAL.exec(path);
    if (proposal && method === 'POST') {
      return proposal[2] === 'approve'
        ? approveProposal(deps, request, proposal[1])
        : dismissProposal(deps, request, proposal[1]);
    }
    return undefined;
  };
}

function listJourneys(deps: JourneyRoutesDeps, query: Record<string, string>): RouteResult {
  const ref = repoOf(query);
  if (isResult(ref)) return ref;
  return {
    status: 200,
    body: { journeys: deps.store.list(ref.owner, ref.repo), proposals: deps.store.listProposals(ref.owner, ref.repo) },
  };
}

function createJourney(deps: JourneyRoutesDeps, request: ApiRequest): RouteResult {
  const body = bodyOf(request.body);
  if (!body) return fieldError('invalid_request', 'body');
  const ref = repoOf(body);
  if (isResult(ref)) return ref;
  const draft = parseDraft(body.draft);
  if (isResult(draft)) return draft;
  const at = timestamp(deps);
  const journey = deps.store.create(ref.owner, ref.repo, draft, { origin: 'custom', author: request.actor, now: at });
  recordChange(deps, request.actor, 'journey.create', journey, at, { steps: draft.steps.length });
  return { status: 201, body: { journey } };
}

function updateJourney(deps: JourneyRoutesDeps, request: ApiRequest, id: string): RouteResult {
  const body = bodyOf(request.body);
  if (!body) return fieldError('invalid_request', 'body');
  const draft = parseDraft(body.draft);
  if (isResult(draft)) return draft;
  const expected = body.expectedUpdatedAt;
  if (expected !== undefined && !isTimestamp(expected)) return fieldError('invalid_request', 'expectedUpdatedAt');
  const existing = deps.store.get(id);
  if (!existing) return notFound('journey_not_found');
  if (expected !== undefined && expected !== existing.updatedAt) {
    return { status: 409, body: { error: 'journey_changed', message: 'The journey was changed by someone else. Reload it and try again.' } };
  }
  const at = timestamp(deps);
  const journey = deps.store.update(id, draft, at);
  if (!journey) return notFound('journey_not_found');
  recordChange(deps, request.actor, 'journey.update', journey, at, { steps: draft.steps.length });
  return { status: 200, body: { journey } };
}

function deleteJourney(deps: JourneyRoutesDeps, request: ApiRequest, id: string): RouteResult {
  const existing = deps.store.get(id);
  if (!existing) return notFound('journey_not_found');
  deps.store.delete(id);
  recordChange(deps, request.actor, 'journey.delete', existing, timestamp(deps));
  return { status: 200, body: { ok: true } };
}

function approveProposal(deps: JourneyRoutesDeps, request: ApiRequest, id: string): RouteResult {
  const at = timestamp(deps);
  const journey = deps.store.approveProposal(id, request.actor, at);
  if (!journey) return notFound('proposal_not_found');
  recordChange(deps, request.actor, 'journey.approve', journey, at);
  return { status: 200, body: { journey } };
}

/** Dismissal names the repository so the proposal is looked up and audited in that scope only. */
function dismissProposal(deps: JourneyRoutesDeps, request: ApiRequest, id: string): RouteResult {
  const ref = repoOf(request.query);
  if (isResult(ref)) return ref;
  const pending = deps.store.listProposals(ref.owner, ref.repo).some((proposal) => proposal.id === id);
  if (!pending || !deps.store.dismissProposal(id)) return notFound('proposal_not_found');
  deps.audit.record({
    actor: request.actor,
    action: 'journey.dismiss',
    scope: `${ref.owner}/${ref.repo}`,
    target: id,
    at: timestamp(deps),
  });
  return { status: 200, body: { ok: true } };
}

function recordChange(
  deps: JourneyRoutesDeps,
  actor: string,
  action: AuditAction,
  journey: Pick<Journey, 'id' | 'owner' | 'repo'>,
  at: number,
  detail?: Record<string, number>,
): void {
  deps.audit.record({ actor, action, scope: `${journey.owner}/${journey.repo}`, target: journey.id, detail, at });
}

function timestamp(deps: JourneyRoutesDeps): number {
  return deps.now?.() ?? Date.now();
}

function isResult(value: unknown): value is RouteResult {
  return typeof value === 'object' && value !== null && 'status' in value;
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function bodyOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function repoOf(source: Record<string, unknown>): Repo | RouteResult {
  const { owner, repo } = source;
  if (typeof owner !== 'string' || !OWNER.test(owner)) return fieldError('invalid_request', 'owner');
  if (typeof repo !== 'string' || !REPO.test(repo)) return fieldError('invalid_request', 'repo');
  return { owner, repo };
}

/** Returns the trimmed draft, or a 400 that names the first field that is wrong. */
function parseDraft(value: unknown): JourneyDraft | RouteResult {
  const parsed = journeyDraftSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const path = issue.path.map(String).join('.');
  return {
    status: 400,
    body: { error: 'invalid_draft', field: path ? `draft.${path}` : 'draft', message: issue.message },
  };
}

function fieldError(error: string, field: string): RouteResult {
  return { status: 400, body: { error, field } };
}

function notFound(error: string): RouteResult {
  return { status: 404, body: { error } };
}

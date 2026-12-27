import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { JourneyStore } from '../flowcheck/journeys/store.ts';
import type { JourneyDraft, JourneyResult } from '../flowcheck/types.ts';
import { AuditLog } from './audit-log.ts';
import { createJourneyRoutes, type JourneyRoute } from './flowcheck-journey-routes.ts';
import type { ApiRequest } from './flowcheck-settings-routes.ts';

let store: JourneyStore;
let audit: AuditLog;
let clock: number;
let route: JourneyRoute;

beforeEach(() => {
  const database = new DatabaseSync(':memory:');
  store = new JourneyStore(database);
  audit = new AuditLog(database);
  clock = 1000;
  route = createJourneyRoutes({ store, audit, now: () => clock });
});

function request(method: string, path: string, options: { query?: Record<string, string>; body?: unknown; actor?: string } = {}): ApiRequest {
  return { method, path, query: options.query ?? {}, body: options.body, actor: options.actor ?? 'ana' };
}

function draft(title = 'Checkout works'): JourneyDraft {
  return {
    title,
    description: 'A shopper buys one item.',
    goal: 'The order is placed.',
    steps: [{ action: 'Open the shop and add an item', checks: ['The cart shows one item'] }],
  };
}

const repo = { owner: 'acme', repo: 'widgets' };

function resultFor(journeyId: string): JourneyResult {
  return { journeyId, title: 'Checkout works', origin: 'custom', status: 'passed', steps: [], captions: [], durationMs: 1200 };
}

describe('journey routes: create and list', () => {
  it('creates a custom journey authored by the actor and records the change', async () => {
    const response = await route(request('POST', '/api/flowcheck/journeys', { body: { ...repo, draft: draft() }, actor: 'ana' }));
    expect(response?.status).toBe(201);
    expect(response?.body).toMatchObject({ journey: { origin: 'custom', author: 'ana', owner: 'acme', title: 'Checkout works' } });
    const stored = store.list('acme', 'widgets');
    expect(stored).toHaveLength(1);
    expect(audit.list({ scope: 'acme/widgets' }).entries[0]).toMatchObject({ action: 'journey.create', actor: 'ana', target: stored[0].id, at: 1000 });
  });

  it('names the field that fails validation and stores nothing', async () => {
    const bad = draft('Secret title');
    bad.steps[0].action = '';
    const response = await route(request('POST', '/api/flowcheck/journeys', { body: { ...repo, draft: bad } }));
    expect(response).toEqual({ status: 400, body: expect.objectContaining({ error: 'invalid_draft', field: 'draft.steps.0.action' }) });
    expect(JSON.stringify(response?.body)).not.toContain('Secret title');
    expect(store.list('acme', 'widgets')).toEqual([]);
  });

  it('refuses a check that spans two lines', async () => {
    const bad = draft();
    bad.steps[0].checks = ['first line\nsecond line'];
    const response = await route(request('POST', '/api/flowcheck/journeys', { body: { ...repo, draft: bad } }));
    expect(response?.body).toMatchObject({ error: 'invalid_draft', field: 'draft.steps.0.checks.0' });
  });

  it('refuses a missing draft and an invalid owner by field name', async () => {
    expect(await route(request('POST', '/api/flowcheck/journeys', { body: repo }))).toEqual({
      status: 400,
      body: expect.objectContaining({ error: 'invalid_draft', field: 'draft' }),
    });
    expect(await route(request('POST', '/api/flowcheck/journeys', { body: { owner: 'bad owner', repo: 'widgets', draft: draft() } }))).toEqual({
      status: 400,
      body: { error: 'invalid_request', field: 'owner' },
    });
  });

  it('lists journeys and pending proposals for one repository, sorted by title', async () => {
    store.create('acme', 'widgets', draft('Zeta'), { origin: 'custom', author: 'ana', now: 1 });
    store.create('acme', 'widgets', draft('alpha'), { origin: 'custom', author: 'ana', now: 1 });
    store.create('other', 'widgets', draft('Elsewhere'), { origin: 'custom', author: 'ana', now: 1 });
    store.saveProposals('acme', 'widgets', 7, 'head1', [draft('Proposed')], 5);
    const response = await route(request('GET', '/api/flowcheck/journeys', { query: { owner: 'acme', repo: 'widgets' } }));
    expect(response?.status).toBe(200);
    expect(response?.body).toMatchObject({
      journeys: [{ title: 'alpha' }, { title: 'Zeta' }],
      proposals: [{ draft: { title: 'Proposed' } }],
    });
  });

  it('refuses a list request without a repository', async () => {
    expect(await route(request('GET', '/api/flowcheck/journeys', { query: { owner: 'acme' } }))).toEqual({
      status: 400,
      body: { error: 'invalid_request', field: 'repo' },
    });
  });
});

describe('journey routes: update and delete', () => {
  function createOne(): string {
    return store.create('acme', 'widgets', draft(), { origin: 'custom', author: 'ana', now: 1000 }).id;
  }

  it('updates a journey without an expected timestamp', async () => {
    const id = createOne();
    clock = 2000;
    const response = await route(request('PUT', `/api/flowcheck/journeys/${id}`, { body: { draft: draft('Renamed') } }));
    expect(response?.status).toBe(200);
    expect(response?.body).toMatchObject({ journey: { title: 'Renamed', updatedAt: 2000 } });
    expect(audit.list({ scope: 'acme/widgets' }).entries[0].action).toBe('journey.update');
  });

  it('refuses a stale expected timestamp with 409 and leaves the journey as it was', async () => {
    const id = createOne();
    clock = 2000;
    store.update(id, draft('Someone else'), 1500);
    const response = await route(request('PUT', `/api/flowcheck/journeys/${id}`, { body: { draft: draft('Mine'), expectedUpdatedAt: 1000 } }));
    expect(response).toEqual({ status: 409, body: expect.objectContaining({ error: 'journey_changed' }) });
    expect(store.get(id)?.title).toBe('Someone else');
  });

  it('accepts the current expected timestamp', async () => {
    const id = createOne();
    const response = await route(request('PUT', `/api/flowcheck/journeys/${id}`, { body: { draft: draft('Mine'), expectedUpdatedAt: 1000 } }));
    expect(response?.status).toBe(200);
    expect(store.get(id)?.title).toBe('Mine');
  });

  it('refuses an expected timestamp that is not a non-negative integer', async () => {
    const id = createOne();
    const response = await route(request('PUT', `/api/flowcheck/journeys/${id}`, { body: { draft: draft(), expectedUpdatedAt: '1000' } }));
    expect(response).toEqual({ status: 400, body: { error: 'invalid_request', field: 'expectedUpdatedAt' } });
  });

  it('answers 404 when updating or deleting a journey that does not exist', async () => {
    expect(await route(request('PUT', '/api/flowcheck/journeys/missing', { body: { draft: draft() } }))).toEqual({
      status: 404,
      body: { error: 'journey_not_found' },
    });
    expect(await route(request('DELETE', '/api/flowcheck/journeys/missing'))).toEqual({
      status: 404,
      body: { error: 'journey_not_found' },
    });
  });

  it('deletes a journey and keeps its past results readable', async () => {
    const id = createOne();
    store.saveResult('run-1', 'acme', 'widgets', 7, resultFor(id), 1500);
    const deleted = await route(request('DELETE', `/api/flowcheck/journeys/${id}`));
    expect(deleted).toEqual({ status: 200, body: { ok: true } });
    expect(store.get(id)).toBeUndefined();
    const history = await route(request('GET', `/api/flowcheck/journeys/${id}/history`));
    expect(history?.body).toMatchObject({ runs: [{ runId: 'run-1', prNumber: 7, finishedAt: 1500 }] });
    expect(audit.list({ scope: 'acme/widgets' }).entries[0].action).toBe('journey.delete');
  });
});

describe('journey routes: proposals', () => {
  it('approves a proposal into a generated journey authored by the approver', async () => {
    store.saveProposals('acme', 'widgets', 7, 'head1', [draft('Proposed')], 5);
    const [proposal] = store.listProposals('acme', 'widgets');
    const response = await route(request('POST', `/api/flowcheck/proposals/${proposal.id}/approve`, { actor: 'ben' }));
    expect(response?.status).toBe(200);
    expect(response?.body).toMatchObject({ journey: { origin: 'generated', author: 'ben' } });
    expect(store.listProposals('acme', 'widgets')).toEqual([]);
    expect(await route(request('POST', `/api/flowcheck/proposals/${proposal.id}/approve`))).toEqual({
      status: 404,
      body: { error: 'proposal_not_found' },
    });
    expect(audit.list({ scope: 'acme/widgets' }).entries[0].action).toBe('journey.approve');
  });

  it('dismisses a proposal only within the repository it belongs to', async () => {
    store.saveProposals('acme', 'widgets', 7, 'head1', [draft('Proposed')], 5);
    const [proposal] = store.listProposals('acme', 'widgets');
    const elsewhere = await route(request('POST', `/api/flowcheck/proposals/${proposal.id}/dismiss`, { query: { owner: 'other', repo: 'widgets' } }));
    expect(elsewhere).toEqual({ status: 404, body: { error: 'proposal_not_found' } });
    expect(store.listProposals('acme', 'widgets')).toHaveLength(1);

    const dismissed = await route(request('POST', `/api/flowcheck/proposals/${proposal.id}/dismiss`, { query: { owner: 'acme', repo: 'widgets' } }));
    expect(dismissed).toEqual({ status: 200, body: { ok: true } });
    expect(store.listProposals('acme', 'widgets')).toEqual([]);
    expect(audit.list({ scope: 'acme/widgets' }).entries[0]).toMatchObject({ action: 'journey.dismiss', target: proposal.id });
  });
});

describe('journey routes: paths it does not serve', () => {
  it('returns undefined so the next route module can answer', async () => {
    expect(await route(request('GET', '/api/flowcheck/settings'))).toBeUndefined();
    expect(await route(request('GET', '/api/flowcheck/journeys/abc'))).toBeUndefined();
    expect(await route(request('PUT', '/api/flowcheck/journeys'))).toBeUndefined();
  });
});

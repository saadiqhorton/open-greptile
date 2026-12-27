import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JourneyError, JourneyStore, journeyDraftSchema, journeyHash, openJourneyStore } from './store.ts';
import type { JourneyDraft, JourneyResult } from '../types.ts';

let dir: string;
let store: JourneyStore | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'journey-store-'));
});

afterEach(() => {
  store?.close();
  store = undefined;
  rmSync(dir, { recursive: true, force: true });
});

function open(name = 'journeys.sqlite'): JourneyStore {
  store = openJourneyStore(join(dir, name));
  return store;
}

function draft(overrides: Partial<JourneyDraft> = {}): JourneyDraft {
  return {
    title: 'Sign in',
    description: 'A user signs in with email',
    goal: 'Reach the dashboard',
    steps: [{ action: 'Open the login page', checks: ['The sign-in form is visible'] }],
    ...overrides,
  };
}

function result(journeyId: string, status: JourneyResult['status'] = 'passed'): JourneyResult {
  return {
    journeyId,
    title: 'Sign in',
    origin: 'custom',
    status,
    steps: [],
    captions: [],
    durationMs: 1000,
  };
}

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof JourneyError ? error.code : 'unexpected';
  }
  return undefined;
}

describe('journeyDraftSchema', () => {
  it('trims text fields', () => {
    const parsed = journeyDraftSchema.parse(draft({ title: '  Sign in  ', steps: [{ action: ' Open ', checks: [' Visible '] }] }));
    expect(parsed.title).toBe('Sign in');
    expect(parsed.steps[0]).toEqual({ action: 'Open', checks: ['Visible'] });
  });

  it('accepts a starting point and rejects unknown keys', () => {
    expect(journeyDraftSchema.parse(draft({ startingPoint: '/login' })).startingPoint).toBe('/login');
    expect(journeyDraftSchema.safeParse({ ...draft(), extra: true }).success).toBe(false);
  });

  it('enforces length limits at their boundaries', () => {
    expect(journeyDraftSchema.safeParse(draft({ title: 'a'.repeat(120) })).success).toBe(true);
    expect(journeyDraftSchema.safeParse(draft({ title: 'a'.repeat(121) })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ description: 'a'.repeat(2000) })).success).toBe(true);
    expect(journeyDraftSchema.safeParse(draft({ description: 'a'.repeat(2001) })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ goal: '   ' })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ startingPoint: 'a'.repeat(2001) })).success).toBe(false);
  });

  it('FLOW-FOLDER empty/whitespace folder is dropped', () => {
    expect(journeyDraftSchema.parse(draft({ folder: '   ' })).folder).toBeUndefined();
    expect(journeyDraftSchema.parse(draft({ folder: '' })).folder).toBeUndefined();
    expect(JSON.stringify(journeyDraftSchema.parse(draft({ folder: '  ' })))).not.toContain('folder');
  });

  it('FLOW-FOLDER a 61-character folder is rejected', () => {
    expect(journeyDraftSchema.safeParse(draft({ folder: 'a'.repeat(60) })).success).toBe(true);
    expect(journeyDraftSchema.safeParse(draft({ folder: 'a'.repeat(61) })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ folder: 'Billing\u0007' })).success).toBe(false);
  });

  it('enforces step and check limits', () => {
    const step = { action: 'Click', checks: [] as string[] };
    expect(journeyDraftSchema.safeParse(draft({ steps: [] })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ steps: Array.from({ length: 100 }, () => step) })).success).toBe(true);
    expect(journeyDraftSchema.safeParse(draft({ steps: Array.from({ length: 101 }, () => step) })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ steps: [{ action: 'a'.repeat(1001), checks: [] }] })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ steps: [{ action: 'Click', checks: Array(20).fill('ok') }] })).success).toBe(true);
    expect(journeyDraftSchema.safeParse(draft({ steps: [{ action: 'Click', checks: Array(21).fill('ok') }] })).success).toBe(false);
  });

  it('requires each check to be a single line of at most 500 characters', () => {
    expect(journeyDraftSchema.safeParse(draft({ steps: [{ action: 'Click', checks: ['a'.repeat(500)] }] })).success).toBe(true);
    expect(journeyDraftSchema.safeParse(draft({ steps: [{ action: 'Click', checks: ['a'.repeat(501)] }] })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ steps: [{ action: 'Click', checks: ['first\nsecond'] }] })).success).toBe(false);
    expect(journeyDraftSchema.safeParse(draft({ steps: [{ action: 'Click', checks: ['first\r\nsecond'] }] })).success).toBe(false);
  });
});

describe('journeyHash', () => {
  it('ignores key order and surrounding spaces', () => {
    const reordered = {
      steps: [{ checks: ['The sign-in form is visible'], action: 'Open the login page' }],
      goal: 'Reach the dashboard',
      description: 'A user signs in with email',
      title: '  Sign in  ',
    } as JourneyDraft;
    expect(journeyHash(reordered)).toBe(journeyHash(draft()));
  });

  it('changes when the content changes', () => {
    expect(journeyHash(draft({ goal: 'Reach billing' }))).not.toBe(journeyHash(draft()));
  });

  it('returns a SHA-256 hex digest', () => {
    expect(journeyHash(draft())).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses an invalid draft', () => {
    expect(codeOf(() => journeyHash(draft({ title: '' })))).toBe('invalid_draft');
  });
});

describe('JourneyStore journeys', () => {
  it('creates and reads back a journey', () => {
    const journey = open().create('Acme', 'Web', draft(), { origin: 'custom', author: 'saadiq', now: 100 });
    expect(journey).toMatchObject({
      owner: 'Acme',
      repo: 'Web',
      origin: 'custom',
      author: 'saadiq',
      createdAt: 100,
      updatedAt: 100,
      title: 'Sign in',
    });
    expect(store?.get(journey.id)).toEqual(journey);
  });

  it('refuses an invalid draft and stores nothing', () => {
    const db = open();
    expect(codeOf(() => db.create('acme', 'web', draft({ steps: [] }), { origin: 'custom', author: 'a', now: 1 }))).toBe('invalid_draft');
    expect(db.list('acme', 'web')).toEqual([]);
  });

  it('refuses a duplicate id', () => {
    const db = open();
    db.create('acme', 'web', draft(), { origin: 'custom', author: 'a', now: 1, id: 'fixed' });
    expect(codeOf(() => db.create('acme', 'web', draft(), { origin: 'custom', author: 'a', now: 2, id: 'fixed' }))).toBe('duplicate_id');
  });

  it('returns undefined for an unknown id', () => {
    expect(open().get('missing')).toBeUndefined();
  });

  it('lists a repository’s journeys sorted by title, ignoring owner and repo case', () => {
    const db = open();
    const options = { origin: 'custom' as const, author: 'a', now: 1 };
    db.create('Acme', 'Web', draft({ title: 'beta' }), options);
    db.create('acme', 'WEB', draft({ title: 'Alpha' }), options);
    db.create('acme', 'web', draft({ title: 'gamma' }), options);
    db.create('acme', 'api', draft({ title: 'other repo' }), options);
    expect(db.list('ACME', 'web').map((journey) => journey.title)).toEqual(['Alpha', 'beta', 'gamma']);
  });

  it('updates the draft and keeps identity fields', () => {
    const db = open();
    const created = db.create('acme', 'web', draft(), { origin: 'generated', author: 'model', now: 100 });
    const updated = db.update(created.id, draft({ title: 'Renamed' }), 500);
    expect(updated).toMatchObject({ id: created.id, title: 'Renamed', origin: 'generated', author: 'model', createdAt: 100, updatedAt: 500 });
    expect(db.get(created.id)).toEqual(updated);
  });

  it('FLOW-FOLDER folder round-trips', () => {
    const db = open();
    const created = db.create('acme', 'web', draft({ folder: '  Billing  ' }), { origin: 'custom', author: 'a', now: 1 });
    expect(created.folder).toBe('Billing');
    expect(db.get(created.id)?.folder).toBe('Billing');
    expect(db.list('acme', 'web')[0].folder).toBe('Billing');
  });

  it('FLOW-FOLDER update without folder clears it', () => {
    const db = open();
    const created = db.create('acme', 'web', draft({ folder: 'Billing' }), { origin: 'custom', author: 'a', now: 1 });
    const updated = db.update(created.id, draft(), 2);
    expect(updated?.folder).toBeUndefined();
    expect(db.get(created.id)?.folder).toBeUndefined();
  });

  it('returns undefined when updating an unknown journey', () => {
    expect(open().update('missing', draft(), 1)).toBeUndefined();
  });

  it('keeps the stored draft when an update is invalid', () => {
    const db = open();
    const created = db.create('acme', 'web', draft(), { origin: 'custom', author: 'a', now: 1 });
    expect(codeOf(() => db.update(created.id, draft({ title: '' }), 2))).toBe('invalid_draft');
    expect(db.get(created.id)).toEqual(created);
  });

  it('deletes a journey once and keeps its past results readable', () => {
    const db = open();
    const journey = db.create('acme', 'web', draft(), { origin: 'custom', author: 'a', now: 1 });
    db.saveResult('run-1', 'acme', 'web', 7, result(journey.id), 10);
    expect(db.delete(journey.id)).toBe(true);
    expect(db.delete(journey.id)).toBe(false);
    expect(db.get(journey.id)).toBeUndefined();
    expect(db.list('acme', 'web')).toEqual([]);
    expect(db.history(journey.id).map((entry) => entry.runId)).toEqual(['run-1']);
  });

  it('survives closing and reopening the file', () => {
    const path = join(dir, 'reopen.sqlite');
    store = openJourneyStore(path);
    const journey = store.create('acme', 'web', draft(), { origin: 'custom', author: 'a', now: 1 });
    store.close();
    store = openJourneyStore(path);
    expect(store.get(journey.id)).toEqual(journey);
  });
});

describe('JourneyStore proposals', () => {
  it('stores proposals as pending and lists them for the repository', () => {
    const db = open();
    db.saveProposals('Acme', 'Web', 7, 'abc123', [draft({ title: 'A' }), draft({ title: 'B' })], 2000);
    const proposals = db.listProposals('acme', 'web');
    expect(proposals.map((proposal) => proposal.draft.title).sort()).toEqual(['A', 'B']);
    expect(proposals[0]).toMatchObject({ owner: 'Acme', repo: 'Web', prNumber: 7, head: 'abc123', seenAt: 2000 });
    expect(proposals[0].contentHash).toBe(journeyHash(proposals[0].draft));
    expect(db.listProposals('acme', 'api')).toEqual([]);
  });

  it('stores the same content once per repository', () => {
    const db = open();
    db.saveProposals('acme', 'web', 7, 'abc', [draft({ title: 'A' }), draft({ title: '  A  ' })], 1);
    db.saveProposals('acme', 'web', 8, 'def', [draft({ title: 'A' })], 2);
    expect(db.listProposals('acme', 'web')).toHaveLength(1);
  });

  it('stores nothing when any draft is invalid', () => {
    const db = open();
    expect(codeOf(() => db.saveProposals('acme', 'web', 7, 'abc', [draft({ title: 'A' }), draft({ title: '' })], 1))).toBe('invalid_draft');
    expect(db.listProposals('acme', 'web')).toEqual([]);
  });

  it('does not propose content that a journey already has', () => {
    const db = open();
    db.create('acme', 'web', draft({ title: 'A' }), { origin: 'custom', author: 'a', now: 1 });
    db.saveProposals('acme', 'web', 7, 'abc', [draft({ title: 'A' })], 2);
    expect(db.listProposals('acme', 'web')).toEqual([]);
  });

  it('does not bring back a dismissed proposal', () => {
    const db = open();
    db.saveProposals('acme', 'web', 7, 'abc', [draft({ title: 'A' })], 1);
    const [proposal] = db.listProposals('acme', 'web');
    expect(db.dismissProposal(proposal.id)).toBe(true);
    expect(db.dismissProposal(proposal.id)).toBe(false);
    expect(db.dismissProposal('missing')).toBe(false);
    db.saveProposals('acme', 'web', 8, 'def', [draft({ title: 'A' })], 2);
    expect(db.listProposals('acme', 'web')).toEqual([]);
  });

  it('approves a proposal into a generated journey and removes it from the pending list', () => {
    const db = open();
    db.saveProposals('acme', 'web', 7, 'abc', [draft({ title: 'A' })], 1);
    const [proposal] = db.listProposals('acme', 'web');
    const journey = db.approveProposal(proposal.id, 'saadiq', 3000);
    expect(journey).toMatchObject({ owner: 'acme', repo: 'web', origin: 'generated', author: 'saadiq', createdAt: 3000, title: 'A' });
    expect(db.get(journey!.id)).toEqual(journey);
    expect(db.listProposals('acme', 'web')).toEqual([]);
    expect(db.approveProposal(proposal.id, 'saadiq', 4000)).toBeUndefined();
    expect(db.dismissProposal(proposal.id)).toBe(false);
  });

  it('does not approve a dismissed or unknown proposal', () => {
    const db = open();
    db.saveProposals('acme', 'web', 7, 'abc', [draft({ title: 'A' })], 1);
    const [proposal] = db.listProposals('acme', 'web');
    db.dismissProposal(proposal.id);
    expect(db.approveProposal(proposal.id, 'saadiq', 2)).toBeUndefined();
    expect(db.approveProposal('missing', 'saadiq', 2)).toBeUndefined();
    expect(db.list('acme', 'web')).toEqual([]);
  });
});

describe('JourneyStore history', () => {
  it('returns results newest first and honours the limit', () => {
    const db = open();
    const journey = db.create('acme', 'web', draft(), { origin: 'custom', author: 'a', now: 1 });
    db.saveResult('run-1', 'acme', 'web', 7, result(journey.id, 'failed'), 100);
    db.saveResult('run-2', 'acme', 'web', 8, result(journey.id, 'passed'), 200);
    const history = db.history(journey.id);
    expect(history).toEqual([
      { runId: 'run-2', prNumber: 8, finishedAt: 200, result: result(journey.id, 'passed') },
      { runId: 'run-1', prNumber: 7, finishedAt: 100, result: result(journey.id, 'failed') },
    ]);
    expect(db.history(journey.id, 1).map((entry) => entry.runId)).toEqual(['run-2']);
    expect(db.history('other')).toEqual([]);
  });

  it('refuses a limit that is not a positive integer', () => {
    const db = open();
    expect(codeOf(() => db.history('any', 0))).toBe('invalid_limit');
    expect(codeOf(() => db.history('any', 1.5))).toBe('invalid_limit');
  });

  it('keeps the latest run and 50 earlier ones, pruning older rows on save', () => {
    const db = open();
    const journey = db.create('acme', 'web', draft(), { origin: 'custom', author: 'a', now: 1 });
    for (let i = 1; i <= 60; i += 1) {
      db.saveResult(`run-${i}`, 'acme', 'web', i, result(journey.id), i);
    }
    const history = db.history(journey.id);
    expect(history).toHaveLength(51);
    expect(history[0].runId).toBe('run-60');
    expect(history[50].runId).toBe('run-10');
    expect(db.history(journey.id, 100)).toHaveLength(51);
  });
});

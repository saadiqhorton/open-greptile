import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRule, view } from './rules.ts';
import { findStoredRule, listStoredRules, saveRule, type RuleEvidence, type StoredRule } from './rules-store.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

beforeEach(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-rule-evidence-'));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('custom rule evidence', () => {
  it('RULE-19 a new rule has an empty evidence list in its view', () => {
    const rule = createRule({ body: 'Prefer early returns.' }, []);
    expect(view(rule, [rule]).evidence).toEqual([]);
    expect(findStoredRule(rule.id)?.evidence).toEqual([]);
  });

  it('RULE-19 a stored rule returns its evidence list through the view that get_custom_rule uses', () => {
    const evidence: RuleEvidence[] = [
      { kind: 'finding', url: 'https://github.com/acme/app/pull/7#discussion_r1', recordedAt: '2026-12-01T00:00:00.000Z' },
      { kind: 'feedback', url: null, recordedAt: '2026-12-02T00:00:00.000Z' },
    ];
    const rule: StoredRule = {
      id: '6f1c2a4e-3b8d-4c7e-9a1f-0d2b3c4e5f60',
      type: 'CUSTOM_INSTRUCTION',
      body: 'Name booleans as questions.',
      status: 'ACTIVE',
      scopes: {},
      namespaceId: null,
      parentId: null,
      evidence,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    saveRule(rule);
    const stored = findStoredRule(rule.id);
    expect(stored && view(stored, listStoredRules()).evidence).toEqual(evidence);
  });

  it('RULE-19 a record written before the evidence field reads as an empty list', () => {
    writeFileSync(join(state.dataDir, 'custom-rules.json'), JSON.stringify({
      version: 1,
      rules: [{
        id: '0b9e7c1d-2f3a-4b5c-8d6e-7f8a9b0c1d2e',
        type: 'CUSTOM_INSTRUCTION',
        body: 'Keep handlers small.',
        status: 'ACTIVE',
        scopes: {},
        namespaceId: null,
        parentId: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      }],
      updatedAt: '2026-11-01T00:00:00.000Z',
    }), { mode: 0o600 });
    const [rule] = listStoredRules();
    expect(rule?.evidence).toEqual([]);
    expect(rule && view(rule, [rule]).evidence).toEqual([]);
  });
});

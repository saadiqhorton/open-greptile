import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeStore } from '../store.ts';
import { ApiProblem } from './problem.ts';
import { applyReviewSettingsPatch, readReviewSettings, reviewSettingsView, type ReviewSettingsTarget } from './review-settings.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const target: ReviewSettingsTarget = { kind: 'REPOSITORY', repositoryId: '5151', owner: 'tidewater', repo: 'ledger' };

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-review-tier-keys-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  applyReviewSettingsPatch(target, { defaultTier: null, autoMaxTier: null, tierRules: null });
});

/** The problem a call throws; fails the test when the call does not throw. */
function problemOf(run: () => unknown): ApiProblem {
  try {
    run();
  } catch (caught) {
    if (caught instanceof ApiProblem) return caught;
    throw caught;
  }
  throw new Error('expected the call to throw an ApiProblem');
}

const labelRule = (tier: 'BASE' | 'PLUS' | 'APEX' | 'AUTO') => ({
  conditions: [{ type: 'label', includes: ['needs-deep-review'] }],
  tier,
});

describe('review settings autoMaxTier', () => {
  it('TIER-13 autoMaxTier PLUS is stored and read back', () => {
    applyReviewSettingsPatch(target, { autoMaxTier: 'PLUS' });
    expect(readReviewSettings(target).own.autoMaxTier).toBe('PLUS');
    const view = reviewSettingsView(target, readReviewSettings(target).effective);
    expect(view.settings).toMatchObject({ autoMaxTier: 'PLUS' });
  });

  it('TIER-13 autoMaxTier APEX is stored and read back', () => {
    applyReviewSettingsPatch(target, { autoMaxTier: 'APEX' });
    const view = reviewSettingsView(target, readReviewSettings(target).effective);
    expect(view.settings).toMatchObject({ autoMaxTier: 'APEX' });
  });

  it('TIER-13 autoMaxTier null clears the stored cap', () => {
    applyReviewSettingsPatch(target, { autoMaxTier: 'APEX' });
    applyReviewSettingsPatch(target, { autoMaxTier: null });
    expect(readReviewSettings(target).own.autoMaxTier).toBeUndefined();
  });

  it('TIER-13 autoMaxTier refuses BASE with bad_request', () => {
    const problem = problemOf(() => applyReviewSettingsPatch(target, { autoMaxTier: 'BASE' }));
    expect(problem.type).toBe('bad_request');
    expect(problem.detail).toContain('autoMaxTier');
    expect(readReviewSettings(target).own.autoMaxTier).toBeUndefined();
  });

  it('TIER-13 autoMaxTier refuses AUTO and other values with bad_request', () => {
    for (const value of ['AUTO', 'NONE', 'ULTRA']) {
      const problem = problemOf(() => applyReviewSettingsPatch(target, { autoMaxTier: value }));
      expect(problem.type).toBe('bad_request');
      expect(problem.detail).toContain('autoMaxTier');
    }
    expect(readReviewSettings(target).own.autoMaxTier).toBeUndefined();
  });

  it('TIER-13 autoMaxTier is refused while defaultTier is a fixed tier and stores nothing', () => {
    applyReviewSettingsPatch(target, { defaultTier: 'PLUS' });
    const problem = problemOf(() => applyReviewSettingsPatch(target, { autoMaxTier: 'APEX' }));
    expect(problem.type).toBe('bad_request');
    expect(problem.detail).toContain('autoMaxTier');
    expect(readReviewSettings(target).own.autoMaxTier).toBeUndefined();
  });

  it('TIER-13 autoMaxTier is accepted with defaultTier AUTO, and in the same patch that sets AUTO', () => {
    applyReviewSettingsPatch(target, { defaultTier: 'AUTO', autoMaxTier: 'PLUS' });
    expect(readReviewSettings(target).own).toMatchObject({ effort: 'AUTO', autoMaxTier: 'PLUS' });
  });
});

describe('review settings tierRules', () => {
  it('TIER-17 a valid tierRules list round-trips through the API view', () => {
    const rules = [labelRule('APEX'), { conditions: [{ type: 'filesChanged', moreThan: 40 }], tier: 'AUTO' }];
    applyReviewSettingsPatch(target, { tierRules: rules });
    expect(readReviewSettings(target).own.tierRules).toEqual(rules);
    const view = reviewSettingsView(target, readReviewSettings(target).effective);
    expect(view.settings).toMatchObject({ tierRules: rules });
  });

  it('TIER-17 a rule with no conditions is refused with bad_request', () => {
    const problem = problemOf(() => applyReviewSettingsPatch(target, { tierRules: [{ conditions: [], tier: 'PLUS' }] }));
    expect(problem.type).toBe('bad_request');
    expect(problem.detail).toContain('tierRules');
    expect(readReviewSettings(target).own.tierRules).toBeUndefined();
  });

  it('TIER-17 more than 200 rules is refused with bad_request', () => {
    const tooMany = Array.from({ length: 201 }, () => labelRule('PLUS'));
    const problem = problemOf(() => applyReviewSettingsPatch(target, { tierRules: tooMany }));
    expect(problem.type).toBe('bad_request');
    expect(problem.detail).toContain('tierRules');
    expect(readReviewSettings(target).own.tierRules).toBeUndefined();
  });

  it('TIER-17 exactly 200 rules is accepted', () => {
    const atLimit = Array.from({ length: 200 }, () => labelRule('PLUS'));
    applyReviewSettingsPatch(target, { tierRules: atLimit });
    expect(readReviewSettings(target).own.tierRules).toHaveLength(200);
  });

  it('TIER-17 tierRules null clears the saved rules', () => {
    applyReviewSettingsPatch(target, { tierRules: [labelRule('BASE')] });
    applyReviewSettingsPatch(target, { tierRules: null });
    expect(readReviewSettings(target).own.tierRules).toBeUndefined();
  });
});

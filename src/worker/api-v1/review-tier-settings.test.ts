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

const target: ReviewSettingsTarget = { kind: 'REPOSITORY', repositoryId: '4242', owner: 'acme', repo: 'web' };

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-review-tier-settings-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  applyReviewSettingsPatch(target, { defaultTier: null });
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

describe('review settings defaultTier', () => {
  it('TIER-10 defaultTier PLUS is stored as effort and read back as defaultTier', () => {
    applyReviewSettingsPatch(target, { defaultTier: 'PLUS' });
    expect(readReviewSettings(target).own.effort).toBe('PLUS');
    const view = reviewSettingsView(target, readReviewSettings(target).effective);
    expect(view.settings).toMatchObject({ defaultTier: 'PLUS' });
  });

  it('TIER-10 defaultTier null clears the stored tier', () => {
    applyReviewSettingsPatch(target, { defaultTier: 'APEX' });
    applyReviewSettingsPatch(target, { defaultTier: null });
    expect(readReviewSettings(target).own.effort).toBeUndefined();
  });

  it('TIER-10 defaultTier refuses a value outside BASE PLUS APEX AUTO NONE and null', () => {
    const problem = problemOf(() => applyReviewSettingsPatch(target, { defaultTier: 'ULTRA' }));
    expect(problem.type).toBe('bad_request');
    expect(problem.detail).toContain('defaultTier');
  });

  it('TIER-10 a raw effort key is refused as an unknown field', () => {
    const problem = problemOf(() => applyReviewSettingsPatch(target, { effort: 'PLUS' }));
    expect(problem.type).toBe('unknown_field');
    expect(problem.detail).toContain('defaultTier');
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { V1Repository } from '../api-v1/routes.ts';
import { initializeStore, organizationReviewSettings, saveOrganizationReviewSettings, saveSettings } from '../store.ts';
import { settingsTools } from './settings.ts';
import { McpToolError, type McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const repositories: V1Repository[] = [{ owner: 'harbor', repo: 'tide' }];
const deps: McpDeps = {
  repositories: async () => repositories,
  jobs: async () => [],
};

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-settings-tier-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  saveOrganizationReviewSettings(undefined);
  saveSettings({ owner: 'harbor', repo: 'tide' });
});

/** Calls a tool the way the MCP server does: parse the input shape (applying defaults), then run the handler. */
async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = settingsTools(deps).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  const parsed = z.object(tool.input).parse(args);
  return tool.handler(parsed);
}

async function failure(name: string, args: Record<string, unknown> = {}) {
  try {
    await call(name, args);
  } catch (error) {
    return error;
  }
  throw new Error(`${name} did not fail`);
}

const labelRule = (tier: 'BASE' | 'PLUS' | 'APEX' | 'AUTO') => ({
  conditions: [{ type: 'label', includes: ['deep-review'] }],
  tier,
});

describe('review settings tier tools (MCP)', () => {
  it('TIER-9 update_review_settings stores defaultTier PLUS and get_review_settings reads it back', async () => {
    const updated = await call('update_review_settings', { patch: { defaultTier: 'PLUS' } });
    expect(updated).toEqual({ level: 'ORGANIZATION', settings: { defaultTier: 'PLUS' } });
    expect(await call('get_review_settings')).toEqual({ level: 'ORGANIZATION', settings: { defaultTier: 'PLUS' } });
    expect(organizationReviewSettings()).toEqual({ effort: 'PLUS' });
  });

  it('TIER-9 update_review_settings accepts BASE, PLUS, APEX, AUTO and NONE as defaultTier', async () => {
    for (const tier of ['BASE', 'PLUS', 'APEX', 'AUTO', 'NONE']) {
      await call('update_review_settings', { patch: { defaultTier: tier } });
      expect(await call('get_review_settings')).toEqual({ level: 'ORGANIZATION', settings: { defaultTier: tier } });
    }
  });

  it('TIER-9 update_review_settings refuses an invalid defaultTier as an error result and stores nothing', async () => {
    const error = await failure('update_review_settings', { patch: { defaultTier: 'ULTRA' } });
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).message).toContain('defaultTier');
    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('TIER-9 update_review_settings with defaultTier null clears the tier', async () => {
    await call('update_review_settings', { patch: { defaultTier: 'APEX' } });
    await call('update_review_settings', { patch: { defaultTier: null } });
    expect(await call('get_review_settings')).toEqual({ level: 'ORGANIZATION', settings: {} });
  });

  it('TIER-14 update_review_settings stores autoMaxTier PLUS and APEX and get_review_settings reads them back', async () => {
    await call('update_review_settings', { patch: { autoMaxTier: 'PLUS' } });
    expect(await call('get_review_settings')).toEqual({ level: 'ORGANIZATION', settings: { autoMaxTier: 'PLUS' } });
    await call('update_review_settings', { patch: { autoMaxTier: 'APEX' } });
    expect(await call('get_review_settings')).toEqual({ level: 'ORGANIZATION', settings: { autoMaxTier: 'APEX' } });
  });

  it('TIER-14 update_review_settings with autoMaxTier null clears the cap', async () => {
    await call('update_review_settings', { patch: { autoMaxTier: 'APEX' } });
    await call('update_review_settings', { patch: { autoMaxTier: null } });
    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('TIER-14 update_review_settings refuses autoMaxTier BASE as an error result and stores nothing', async () => {
    const error = await failure('update_review_settings', { patch: { autoMaxTier: 'BASE' } });
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).message).toContain('autoMaxTier');
    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('TIER-18 update_review_settings stores tierRules and get_review_settings reads them back', async () => {
    const rules = [labelRule('APEX'), { conditions: [{ type: 'targetBranch', includes: ['release/*'] }], tier: 'PLUS' }];
    await call('update_review_settings', { patch: { tierRules: rules } });
    expect(await call('get_review_settings')).toEqual({ level: 'ORGANIZATION', settings: { tierRules: rules } });
  });

  it('TIER-18 update_review_settings refuses a rule with no conditions as an error result', async () => {
    const error = await failure('update_review_settings', { patch: { tierRules: [{ conditions: [], tier: 'PLUS' }] } });
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).message).toContain('tierRules');
    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('TIER-18 update_review_settings refuses more than 200 tierRules and stores nothing', async () => {
    const tooMany = Array.from({ length: 201 }, () => labelRule('PLUS'));
    const error = await failure('update_review_settings', { patch: { tierRules: tooMany } });
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).message).toContain('tierRules');
    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('TIER-18 update_review_settings with tierRules null clears the rules', async () => {
    await call('update_review_settings', { patch: { tierRules: [labelRule('BASE')] } });
    await call('update_review_settings', { patch: { tierRules: null } });
    expect(organizationReviewSettings()).toBeUndefined();
  });
});

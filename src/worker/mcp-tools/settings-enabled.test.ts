import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { repositoryIdFor, type V1Repository } from '../api-v1/routes.ts';
import { initializeStore, organizationReviewSettings, saveOrganizationReviewSettings, saveSettings, settingsFor } from '../store.ts';
import { settingsTools } from './settings.ts';
import { McpToolError, type McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const repositories: V1Repository[] = [{ owner: 'acme', repo: 'web' }];
const repoId = repositoryIdFor(repositories[0]);
const deps: McpDeps = {
  repositories: async () => repositories,
  jobs: async () => [],
};

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-settings-enabled-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  saveOrganizationReviewSettings(undefined);
  saveSettings({ owner: 'acme', repo: 'web' });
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

describe('review settings enabled switch', () => {
  it('SET-3 update_review_settings changes only enabled for a repositoryId', async () => {
    const result = await call('update_review_settings', { repositoryId: repoId, patch: { enabled: false } });
    expect(result).toEqual({
      level: 'REPOSITORY',
      repositoryId: repoId,
      fullName: 'acme/web',
      reviewDrafts: false,
      settings: { enabled: false, autoReview: ['open', 'push', 'rebase'] },
    });
    expect(settingsFor('acme', 'web').review).toEqual({ enabled: false });
  });

  it('SET-3 update_review_settings rejects other fields for a repositoryId and stores nothing', async () => {
    const error = await failure('update_review_settings', { repositoryId: repoId, patch: { enabled: false, strictness: 1 } });
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).message).toBe('Repository-level updates can only change enabled.');
    expect(settingsFor('acme', 'web').review).toBeUndefined();
  });

  it('SET-3 update_review_settings rejects enabled: null and stores nothing', async () => {
    saveOrganizationReviewSettings({ enabled: false });
    const error = await failure('update_review_settings', { patch: { enabled: null } });
    expect(error).toBeInstanceOf(McpToolError);
    expect(organizationReviewSettings()).toEqual({ enabled: false });
  });

  it('SET-3 update_review_settings rejects enabled: null for a repositoryId and keeps the repository layer', async () => {
    saveSettings({ owner: 'acme', repo: 'web', review: { enabled: false } });
    const error = await failure('update_review_settings', { repositoryId: repoId, patch: { enabled: null } });
    expect(error).toBeInstanceOf(McpToolError);
    expect(settingsFor('acme', 'web').review).toEqual({ enabled: false });
  });

  it('TRIG-30 update_review_settings refuses to turn a disabled repository on', async () => {
    saveSettings({ owner: 'acme', repo: 'web', review: { enabled: false } });
    const error = await failure('update_review_settings', { repositoryId: repoId, patch: { enabled: true } });
    expect(error).toBeInstanceOf(McpToolError);
    expect(settingsFor('acme', 'web').review).toEqual({ enabled: false });
  });

  it('TRIG-30 update_review_settings refuses to turn on a repository disabled only by organization defaults', async () => {
    saveOrganizationReviewSettings({ enabled: false });
    const error = await failure('update_review_settings', { repositoryId: repoId, patch: { enabled: true } });
    expect(error).toBeInstanceOf(McpToolError);
    expect(settingsFor('acme', 'web').review).toBeUndefined();
    expect(organizationReviewSettings()).toEqual({ enabled: false });
  });

  it('TRIG-30 update_review_settings still turns organization defaults on', async () => {
    saveOrganizationReviewSettings({ enabled: false });
    const result = await call('update_review_settings', { patch: { enabled: true } });
    expect(result).toEqual({ level: 'ORGANIZATION', settings: { enabled: true } });
    expect(organizationReviewSettings()).toEqual({ enabled: true });
  });
});

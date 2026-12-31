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
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-settings-'));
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

describe('review settings tools', () => {
  it('MCP-58 get_review_settings returns organization settings when no repositoryId is given', async () => {
    saveOrganizationReviewSettings({ strictness: 2 });
    expect(await call('get_review_settings')).toEqual({ level: 'ORGANIZATION', settings: { strictness: 2 } });
  });

  it('MCP-58 get_review_settings resolves a repository over organization defaults', async () => {
    saveOrganizationReviewSettings({ strictness: 2, reviewDrafts: true });
    saveSettings({ owner: 'acme', repo: 'web', review: { strictness: 3 } });
    expect(await call('get_review_settings', { repositoryId: repoId })).toEqual({
      level: 'REPOSITORY',
      repositoryId: repoId,
      fullName: 'acme/web',
      reviewDrafts: true,
      settings: { strictness: 3, reviewDrafts: true, autoReview: ['open', 'push', 'rebase'] },
    });
  });

  it('MCP-58 get_review_settings fails with not_found for an unknown repositoryId', async () => {
    const error = await failure('get_review_settings', { repositoryId: 'missing' });
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).message).toBe('No repository has this id.');
  });

  it('MCP-59 update_review_settings merges organization settings and null clears a field', async () => {
    saveOrganizationReviewSettings({ strictness: 2, instructions: 'Be brief.' });
    const result = await call('update_review_settings', { patch: { strictness: 1, instructions: null } });
    expect(result).toEqual({ level: 'ORGANIZATION', settings: { strictness: 1 } });
    expect(organizationReviewSettings()).toEqual({ strictness: 1 });
  });

  it('MCP-59 update_review_settings merges nested objects recursively', async () => {
    await call('update_review_settings', { patch: { filters: { labels: ['bug'] } } });
    await call('update_review_settings', { patch: { filters: { authors: ['bot'] } } });
    expect(organizationReviewSettings()).toEqual({ filters: { labels: ['bug'], authors: ['bot'] } });
  });

  it('MCP-59 update_review_settings rejects unknown keys and stores nothing', async () => {
    const top = await failure('update_review_settings', { patch: { bogus: 1 } });
    expect(top).toBeInstanceOf(McpToolError);
    expect((top as McpToolError).message).toContain('bogus');

    const nested = await failure('update_review_settings', { patch: { filters: { bogus: 1 } } });
    expect((nested as McpToolError).message).toContain('filters.bogus');

    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('MCP-59 update_review_settings rejects invalid values and stores nothing', async () => {
    const error = await failure('update_review_settings', { patch: { strictness: 9 } });
    expect(error).toBeInstanceOf(McpToolError);
    expect(organizationReviewSettings()).toBeUndefined();
  });

  it('MCP-59 update_review_settings rejects an empty patch', async () => {
    const error = await failure('update_review_settings', { patch: {} });
    expect((error as McpToolError).message).toBe('An update must set at least one field.');
  });

  it('MCP-59 update_review_settings refuses repositoryId because repositories have no enabled setting', async () => {
    const error = await failure('update_review_settings', { repositoryId: repoId, patch: { reviewDrafts: true } });
    expect(error).toBeInstanceOf(McpToolError);
    expect(settingsFor('acme', 'web').review).toBeUndefined();
    expect(organizationReviewSettings()).toBeUndefined();
  });
});

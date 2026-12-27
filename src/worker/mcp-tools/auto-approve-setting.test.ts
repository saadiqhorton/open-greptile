import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { V1Repository } from '../api-v1/routes.ts';
import { initializeStore, saveOrganizationReviewSettings, saveSettings } from '../store.ts';
import { settingsTools } from './settings.ts';
import type { McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const repositories: V1Repository[] = [{ owner: 'acme', repo: 'web' }];
const deps: McpDeps = {
  repositories: async () => repositories,
  jobs: async () => [],
};

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-appr-32-'));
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

describe('APPR-32 MCP autoApprove review setting', () => {
  it('APPR-32 update_review_settings writes autoApprove and get_review_settings returns it', async () => {
    const updated = await call('update_review_settings', { patch: { autoApprove: { enabled: true } } });
    expect(updated).toEqual(expect.objectContaining({
      level: 'ORGANIZATION',
      settings: expect.objectContaining({ autoApprove: { enabled: true } }),
    }));
    expect(await call('get_review_settings')).toEqual(expect.objectContaining({
      settings: expect.objectContaining({ autoApprove: { enabled: true } }),
    }));
  });
});

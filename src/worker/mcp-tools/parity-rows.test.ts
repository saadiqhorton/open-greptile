import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { initializeStore, organizationReviewSettings } from '../store.ts';
import { catalogTools } from './catalog.ts';
import { settingsTools } from './settings.ts';
import { inputSchemaOf, McpToolError, type McpDeps, type McpTool } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const deps: McpDeps = {
  repositories: async () => [{ owner: 'acme', repo: 'web' }],
  jobs: async () => [],
};

function toolNamed(tools: McpTool[], name: string): McpTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-rows-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

describe('MCP-54 list_repositories input', () => {
  const listTool = () => toolNamed(catalogTools(deps), 'list_repositories');

  it('MCP-54 list_repositories rejects offset as the server parses input', () => {
    const tool = listTool();
    const parsed = inputSchemaOf(tool).safeParse({ offset: 0 });
    expect(parsed.success).toBe(false);
  });

  it('MCP-54 list_repositories accepts limit page and nameContains as the server parses input', () => {
    const tool = listTool();
    const parsed = inputSchemaOf(tool).safeParse({ limit: 100, page: 0, nameContains: 'web' });
    expect(parsed.success).toBe(true);
  });

  it('MCP-54 list_repositories rejects a limit above 100', () => {
    const tool = listTool();
    expect(inputSchemaOf(tool).safeParse({ limit: 101 }).success).toBe(false);
  });
});

describe('MCP-59 update_review_settings enabled handling', () => {
  it('MCP-59 update_review_settings rejects enabled null at organization level and stores nothing', async () => {
    const tool = toolNamed(settingsTools(deps), 'update_review_settings');
    const error = await tool.handler({ patch: { enabled: null } }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).code).toBe('bad_request');
    expect(organizationReviewSettings()).toBeUndefined();
  });
});

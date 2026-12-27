import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { deleteStoredRule, listStoredRules, saveRule, type StoredRule } from '../api-v1/rules-store.ts';
import { initializeStore } from '../store.ts';
import { catalogTools } from './catalog.ts';
import type { McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const deps: McpDeps = {
  repositories: async () => [],
  jobs: async () => [],
};

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-rules-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = catalogTools(deps).find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool.handler(z.object(tool.input).parse(args));
}

function seedRule(overrides: Partial<StoredRule> & { id: string }): void {
  const now = new Date().toISOString();
  saveRule({
    type: 'CUSTOM_INSTRUCTION',
    body: 'Prefer early returns.',
    status: 'ACTIVE',
    scopes: {},
    namespaceId: null,
    parentId: null,
    openGreptileGenerated: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

function clearRules() {
  for (const rule of listStoredRules()) deleteStoredRule(rule.id);
}

function ids(page: unknown): string[] {
  const parsed = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(page);
  return parsed.items.map((item) => item.id).sort();
}

describe('MCP-40 list_custom_rules filters', () => {
  it('MCP-40 list_custom_rules filters by explicit status IGNORED', async () => {
    clearRules();
    seedRule({ id: 'st-active' });
    seedRule({ id: 'st-ignored', status: 'IGNORED' });
    expect(ids(await call('list_custom_rules', { status: 'IGNORED' }))).toEqual(['st-ignored']);
  });

  it('MCP-40 list_custom_rules filters by type', async () => {
    clearRules();
    seedRule({ id: 'ty-custom' });
    seedRule({ id: 'ty-pattern', type: 'PATTERN', body: 'pattern root' });
    expect(ids(await call('list_custom_rules', { type: 'PATTERN' }))).toEqual(['ty-pattern']);
  });

  it('MCP-40 list_custom_rules returns nothing for openGreptileGenerated true', async () => {
    clearRules();
    seedRule({ id: 'og-1' });
    expect(await call('list_custom_rules', { openGreptileGenerated: true })).toMatchObject({ items: [] });
    expect(ids(await call('list_custom_rules', { openGreptileGenerated: false }))).toEqual(['og-1']);
  });

  it('MCP-40 list_custom_rules filters by namespaceId', async () => {
    clearRules();
    seedRule({ id: 'ns-team', namespaceId: 'team-a' });
    seedRule({ id: 'ns-org' });
    expect(ids(await call('list_custom_rules', { namespaceId: 'team-a' }))).toEqual(['ns-team']);
  });

  it('MCP-40 list_custom_rules filters children by parentId', async () => {
    clearRules();
    seedRule({ id: 'pid-parent', type: 'PATTERN', body: 'pattern root' });
    seedRule({ id: 'pid-child', parentId: 'pid-parent' });
    seedRule({ id: 'pid-other' });
    expect(ids(await call('list_custom_rules', { parentId: 'pid-parent' }))).toEqual(['pid-child']);
  });

  it('MCP-40 list_custom_rules search is case-insensitive over the body', async () => {
    clearRules();
    seedRule({ id: 'cs-1', body: 'Use ZOD for input.' });
    seedRule({ id: 'cs-2', body: 'Use named exports.' });
    expect(ids(await call('list_custom_rules', { search: 'zod' }))).toEqual(['cs-1']);
  });
});

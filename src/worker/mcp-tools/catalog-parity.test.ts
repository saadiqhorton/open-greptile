import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { activeRulesFor } from '../api-v1/rules.ts';
import { deleteStoredRule, findStoredRule, listStoredRules, saveRule, type StoredRule } from '../api-v1/rules-store.ts';
import { initializeStore } from '../store.ts';
import { catalogTools } from './catalog.ts';
import { McpToolError, type McpDeps } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

const deps: McpDeps = {
  repositories: async () => [],
  jobs: async () => [],
};

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-rule-parity-'));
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

async function failure(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
  try {
    await call(name, args);
  } catch (error) {
    return error;
  }
  throw new Error(`${name} did not fail`);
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

describe('RULE-24 create_custom_rule scopeRequest', () => {
  it('RULE-24 scopeRequest everywhere stores scopes as the empty object', async () => {
    clearRules();
    const rule = await call('create_custom_rule', { body: 'Everywhere rule', scopeRequest: 'everywhere' }) as { id: string };
    expect(findStoredRule(rule.id)?.scopes).toEqual({});
  });

  it('RULE-24 scopeRequest TypeScript files stores the **/*.ts filepath condition', async () => {
    clearRules();
    const rule = await call('create_custom_rule', { body: 'TypeScript rule', scopeRequest: 'TypeScript files' }) as { id: string };
    expect(findStoredRule(rule.id)?.scopes).toEqual({ AND: [{ field: 'filepath', operator: 'MATCHES', value: '**/*.ts' }] });
  });

  it('RULE-24 scopeRequest api folder stores the **/api/** filepath condition', async () => {
    clearRules();
    const rule = await call('create_custom_rule', { body: 'API rule', scopeRequest: 'api folder' }) as { id: string };
    expect(findStoredRule(rule.id)?.scopes).toEqual({ AND: [{ field: 'filepath', operator: 'MATCHES', value: '**/api/**' }] });
  });

  it('RULE-24 scopeRequest owner/repo stores a repository condition for that repo', async () => {
    clearRules();
    const rule = await call('create_custom_rule', { body: 'Repo rule', scopeRequest: 'acme/web' }) as { id: string };
    expect(findStoredRule(rule.id)?.scopes).toEqual({ AND: [{ field: 'repository', operator: 'MATCHES', value: 'acme/web' }] });
  });

  it('RULE-24 scopeRequest TypeScript files applies to TypeScript paths only', async () => {
    clearRules();
    await call('create_custom_rule', { body: 'TypeScript rule', scopeRequest: 'TypeScript files' });
    expect(activeRulesFor('acme', 'web', 'src/lib/a.ts').map((rule) => rule.body)).toEqual(['TypeScript rule']);
    expect(activeRulesFor('acme', 'web', 'src/lib/a.md')).toEqual([]);
  });

  it('RULE-24 scopeRequest api folder applies to api paths only', async () => {
    clearRules();
    await call('create_custom_rule', { body: 'API rule', scopeRequest: 'api folder' });
    expect(activeRulesFor('acme', 'web', 'src/api/users.ts').map((rule) => rule.body)).toEqual(['API rule']);
    expect(activeRulesFor('acme', 'web', 'src/lib/users.ts')).toEqual([]);
  });

  it('RULE-24 an unrecognized scopeRequest is rejected as bad_request', async () => {
    clearRules();
    const error = await failure('create_custom_rule', { body: 'Odd rule', scopeRequest: 'the whole monorepo' });
    expect(error).toBeInstanceOf(McpToolError);
    expect(error).toMatchObject({ code: 'bad_request' });
  });

  it('RULE-24 scopeRequest and scopes together are rejected as bad_request', async () => {
    clearRules();
    const error = await failure('create_custom_rule', { body: 'Both rule', scopeRequest: 'everywhere', scopes: {} });
    expect(error).toBeInstanceOf(McpToolError);
    expect(error).toMatchObject({ code: 'bad_request' });
  });
});

describe('RULE-23 MCP rule type', () => {
  it('RULE-23 create_custom_rule with type PATTERN stores a PATTERN rule', async () => {
    clearRules();
    const rule = await call('create_custom_rule', { body: 'Pattern rule', type: 'PATTERN' }) as { type: string };
    expect(rule.type).toBe('PATTERN');
  });

  it('RULE-23 update_custom_rule changes the type of a rule with no children', async () => {
    clearRules();
    const id = randomUUID();
    seedRule({ id, type: 'PATTERN', body: 'Pattern rule' });
    const updated = await call('update_custom_rule', { id, type: 'CUSTOM_INSTRUCTION' }) as { type: string };
    expect(updated.type).toBe('CUSTOM_INSTRUCTION');
  });

  it('RULE-23 update_custom_rule refuses a PATTERN rule with children becoming CUSTOM_INSTRUCTION', async () => {
    clearRules();
    const parentId = randomUUID();
    seedRule({ id: parentId, type: 'PATTERN', body: 'Pattern rule' });
    seedRule({ id: randomUUID(), parentId, body: 'Child rule' });
    const error = await failure('update_custom_rule', { id: parentId, type: 'CUSTOM_INSTRUCTION' });
    expect(error).toMatchObject({ code: 'bad_request' });
  });
});

describe('RULE-21 MCP parentId', () => {
  it('RULE-21 create_custom_rule links a child rule to a PATTERN parent', async () => {
    clearRules();
    const parentId = randomUUID();
    seedRule({ id: parentId, type: 'PATTERN', body: 'Pattern rule' });
    const child = await call('create_custom_rule', { body: 'Child rule', parentId }) as { parentId: string };
    expect(child.parentId).toBe(parentId);
    const parent = await call('get_custom_rule', { id: parentId }) as { childCount: number };
    expect(parent.childCount).toBe(1);
  });
});

describe('LEARN-15 MCP openGreptileGenerated', () => {
  it('LEARN-15 create_custom_rule returns openGreptileGenerated false', async () => {
    clearRules();
    const rule = await call('create_custom_rule', { body: 'Person rule' }) as { openGreptileGenerated: boolean };
    expect(rule.openGreptileGenerated).toBe(false);
  });

  it('LEARN-15 get_custom_rule returns openGreptileGenerated true for a learned rule', async () => {
    clearRules();
    const id = randomUUID();
    seedRule({ id, body: 'Learned rule', openGreptileGenerated: true });
    const rule = await call('get_custom_rule', { id }) as { openGreptileGenerated: boolean };
    expect(rule.openGreptileGenerated).toBe(true);
  });

  it('LEARN-15 list_custom_rules openGreptileGenerated true returns only learned rules', async () => {
    clearRules();
    const learnedId = randomUUID();
    seedRule({ id: learnedId, body: 'Learned rule', openGreptileGenerated: true });
    seedRule({ id: randomUUID(), body: 'Person rule' });
    const page = await call('list_custom_rules', { openGreptileGenerated: true });
    expect(ids(page)).toEqual([learnedId]);
  });
});

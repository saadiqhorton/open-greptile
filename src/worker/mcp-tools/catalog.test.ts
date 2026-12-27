import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { repositoryIdFor, type V1Repository } from '../api-v1/routes.ts';
import { deleteStoredRule, findStoredRule, listStoredRules, saveRule, type StoredRule } from '../api-v1/rules-store.ts';
import { initializeStore, saveOverview, setKnowledge } from '../store.ts';
import { catalogTools } from './catalog.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

const state = vi.hoisted(() => ({ dataDir: '' }));
vi.mock('../config.ts', () => ({
  get dataDir() { return state.dataDir; },
}));

let repositories: V1Repository[] = [];
const deps: McpDeps = {
  repositories: async () => repositories,
  jobs: async () => [],
};

beforeAll(() => {
  state.dataDir = mkdtempSync(join(tmpdir(), 'og-mcp-catalog-'));
  initializeStore();
});

afterAll(() => {
  rmSync(state.dataDir, { recursive: true, force: true });
});

/** Calls a tool the way the MCP server does: parse the input shape (applying defaults), then run the handler. */
async function call(name: string, args: Record<string, unknown> = {}) {
  const tool = catalogTools(deps).find((candidate) => candidate.name === name);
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

function seedRule(overrides: Partial<StoredRule> & { id: string }): StoredRule {
  const now = new Date().toISOString();
  const rule: StoredRule = {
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
  };
  saveRule(rule);
  return rule;
}

function clearRules() {
  for (const rule of listStoredRules()) {
    if (findStoredRule(rule.id)) deleteStoredRule(rule.id);
  }
}

describe('catalogTools', () => {
  it('exposes the custom rule, repository and knowledge tools', () => {
    const names = catalogTools(deps).map((tool: McpTool) => tool.name).sort();
    expect(names).toEqual([
      'create_custom_rule',
      'delete_custom_rule',
      'get_custom_rule',
      'get_repository',
      'list_custom_rules',
      'list_knowledge_base_documents',
      'list_knowledge_bases',
      'list_repositories',
      'get_knowledge_base_document',
      'search_knowledge_base',
      'update_custom_rule',
    ].sort());
  });
});

describe('MCP-16/39 create_custom_rule', () => {
  it('creates an ACTIVE organization rule by default and stores it', async () => {
    clearRules();
    const rule = await call('create_custom_rule', { body: 'Prefer early returns.' }) as { id: string; status: string; type: string; scopes: unknown; namespaceId: unknown };
    expect(rule).toMatchObject({ status: 'ACTIVE', type: 'CUSTOM_INSTRUCTION', scopes: {}, namespaceId: null });
    expect(findStoredRule(rule.id)?.body).toBe('Prefer early returns.');
  });

  it('rejects a whitespace-only body', async () => {
    const error = await failure('create_custom_rule', { body: '   ' });
    expect(error).toBeInstanceOf(z.ZodError);
  });

  it('rejects status IGNORED on create', async () => {
    const error = await failure('create_custom_rule', { body: 'x', status: 'IGNORED' });
    expect(error).toBeInstanceOf(z.ZodError);
  });

  it('refuses a create once 5,000 top-level rules exist', async () => {
    const now = new Date().toISOString();
    const rules = Array.from({ length: 5_000 }, (_, index): StoredRule => (
      { id: `cap-${index}`, type: 'CUSTOM_INSTRUCTION', body: 'Prefer early returns.', status: 'ACTIVE', scopes: {}, namespaceId: null, parentId: null, openGreptileGenerated: false, createdAt: now, updatedAt: now }
    ));
    // One write: saveRule rewrites the whole file, so seeding through it is quadratic.
    writeFileSync(join(state.dataDir, 'custom-rules.json'), JSON.stringify({ version: 1, rules }));
    const error = await failure('create_custom_rule', { body: 'one more' });
    expect(error).toBeInstanceOf(McpToolError);
    expect((error as McpToolError).message).toBe('An organization can have at most 5,000 custom rules.');
    rmSync(join(state.dataDir, 'custom-rules.json'));
  });

});

describe('MCP-17/41 get_custom_rule', () => {
  it('returns the rule by its stable id', async () => {
    clearRules();
    seedRule({ id: 'get-1', body: 'Use named exports.' });
    expect(await call('get_custom_rule', { id: 'get-1' })).toMatchObject({ id: 'get-1', body: 'Use named exports.' });
  });

  it('reports not_found for an unknown id', async () => {
    const error = await failure('get_custom_rule', { id: 'missing' });
    expect(error).toMatchObject({ code: 'not_found' });
  });
});

describe('MCP-18/40 list_custom_rules', () => {
  it('omits IGNORED rules by default and filters by search text', async () => {
    clearRules();
    seedRule({ id: 'list-active', body: 'Use Zod for input.' });
    seedRule({ id: 'list-ignored', body: 'Use Zod too.', status: 'IGNORED' });
    seedRule({ id: 'list-other', body: 'Keep functions small.' });
    const page = await call('list_custom_rules', { search: 'zod' }) as { items: Array<{ id: string }> };
    expect(page.items.map((item) => item.id)).toEqual(['list-active']);
    const all = await call('list_custom_rules', { status: ['IGNORED'] }) as { items: Array<{ id: string }> };
    expect(all.items.map((item) => item.id)).toEqual(['list-ignored']);
  });

  it('pages with pageSize and a cursor', async () => {
    clearRules();
    for (let index = 0; index < 3; index += 1) seedRule({ id: `page-${index}` });
    const first = await call('list_custom_rules', { pageSize: 2 }) as { items: unknown[]; nextCursor: string | null };
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await call('list_custom_rules', { pageSize: 2, cursor: first.nextCursor }) as { items: unknown[]; nextCursor: string | null };
    expect(second.items).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
  });

  it('rejects pageSize above 100', async () => {
    const error = await failure('list_custom_rules', { pageSize: 101 });
    expect(error).toBeInstanceOf(z.ZodError);
  });
});

describe('MCP-19/42 update_custom_rule', () => {
  it('changes only the supplied fields (merge patch)', async () => {
    clearRules();
    seedRule({ id: 'upd-1', body: 'old body', scopes: { AND: [{ field: 'filepath', operator: 'MATCHES', value: 'src' }] }, namespaceId: 'team-a' });
    await call('update_custom_rule', { id: 'upd-1', status: 'INACTIVE' });
    expect(findStoredRule('upd-1')).toMatchObject({ body: 'old body', status: 'INACTIVE', scopes: { AND: [{ field: 'filepath', operator: 'MATCHES', value: 'src' }] }, namespaceId: 'team-a' });
  });

  it('null clears scopes to {} and namespaceId to organization-wide', async () => {
    clearRules();
    seedRule({ id: 'upd-2', scopes: { AND: [{ field: 'filepath', operator: 'MATCHES', value: 'src' }] }, namespaceId: 'team-a' });
    await call('update_custom_rule', { id: 'upd-2', scopes: null, namespaceId: null });
    expect(findStoredRule('upd-2')).toMatchObject({ scopes: {}, namespaceId: null });
  });

  it('rejects SUGGESTED as an update status', async () => {
    clearRules();
    seedRule({ id: 'upd-3' });
    const error = await failure('update_custom_rule', { id: 'upd-3', status: 'SUGGESTED' });
    expect(error).toBeInstanceOf(z.ZodError);
  });

  it('requires at least one field to change', async () => {
    clearRules();
    seedRule({ id: 'upd-4' });
    const error = await failure('update_custom_rule', { id: 'upd-4' });
    expect(error).toMatchObject({ code: 'bad_request' });
  });
});

describe('MCP-20/43 delete_custom_rule', () => {
  it('permanently deletes a rule by id', async () => {
    clearRules();
    seedRule({ id: 'del-1' });
    await call('delete_custom_rule', { id: 'del-1' });
    expect(findStoredRule('del-1')).toBeUndefined();
  });

  it('deleting a PATTERN rule also deletes its children', async () => {
    clearRules();
    seedRule({ id: 'del-parent', type: 'PATTERN', body: 'pattern' });
    seedRule({ id: 'del-child', parentId: 'del-parent' });
    await call('delete_custom_rule', { id: 'del-parent' });
    expect(findStoredRule('del-child')).toBeUndefined();
  });

  it('refuses to delete a child rule directly', async () => {
    clearRules();
    seedRule({ id: 'del-p2', type: 'PATTERN' });
    seedRule({ id: 'del-c2', parentId: 'del-p2' });
    const error = await failure('delete_custom_rule', { id: 'del-c2' });
    expect(error).toMatchObject({ code: 'bad_request' });
    expect(findStoredRule('del-c2')).toBeDefined();
  });
});

describe('knowledge tools', () => {
  const owner = 'Acme';
  const repo = 'Web';

  beforeAll(() => {
    repositories = [
      { owner, repo },
      { owner: 'acme', repo: 'web' },
      { owner: 'acme', repo: 'empty' },
    ];
    setKnowledge(owner, repo, '# Notes\nUse the Stripe client.\nstripe webhooks need raw bodies.\nSecond stripe line.\nFourth stripe line.');
    saveOverview(owner, repo, 'Overview of the storefront.');
  });

  it('MCP-64 list_knowledge_bases lists repositories with knowledge', async () => {
    const page = await call('list_knowledge_bases') as { items: Array<{ namespaceId: string; repoName: string }> };
    expect(page.items).toEqual([{ namespaceId: 'Acme/Web', repoName: 'Web' }]);
  });

  it('MCP-65 list_knowledge_base_documents returns the document paths with content', async () => {
    const page = await call('list_knowledge_base_documents', { namespaceId: 'acme/web' }) as { items: Array<{ path: string }> };
    expect(page.items.map((item) => item.path)).toEqual(['notes.md', 'overview.md']);
  });

  it('MCP-12 list_knowledge_base_documents pages the document paths with limit and offset', async () => {
    const first = await call('list_knowledge_base_documents', { namespaceId: 'acme/web', limit: 1 }) as { items: Array<{ path: string }>; nextOffset: number | null };
    expect(first).toEqual({ items: [{ path: 'notes.md' }], nextOffset: 1 });
    const second = await call('list_knowledge_base_documents', { namespaceId: 'acme/web', limit: 1, offset: 1 }) as { items: Array<{ path: string }>; nextOffset: number | null };
    expect(second).toEqual({ items: [{ path: 'overview.md' }], nextOffset: null });
  });

  it('MCP-66 get_knowledge_base_document returns a document by path', async () => {
    const document = await call('get_knowledge_base_document', { namespaceId: 'acme/web', path: 'overview.md' }) as { content: string; truncated: string[] };
    expect(document.content).toBe('Overview of the storefront.');
    expect(document.truncated).toEqual([]);
  });

  it('MCP-66 get_knowledge_base_document reports not_found for an unknown path', async () => {
    const error = await failure('get_knowledge_base_document', { namespaceId: 'acme/web', path: 'index.md' });
    expect(error).toMatchObject({ code: 'not_found' });
  });

  it('MCP-67 search_knowledge_base returns up to three snippets per document', async () => {
    const result = await call('search_knowledge_base', { namespaceId: 'acme/web', query: 'STRIPE' }) as {
      results: Array<{ path: string; snippets: Array<{ line: number }> }>;
    };
    expect(result.results).toEqual([{ path: 'notes.md', snippets: [{ line: 2, text: 'Use the Stripe client.' }, { line: 3, text: 'stripe webhooks need raw bodies.' }, { line: 4, text: 'Second stripe line.' }] }]);
  });

  it('MCP-67 search_knowledge_base rejects a query shorter than two characters', async () => {
    const error = await failure('search_knowledge_base', { namespaceId: 'acme/web', query: ' a ' });
    expect(error).toBeInstanceOf(z.ZodError);
  });
});

describe('repository tools', () => {
  beforeAll(() => {
    repositories = [
      { owner: 'acme', repo: 'zeta', repositoryId: 7 },
      { owner: 'acme', repo: 'alpha' },
      { owner: 'acme', repo: 'Beta' },
    ];
  });

  it('MCP-53 get_repository returns a repository by its public repositoryId', async () => {
    const id = repositoryIdFor(repositories[0]!);
    expect(await call('get_repository', { repositoryId: id })).toMatchObject({ repositoryId: id, name: 'zeta', namespaceId: 'acme' });
  });

  it('MCP-53 get_repository reports not_found for an unknown repositoryId', async () => {
    const error = await failure('get_repository', { repositoryId: 'nope' });
    expect(error).toMatchObject({ code: 'not_found' });
  });

  it('MCP-54 list_repositories sorts by name and pages with page and limit', async () => {
    const first = await call('list_repositories', { limit: 2 }) as { items: Array<{ name: string }>; hasMore: boolean };
    expect(first.items.map((item) => item.name)).toEqual(['alpha', 'Beta']);
    expect(first.hasMore).toBe(true);
    const second = await call('list_repositories', { limit: 2, page: 1 }) as { items: Array<{ name: string }>; hasMore: boolean };
    expect(second.items.map((item) => item.name)).toEqual(['zeta']);
    expect(second.hasMore).toBe(false);
  });

  it('MCP-54 list_repositories filters names case-insensitively with nameContains', async () => {
    const page = await call('list_repositories', { nameContains: 'ETA' }) as { items: Array<{ name: string }> };
    expect(page.items.map((item) => item.name)).toEqual(['Beta', 'zeta']);
  });

  it('MCP-54 list_repositories returns defaultBranch and reviewsEnabled for each repository', async () => {
    const page = await call('list_repositories', { nameContains: 'zeta' }) as { items: Array<Record<string, unknown>> };
    expect(page.items).toEqual([expect.objectContaining({ name: 'zeta', defaultBranch: null, reviewsEnabled: true })]);
  });
});

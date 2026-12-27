import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { paginate } from '../api-v1/pagination.ts';
import { ApiProblem } from '../api-v1/problem.ts';
import { distinctRepositories, repositoryIdFor, type V1Repository } from '../api-v1/routes.ts';
import {
  matches,
  maxUserTopLevelRules,
  namespaceId,
  ruleBody,
  scopesField,
  view as ruleView,
  type Filters,
} from '../api-v1/rules.ts';
import {
  deleteStoredRule,
  findStoredRule,
  listStoredRules,
  ruleStatuses,
  ruleTypes,
  saveRule,
  type RuleStatus,
  type Scopes,
  type StoredRule,
} from '../api-v1/rules-store.ts';
import { getKnowledge, getOverview } from '../store.ts';
import { McpToolError, type McpDeps, type McpTool } from './types.ts';

/** Status filter applied when none is given: IGNORED rules are left out (MCP-40). */
const defaultListedStatuses: RuleStatus[] = ['ACTIVE', 'INACTIVE', 'SUGGESTED'];

const maxResponseCharacters = 80 * 1024;
const repositoryScanCap = 2_000;
const searchDeadlineMs = 15_000;
const snippetsPerDocument = 3;

/** Knowledge documents a repository has, each present only when its content is non-empty. */
const documentPaths = ['notes.md', 'overview.md'] as const;
type DocumentPath = (typeof documentPaths)[number];

type KnowledgeDocument = { path: DocumentPath; content: string };

const ruleId = z.string().min(1);
const knowledgeNamespaceId = z.string().min(1).max(128);
const knowledgeDocumentPath = z.string().min(1).max(512);

/** Defines a tool whose handler receives arguments already parsed by its input shape. */
function defineTool<S extends z.ZodRawShape>(spec: {
  name: string;
  description: string;
  input: S;
  readOnly: boolean;
  permission?: McpTool['permission'];
  run: (args: z.infer<z.ZodObject<S>>) => unknown;
}): McpTool {
  return {
    name: spec.name,
    description: spec.description,
    input: spec.input,
    readOnly: spec.readOnly,
    ...(spec.permission === undefined ? {} : { permission: spec.permission }),
    handler: async (args) => {
      try {
        return await spec.run(args as z.infer<z.ZodObject<S>>);
      } catch (error) {
        if (error instanceof ApiProblem) throw new McpToolError(error.type, error.detail ?? error.title);
        throw error;
      }
    },
  };
}

const notFoundRule = () => new McpToolError('not_found', 'No custom rule has this id.');

/** The custom-rule tools (MCP-16..20 and MCP-39..43). Rules live in DATA_DIR/custom-rules.json. */
function customRuleTools(): McpTool[] {
  return [
    defineTool({
      name: 'create_custom_rule',
      description: 'Create an organization custom instruction. Status defaults to ACTIVE; omit namespaceId for organization-wide.',
      input: {
        body: ruleBody,
        status: z.enum(['ACTIVE', 'INACTIVE', 'SUGGESTED']).optional(),
        scopes: scopesField(false).optional(),
        namespaceId: namespaceId.optional(),
      },
      readOnly: false,
      permission: 'custom-rules:manage',
      run: (args) => {
        const all = listStoredRules();
        if (all.filter((rule) => rule.parentId === null).length >= maxUserTopLevelRules) {
          throw new McpToolError('bad_request', `An organization can have at most ${maxUserTopLevelRules.toLocaleString('en-US')} custom rules.`);
        }
        const now = new Date().toISOString();
        const rule: StoredRule = {
          id: randomUUID(),
          type: 'CUSTOM_INSTRUCTION',
          body: args.body,
          status: args.status ?? 'ACTIVE',
          scopes: (args.scopes ?? {}) as Scopes,
          namespaceId: args.namespaceId ?? null,
          parentId: null,
          createdAt: now,
          updatedAt: now,
        };
        saveRule(rule);
        return ruleView(rule, [...all, rule]);
      },
    }),
    defineTool({
      name: 'get_custom_rule',
      description: 'Get one custom rule by id.',
      input: { id: ruleId },
      readOnly: true,
      run: (args) => {
        const rule = findStoredRule(args.id);
        if (!rule) throw notFoundRule();
        return ruleView(rule, listStoredRules());
      },
    }),
    defineTool({
      name: 'list_custom_rules',
      description: 'List organization custom rules. Default status filter is ACTIVE, INACTIVE and SUGGESTED; IGNORED is omitted unless requested.',
      input: {
        pageSize: z.number().int().min(1).max(100).optional(),
        cursor: z.string().max(64).optional(),
        status: z.union([z.enum(ruleStatuses), z.array(z.enum(ruleStatuses)).min(1)]).optional(),
        type: z.enum(ruleTypes).optional(),
        openGreptileGenerated: z.boolean().optional(),
        search: z.string().min(1).optional(),
        namespaceId: namespaceId.optional(),
        parentId: ruleId.optional(),
      },
      readOnly: true,
      run: (args) => {
        const statuses: RuleStatus[] = args.status === undefined
          ? [...defaultListedStatuses].sort()
          : [...new Set(Array.isArray(args.status) ? args.status : [args.status])].sort();
        const filters: Filters = {
          statuses,
          type: args.type,
          // Every stored rule is person-written, so openGreptileGenerated=true matches none.
          openGreptileGenerated: args.openGreptileGenerated === undefined ? undefined : args.openGreptileGenerated ? 'true' : 'false',
          search: args.search,
          namespaceId: args.namespaceId,
          parentId: args.parentId,
        };
        const all = listStoredRules();
        // Newest first: creates are appended, so reversed insertion order is creation order.
        const matching = [...all].reverse().filter((rule) => matches(rule, filters));
        const page = paginate(matching, {
          pageSize: args.pageSize === undefined ? undefined : String(args.pageSize),
          cursor: args.cursor,
          defaultSize: 20,
          max: 100,
          scope: `mcp-custom-rules?${JSON.stringify(filters)}`,
        });
        return { items: page.items.map((rule) => ruleView(rule, all)), nextCursor: page.nextCursor };
      },
    }),
    defineTool({
      name: 'update_custom_rule',
      description: 'Update a custom rule by id with merge-patch semantics. Omitted fields stay unchanged; null clears scopes to {} or makes the rule organization-wide.',
      input: {
        id: ruleId,
        body: ruleBody.optional(),
        status: z.enum(['ACTIVE', 'INACTIVE', 'IGNORED']).optional(),
        scopes: scopesField(true).optional(),
        namespaceId: namespaceId.nullable().optional(),
      },
      readOnly: false,
      permission: 'custom-rules:manage',
      run: (args) => {
        const fields = [args.body, args.status, args.scopes, args.namespaceId];
        if (fields.every((field) => field === undefined)) {
          throw new McpToolError('bad_request', 'An update must set at least one field.');
        }
        const rule = findStoredRule(args.id);
        if (!rule) throw notFoundRule();
        const updated: StoredRule = {
          ...rule,
          body: args.body ?? rule.body,
          scopes: args.scopes === undefined ? rule.scopes : args.scopes === null ? {} : (args.scopes as Scopes),
          status: args.status ?? rule.status,
          namespaceId: args.namespaceId === undefined ? rule.namespaceId : args.namespaceId,
          updatedAt: new Date().toISOString(),
        };
        saveRule(updated);
        return ruleView(updated, listStoredRules());
      },
    }),
    defineTool({
      name: 'delete_custom_rule',
      description: 'Permanently delete a custom rule by id. Deleting a PATTERN rule also deletes its child rules, which cannot be deleted directly.',
      input: { id: ruleId },
      readOnly: false,
      permission: 'custom-rules:manage',
      run: (args) => {
        const rule = findStoredRule(args.id);
        if (!rule) throw notFoundRule();
        if (rule.parentId !== null) {
          throw new McpToolError('bad_request', 'A child rule is deleted through its PATTERN parent.');
        }
        const deletedChildren = listStoredRules().filter((child) => child.parentId === rule.id).length;
        deleteStoredRule(rule.id);
        return { id: rule.id, deleted: true, deletedChildren };
      },
    }),
  ];
}

function fullName(entry: V1Repository) {
  return `${entry.owner}/${entry.repo}`;
}

/** Repositories are identified for knowledge tools by their exact owner/repo name, case-insensitively. */
async function resolveRepository(deps: McpDeps, name: string): Promise<V1Repository> {
  const key = name.toLowerCase();
  const found = distinctRepositories(await deps.repositories()).find((entry) => fullName(entry).toLowerCase() === key);
  if (!found) throw new McpToolError('not_found', 'No repository has this namespaceId.');
  return found;
}

/** The documents a repository has now. A document exists only when its content is non-empty. */
function documentsOf(entry: V1Repository): KnowledgeDocument[] {
  const candidates: KnowledgeDocument[] = [
    { path: 'notes.md', content: getKnowledge(entry.owner, entry.repo) },
    { path: 'overview.md', content: getOverview(entry.owner, entry.repo) ?? '' },
  ];
  return candidates.filter((document) => document.content.trim() !== '');
}

function repositoryView(entry: V1Repository) {
  return {
    namespaceId: entry.owner,
    repositoryId: repositoryIdFor(entry),
    name: entry.repo,
    remote: 'github',
  };
}

/** The repository tools (MCP-53, MCP-54). */
function repositoryTools(deps: McpDeps): McpTool[] {
  return [
    defineTool({
      name: 'get_repository',
      description: 'Get one repository by its public repositoryId.',
      input: { repositoryId: z.string().min(1).max(256) },
      readOnly: true,
      run: async (args) => {
        const found = distinctRepositories(await deps.repositories())
          .find((entry) => repositoryIdFor(entry) === args.repositoryId);
        if (!found) throw new McpToolError('not_found', 'No repository has this repositoryId.');
        return repositoryView(found);
      },
    }),
    defineTool({
      name: 'list_repositories',
      description: 'List repositories sorted by name. limit (1-100, default 20) and page (zero-based, default 0) paginate; nameContains filters names case-insensitively.',
      input: {
        limit: z.number().int().min(1).max(100).default(20),
        page: z.number().int().min(0).default(0),
        nameContains: z.string().max(128).optional(),
      },
      readOnly: true,
      run: async (args) => {
        const wanted = args.nameContains?.toLowerCase();
        const sorted = distinctRepositories(await deps.repositories())
          .filter((entry) => wanted === undefined || entry.repo.toLowerCase().includes(wanted))
          .sort((a, b) => a.repo.toLowerCase().localeCompare(b.repo.toLowerCase()) || a.owner.toLowerCase().localeCompare(b.owner.toLowerCase()));
        const start = args.page * args.limit;
        return {
          items: sorted.slice(start, start + args.limit).map(repositoryView),
          page: args.page,
          limit: args.limit,
          hasMore: start + args.limit < sorted.length,
        };
      },
    }),
  ];
}

/** The knowledge tools (MCP-64..67). Each repository's knowledge is notes.md and overview.md. */
function knowledgeTools(deps: McpDeps): McpTool[] {
  return [
    defineTool({
      name: 'list_knowledge_bases',
      description: 'List repositories whose knowledge base has content. The scan covers at most 2,000 repositories; truncated reports repository_scan_cap.',
      input: {
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      readOnly: true,
      run: async (args) => {
        const sorted = distinctRepositories(await deps.repositories())
          .sort((a, b) => fullName(a).toLowerCase().localeCompare(fullName(b).toLowerCase()));
        const scanned = sorted.slice(0, repositoryScanCap);
        const withKnowledge = scanned.filter((entry) => documentsOf(entry).length > 0);
        const items = withKnowledge.slice(args.offset, args.offset + args.limit)
          .map((entry) => ({ namespaceId: fullName(entry), repoName: entry.repo }));
        const next = args.offset + args.limit;
        return {
          items,
          nextOffset: next < withKnowledge.length ? next : null,
          truncated: sorted.length > repositoryScanCap ? ['repository_scan_cap'] : [],
        };
      },
    }),
    defineTool({
      name: 'list_knowledge_base_documents',
      description: 'List the document paths in one repository\'s knowledge base (notes.md and overview.md when they have content).',
      input: {
        namespaceId: knowledgeNamespaceId,
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
      readOnly: true,
      run: async (args) => {
        const documents = documentsOf(await resolveRepository(deps, args.namespaceId));
        const next = args.offset + args.limit;
        return {
          items: documents.slice(args.offset, next).map((document) => ({ path: document.path })),
          nextOffset: next < documents.length ? next : null,
        };
      },
    }),
    defineTool({
      name: 'get_knowledge_base_document',
      description: 'Return one knowledge base document as Markdown. The response is capped at 80 KB and truncated with response_character_cap.',
      input: {
        namespaceId: knowledgeNamespaceId,
        path: knowledgeDocumentPath,
      },
      readOnly: true,
      run: async (args) => {
        const entry = await resolveRepository(deps, args.namespaceId);
        const document = documentsOf(entry).find((candidate) => candidate.path === args.path);
        if (!document) throw new McpToolError('not_found', 'No knowledge base document has this path.');
        const truncated = document.content.length > maxResponseCharacters;
        return {
          namespaceId: fullName(entry),
          path: document.path,
          content: truncated ? document.content.slice(0, maxResponseCharacters) : document.content,
          truncated: truncated ? ['response_character_cap'] : [],
        };
      },
    }),
    defineTool({
      name: 'search_knowledge_base',
      description: 'Case-insensitive substring search over one repository\'s knowledge documents. Up to three snippets per document; limit (default 10, max 50) caps documents returned.',
      input: {
        namespaceId: knowledgeNamespaceId,
        query: z.string().trim().min(2).max(200),
        sections: z.array(z.enum(['docs'])).min(1).optional(),
        limit: z.number().int().min(1).max(50).default(10),
      },
      readOnly: true,
      run: async (args) => {
        const entry = await resolveRepository(deps, args.namespaceId);
        const needle = args.query.toLowerCase();
        const deadline = Date.now() + searchDeadlineMs;
        const truncated = new Set<string>();
        const results: Array<{ path: DocumentPath; snippets: Array<{ line: number; text: string }> }> = [];
        for (const document of documentsOf(entry)) {
          if (results.length >= args.limit) break;
          if (Date.now() > deadline) {
            truncated.add('time_budget');
            break;
          }
          const snippets: Array<{ line: number; text: string }> = [];
          document.content.split('\n').forEach((text, index) => {
            if (snippets.length < snippetsPerDocument && text.toLowerCase().includes(needle)) {
              snippets.push({ line: index + 1, text });
            }
          });
          if (snippets.length > 0) results.push({ path: document.path, snippets });
        }
        const body = (items: typeof results) => ({ namespaceId: fullName(entry), query: args.query, results: items, truncated: [...truncated] });
        while (results.length > 0 && JSON.stringify(body(results)).length > maxResponseCharacters) {
          results.pop();
          truncated.add('response_character_cap');
        }
        return body(results);
      },
    }),
  ];
}

/** The tools for custom rules, repositories and knowledge bases. */
export function catalogTools(deps: McpDeps): McpTool[] {
  return [...customRuleTools(), ...repositoryTools(deps), ...knowledgeTools(deps)];
}

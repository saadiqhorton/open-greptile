import { randomUUID } from 'node:crypto';
import ignore from 'ignore';
import { z } from 'zod';
import { paginate } from './pagination.ts';
import { ApiProblem } from './problem.ts';
import type { ApiRoute } from './router.ts';
import {
  deleteStoredRule,
  findStoredRule,
  listStoredRules,
  ruleStatuses,
  ruleTypes,
  saveRule,
  type Condition,
  type RuleStatus,
  type RuleType,
  type Scopes,
  type ScopeTerm,
  type StoredRule,
} from './rules-store.ts';

/** Documented limits for custom rules and their scopes. */
const maxRuleBodyBytes = 102_400;
const maxScopesBytes = 16_384;
const maxScopeDepth = 20;
const maxScopeNodes = 2_048;
export const maxUserTopLevelRules = 5_000;
const maxNamespaceIdLength = 256;
/**
 * Rule text may hold control characters that JSON escapes to six bytes each, so the transport
 * limit allows that expansion plus the scopes and envelope. The documented limits are then
 * enforced by the schemas, which answer 400 rather than 413.
 */
const ruleWriteBodyLimit = 6 * maxRuleBodyBytes + maxScopesBytes + 4_096;

const notFound = () => new ApiProblem(404, 'not_found', 'Not found', 'No custom rule has this id.');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Node and depth limits run first, so nesting is never walked more than maxScopeDepth levels
 * and the size check only ever serializes a bounded tree.
 */
function scopeLimitError(value: unknown): string | undefined {
  let nodes = 0;
  const walk = (node: unknown, depth: number): string | undefined => {
    nodes += 1;
    if (nodes > maxScopeNodes) return `scopes must have at most ${maxScopeNodes} JSON nodes`;
    if (typeof node !== 'object' || node === null) return undefined;
    if (depth > maxScopeDepth) return `scopes must nest at most ${maxScopeDepth} levels deep`;
    for (const child of Array.isArray(node) ? node : Object.values(node)) {
      const error = walk(child, depth + 1);
      if (error) return error;
    }
    return undefined;
  };
  return walk(value, 1);
}

function groupKey(value: Record<string, unknown>): 'AND' | 'OR' | undefined {
  const keys = Object.keys(value);
  return keys.length === 1 && (keys[0] === 'AND' || keys[0] === 'OR') ? keys[0] : undefined;
}

function termError(term: unknown): string | undefined {
  if (!isPlainObject(term)) return 'each scope term must be a condition or a group';
  const key = groupKey(term);
  if (key) return groupError(term[key]);
  return conditionError(term);
}

function groupError(terms: unknown): string | undefined {
  if (!Array.isArray(terms) || terms.length === 0) return 'AND and OR must be non-empty arrays of scope terms';
  for (const term of terms) {
    const error = termError(term);
    if (error) return error;
  }
  return undefined;
}

function conditionError(condition: Record<string, unknown>): string | undefined {
  if (Object.keys(condition).sort().join(',') !== 'field,operator,value') {
    return 'a condition must have exactly the fields field, operator and value';
  }
  if (condition.field !== 'repository' && condition.field !== 'filepath') return 'field must be repository or filepath';
  if (condition.operator !== 'MATCHES') return 'operator must be MATCHES';
  if (typeof condition.value !== 'string') return 'value must be a string of comma-separated glob patterns';
  if (condition.value.split(',').some((pattern) => pattern.trim().replace(/^!/, '') === '')) {
    return 'every glob pattern in value must be non-empty';
  }
  return undefined;
}

/** Validates a scopes value: `{}` or one AND/OR group of conditions and nested groups. */
function scopesError(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const limit = scopeLimitError(value);
  if (limit) return limit;
  if (Buffer.byteLength(JSON.stringify(value)) > maxScopesBytes) return `scopes must be at most ${maxScopesBytes} bytes as JSON`;
  if (!isPlainObject(value)) return 'scopes must be {} or a group';
  if (Object.keys(value).length === 0) return undefined;
  const key = groupKey(value);
  if (!key) return 'scopes must be {} or a group';
  return groupError(value[key]);
}

/** `allowNull` lets a merge patch clear scopes to `{}`; create rejects null. */
export function scopesField(allowNull: boolean) {
  return z.unknown().superRefine((value, ctx) => {
    if (allowNull && value === null) return;
    const error = scopesError(value);
    if (error) ctx.addIssue({ code: 'custom', message: error });
  });
}

export const ruleBody = z
  .string()
  .refine((text) => Buffer.byteLength(text) <= maxRuleBodyBytes, `body must be at most ${maxRuleBodyBytes} UTF-8 bytes`)
  .refine((text) => text.trim() !== '', 'body must not be empty or whitespace-only');

export const namespaceId = z.string().min(1).max(maxNamespaceIdLength);

const listQuery = z.strictObject({
  pageSize: z.string().optional(),
  cursor: z.string().max(64).optional(),
  status: z.union([z.enum(ruleStatuses), z.array(z.enum(ruleStatuses)).min(1)]).optional(),
  type: z.enum(ruleTypes).optional(),
  openGreptileGenerated: z.enum(['true', 'false']).optional(),
  search: z.string().min(1).optional(),
  namespaceId: z.string().min(1).optional(),
  parentId: z.string().min(1).optional(),
});

const createBody = z.strictObject({
  body: ruleBody,
  scopes: scopesField(false).optional(),
  status: z.enum(['ACTIVE', 'INACTIVE', 'SUGGESTED']).optional(),
  namespaceId: namespaceId.nullable().optional(),
});

const updateBody = z
  .strictObject({
    body: ruleBody.optional(),
    scopes: scopesField(true).optional(),
    status: z.enum(['ACTIVE', 'INACTIVE', 'IGNORED']).optional(),
    namespaceId: namespaceId.nullable().optional(),
  })
  .refine((patch) => Object.keys(patch).length > 0, 'an update must set at least one field');

type ListQuery = z.infer<typeof listQuery>;
type CreateBody = z.infer<typeof createBody>;
type UpdateBody = z.infer<typeof updateBody>;

/** Public view of a rule. No rules are generated yet, so openGreptileGenerated is always false. */
export function view(rule: StoredRule, all: StoredRule[]) {
  return {
    id: rule.id,
    type: rule.type,
    body: rule.body,
    status: rule.status,
    scopes: rule.scopes,
    namespaceId: rule.namespaceId,
    parentId: rule.parentId,
    childCount: all.filter((child) => child.parentId === rule.id).length,
    openGreptileGenerated: false,
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

export type Filters = {
  statuses: RuleStatus[];
  type?: RuleType;
  openGreptileGenerated?: 'true' | 'false';
  search?: string;
  namespaceId?: string;
  parentId?: string;
};

export function matches(rule: StoredRule, filters: Filters): boolean {
  if (filters.statuses.length > 0 && !filters.statuses.includes(rule.status)) return false;
  if (filters.type !== undefined && rule.type !== filters.type) return false;
  // Every rule is person-written, so none matches openGreptileGenerated=true.
  if (filters.openGreptileGenerated === 'true') return false;
  if (filters.search !== undefined && !rule.body.toLowerCase().includes(filters.search.toLowerCase())) return false;
  if (filters.namespaceId !== undefined && rule.namespaceId !== filters.namespaceId) return false;
  if (filters.parentId !== undefined && rule.parentId !== filters.parentId) return false;
  return true;
}

/**
 * The ACTIVE rules that apply to `owner/repo` for the reviewer. Repository conditions are
 * checked against `owner/repo`, case-insensitively. Without `filepath`, filepath conditions are
 * not checked, so a rule that applies to some file of the repository is returned; pass the
 * repository-relative path to decide per file.
 */
export function activeRulesFor(owner: string, repo: string, filepath?: string, rules = listStoredRules()): StoredRule[] {
  const repository = `${owner}/${repo}`;
  return rules.filter((rule) => rule.status === 'ACTIVE' && scopesApply(rule.scopes, repository, filepath));
}

function scopesApply(scopes: Scopes, repository: string, filepath: string | undefined): boolean {
  if (Object.keys(scopes).length === 0) return true;
  return termApplies(scopes as ScopeTerm, repository, filepath);
}

function termApplies(term: ScopeTerm, repository: string, filepath: string | undefined): boolean {
  if ('field' in term) return conditionApplies(term, repository, filepath);
  if ('AND' in term) return term.AND.every((child) => termApplies(child, repository, filepath));
  return term.OR.some((child) => termApplies(child, repository, filepath));
}

/** Patterns use gitignore semantics: `!` excludes, and the last matching pattern wins. */
function conditionApplies(condition: Condition, repository: string, filepath: string | undefined): boolean {
  const patterns = condition.value.split(',').map((pattern) => pattern.trim());
  if (condition.field === 'repository') {
    return ignore()
      .add(patterns.map((pattern) => pattern.toLowerCase()))
      .ignores(repository.toLowerCase());
  }
  if (filepath === undefined) return true;
  return ignore().add(patterns).ignores(filepath);
}

export function ruleRoutes(): ApiRoute[] {
  return [
    {
      method: 'GET',
      path: '/v1/custom-rules',
      query: listQuery,
      handler: async ({ query }) => {
        const q = query as ListQuery;
        const statuses = q.status === undefined ? [] : [...(Array.isArray(q.status) ? q.status : [q.status])].sort();
        const filters: Filters = {
          statuses,
          type: q.type,
          openGreptileGenerated: q.openGreptileGenerated,
          search: q.search,
          namespaceId: q.namespaceId,
          parentId: q.parentId,
        };
        const all = listStoredRules();
        // Newest first: the store is append-only for creates, so reversed insertion order is creation order.
        const matching = [...all].reverse().filter((rule) => matches(rule, filters));
        const scope = `custom-rules?${JSON.stringify(filters)}`;
        const page = paginate(matching, { pageSize: q.pageSize, cursor: q.cursor, defaultSize: 20, max: 100, scope });
        return { status: 200, body: { items: page.items.map((rule) => view(rule, all)), nextCursor: page.nextCursor } };
      },
    },
    {
      method: 'GET',
      path: '/v1/custom-rules/:id',
      handler: async ({ params }) => {
        const rule = findStoredRule(params.id);
        if (!rule) throw notFound();
        return { status: 200, body: view(rule, listStoredRules()) };
      },
    },
    {
      method: 'POST',
      permission: 'custom-rules:manage',
      path: '/v1/custom-rules',
      bodyLimit: ruleWriteBodyLimit,
      body: createBody,
      handler: async ({ body }) => {
        const input = body as CreateBody;
        const all = listStoredRules();
        if (all.filter((rule) => rule.parentId === null).length >= maxUserTopLevelRules) {
          throw new ApiProblem(400, 'bad_request', 'Invalid request', `An organization can have at most ${maxUserTopLevelRules.toLocaleString('en-US')} custom rules.`);
        }
        const now = new Date().toISOString();
        const rule: StoredRule = {
          id: randomUUID(),
          type: 'CUSTOM_INSTRUCTION',
          body: input.body,
          status: input.status ?? 'ACTIVE',
          scopes: (input.scopes ?? {}) as Scopes,
          namespaceId: input.namespaceId ?? null,
          parentId: null,
          createdAt: now,
          updatedAt: now,
        };
        saveRule(rule);
        return { status: 201, body: view(rule, [...all, rule]) };
      },
    },
    {
      method: 'PATCH',
      permission: 'custom-rules:manage',
      path: '/v1/custom-rules/:id',
      bodyLimit: ruleWriteBodyLimit,
      body: updateBody,
      handler: async ({ params, body }) => {
        const rule = findStoredRule(params.id);
        if (!rule) throw notFound();
        const patch = body as UpdateBody;
        // Merge patch: an absent field keeps its value; null clears scopes to {} or makes namespaceId org-wide.
        const updated: StoredRule = {
          ...rule,
          body: patch.body ?? rule.body,
          scopes: patch.scopes === undefined ? rule.scopes : patch.scopes === null ? {} : (patch.scopes as Scopes),
          status: patch.status ?? rule.status,
          namespaceId: patch.namespaceId === undefined ? rule.namespaceId : patch.namespaceId,
          updatedAt: new Date().toISOString(),
        };
        saveRule(updated);
        return { status: 200, body: view(updated, listStoredRules()) };
      },
    },
    {
      method: 'DELETE',
      permission: 'custom-rules:manage',
      path: '/v1/custom-rules/:id',
      handler: async ({ params }) => {
        const rule = findStoredRule(params.id);
        if (!rule) throw notFound();
        if (rule.parentId !== null) throw new ApiProblem(400, 'bad_request', 'Invalid request', 'A child rule is deleted through its PATTERN parent.');
        deleteStoredRule(rule.id);
        return { status: 204 };
      },
    },
  ];
}

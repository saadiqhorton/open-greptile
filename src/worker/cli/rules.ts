import { parseArgs, type ParseArgsConfig } from 'node:util';
import { apiGet, apiRequest, printJson, type ApiResult } from './remote.ts';
import type { CliCommand, CliContext } from './context.ts';
import { relativeAge } from './time.ts';

type Rule = {
  id: string;
  type: string;
  body: string;
  status: string;
  scopes: unknown;
  namespaceId: string | null;
  parentId: string | null;
  childCount: number;
  createdAt: string;
};
type RulePage = { items: Rule[]; nextCursor: string | null };

/** What `rules list` shows unless --status names statuses: IGNORED rules stay hidden. */
const defaultListStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED'];
const createStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED'];
const updateStatuses = ['ACTIVE', 'INACTIVE', 'IGNORED'];
const pageSize = '100';

const listUsage = 'usage: opengreptile rules [list] [--type CUSTOM_INSTRUCTION|PATTERN] [--status S]... [--search TEXT] [--namespace-id ID] [--cursor C] [--json]';
const getUsage = 'usage: opengreptile rules get <ID> [--json]';
const createUsage = 'usage: opengreptile rules create --body TEXT [--status ACTIVE|INACTIVE|SUGGESTED] [--scopes JSON] [--namespace-id ID] [--json] [-n|--dry-run]';
const updateUsage = 'usage: opengreptile rules update <ID> [--body TEXT] [--status ACTIVE|INACTIVE|IGNORED] [--scopes JSON] [--namespace-id ID] [--json] [-n|--dry-run]';
const deleteUsage = 'usage: opengreptile rules delete <ID> [-n|--dry-run]';

function usage(context: CliContext, text: string): number {
  context.stderr(`${text}\n`);
  return 2;
}

function parse<const Options extends NonNullable<ParseArgsConfig['options']>>(argv: string[], options: Options) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true });
  } catch {
    return undefined;
  }
}

/** The shared `--json` and `-n/--dry-run` flags. */
const jsonFlag = { json: { type: 'boolean' } } as const;
const dryRunFlag = { 'dry-run': { type: 'boolean', short: 'n' } } as const;

function printRules(context: CliContext, rules: Rule[]): void {
  const now = new Date();
  context.stdout('ID\tTYPE\tSTATUS\tAGE\tBODY\n');
  for (const rule of rules) {
    context.stdout(`${rule.id}\t${rule.type}\t${rule.status}\t${relativeAge(rule.createdAt, now)}\t${rule.body}\n`);
  }
}

/** Prints a single rule's result. A dry run or a 204 has no body, so it prints nothing. */
function show(result: ApiResult, context: CliContext, json: boolean | undefined): number {
  if (!result.ok) {
    context.stderr(`${result.message}\n`);
    return 1;
  }
  if (result.body === undefined) return 0;
  if (json) printJson(context, result.body);
  else printRules(context, [result.body as Rule]);
  return 0;
}

/** Parses a --scopes flag as JSON; the server validates its shape. */
function scopesFlag(raw: string | undefined): { ok: true; value: unknown } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

async function ruleList(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, {
    ...jsonFlag,
    type: { type: 'string' },
    status: { type: 'string', multiple: true },
    search: { type: 'string' },
    'namespace-id': { type: 'string' },
    cursor: { type: 'string' },
  });
  if (!parsed || parsed.positionals.length !== 0) return usage(context, listUsage);
  const statuses = parsed.values.status ?? defaultListStatuses;
  let cursor = parsed.values.cursor;
  const items: Rule[] = [];
  let nextCursor: string | null;
  // The server cannot filter to top-level rules, so keep reading pages until one holds a top-level rule or the list ends.
  do {
    const result = await apiGet(context, '/v1/custom-rules', {
      type: parsed.values.type,
      status: statuses,
      search: parsed.values.search,
      namespaceId: parsed.values['namespace-id'],
      cursor,
      pageSize,
    });
    if (!result.ok) {
      context.stderr(`${result.message}\n`);
      return 1;
    }
    const page = result.body as RulePage;
    items.push(...page.items.filter((rule) => rule.parentId === null));
    nextCursor = page.nextCursor;
    cursor = page.nextCursor ?? undefined;
  } while (items.length === 0 && nextCursor !== null);
  if (parsed.values.json) {
    printJson(context, { items, nextCursor });
    return 0;
  }
  printRules(context, items);
  if (nextCursor !== null) context.stderr(`More rules available. Next page: opengreptile rules --cursor ${nextCursor}\n`);
  return 0;
}

async function ruleGet(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, jsonFlag);
  const id = parsed?.positionals[0];
  if (!parsed || id === undefined || parsed.positionals.length !== 1) return usage(context, getUsage);
  const result = await apiGet(context, `/v1/custom-rules/${encodeURIComponent(id)}`);
  return show(result, context, parsed.values.json);
}

async function ruleCreate(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, {
    ...jsonFlag,
    ...dryRunFlag,
    body: { type: 'string' },
    status: { type: 'string' },
    scopes: { type: 'string' },
    'namespace-id': { type: 'string' },
  });
  if (!parsed || parsed.positionals.length !== 0 || parsed.values.body === undefined) return usage(context, createUsage);
  const { status } = parsed.values;
  if (status !== undefined && !createStatuses.includes(status)) return usage(context, `--status must be one of ${createStatuses.join(', ')}.`);
  const scopes = scopesFlag(parsed.values.scopes);
  if (!scopes.ok) return usage(context, '--scopes must be valid JSON.');
  const payload = {
    body: parsed.values.body,
    ...(status === undefined ? {} : { status }),
    ...(scopes.value === undefined ? {} : { scopes: scopes.value }),
    ...(parsed.values['namespace-id'] === undefined ? {} : { namespaceId: parsed.values['namespace-id'] }),
  };
  const result = await apiRequest(context, 'POST', '/v1/custom-rules', { body: payload, dryRun: parsed.values['dry-run'] });
  return show(result, context, parsed.values.json);
}

async function ruleUpdate(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, {
    ...jsonFlag,
    ...dryRunFlag,
    body: { type: 'string' },
    status: { type: 'string' },
    scopes: { type: 'string' },
    'namespace-id': { type: 'string' },
  });
  const id = parsed?.positionals[0];
  if (!parsed || id === undefined || parsed.positionals.length !== 1) return usage(context, updateUsage);
  const { status } = parsed.values;
  if (status !== undefined && !updateStatuses.includes(status)) return usage(context, `--status must be one of ${updateStatuses.join(', ')}.`);
  const scopes = scopesFlag(parsed.values.scopes);
  if (!scopes.ok) return usage(context, '--scopes must be valid JSON.');
  const payload = {
    ...(parsed.values.body === undefined ? {} : { body: parsed.values.body }),
    ...(status === undefined ? {} : { status }),
    ...(scopes.value === undefined ? {} : { scopes: scopes.value }),
    ...(parsed.values['namespace-id'] === undefined ? {} : { namespaceId: parsed.values['namespace-id'] }),
  };
  // The server rejects an empty update, so the CLI does too, before any request.
  if (Object.keys(payload).length === 0) return usage(context, updateUsage);
  const result = await apiRequest(context, 'PATCH', `/v1/custom-rules/${encodeURIComponent(id)}`, { body: payload, dryRun: parsed.values['dry-run'] });
  return show(result, context, parsed.values.json);
}

async function ruleDelete(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, dryRunFlag);
  const id = parsed?.positionals[0];
  if (!parsed || id === undefined || parsed.positionals.length !== 1) return usage(context, deleteUsage);
  const dryRun = parsed.values['dry-run'];
  const result = await apiRequest(context, 'DELETE', `/v1/custom-rules/${encodeURIComponent(id)}`, { dryRun });
  const code = show(result, context, false);
  if (code === 0 && !dryRun) context.stdout(`Deleted rule ${id}.\n`);
  return code;
}

export const rulesCommand: CliCommand = (argv, context) => {
  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case 'get': return ruleGet(rest, context);
    case 'create': return ruleCreate(rest, context);
    case 'update': return ruleUpdate(rest, context);
    case 'delete': return ruleDelete(rest, context);
    case 'list': return ruleList(rest, context);
    default: return ruleList(argv, context);
  }
};

import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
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
const listStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED', 'IGNORED'];
const createStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED'];
const updateStatuses = ['ACTIVE', 'INACTIVE', 'IGNORED'];
const pageSize = '100';

const listUsage = 'usage: opengreptile rules [list] [--type CUSTOM_INSTRUCTION|PATTERN] [--status S]... [--search TEXT] [--namespace-id ID] [--cursor C] [--json]';
const getUsage = 'usage: opengreptile rules get <ID> [--json]';
const createUsage = 'usage: opengreptile rules create --body TEXT [--status ACTIVE|INACTIVE|SUGGESTED] [--scopes JSON|none] [--namespace-id ID|none] [--json] [-n|--dry-run]';
const updateUsage = 'usage: opengreptile rules update <ID> [--input FILE|-] | [--body TEXT] [--status ACTIVE|INACTIVE|IGNORED] [--scopes JSON|none] [--namespace-id ID|none] [--json] [-n|--dry-run]';
const deleteUsage = 'usage: opengreptile rules delete <ID> [--force] [--json] [-n|--dry-run]';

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

/** A failed API call prints its message on stderr. A 400 is a bad request (exit 2); anything else is a failure (exit 1). */
function fail(result: Extract<ApiResult, { ok: false }>, context: CliContext): number {
  context.stderr(`${result.message}\n`);
  return result.status === 400 ? 2 : 1;
}

/** Prints a single rule's result. A dry run or a 204 has no body, so it prints nothing. */
function show(result: ApiResult, context: CliContext, json: boolean | undefined): number {
  if (!result.ok) return fail(result, context);
  if (result.body === undefined) return 0;
  if (json) printJson(context, result.body);
  else printRules(context, [result.body as Rule]);
  return 0;
}

/** Parses a --scopes flag as JSON; `none` clears scopes to {}, which means every file. The server validates the shape. */
function scopesFlag(raw: string | undefined): { ok: true; value: unknown } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === 'none') return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

/** `--namespace-id none` makes the rule organization-wide, which the server spells as a null namespaceId. */
function namespacePayload(raw: string | undefined): { namespaceId?: string | null } {
  if (raw === undefined) return {};
  return { namespaceId: raw === 'none' ? null : raw };
}

/** Reads the --input object from a file, or from stdin for `-`. */
async function readInput(source: string, context: CliContext): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; message: string }> {
  let text: string;
  if (source === '-') {
    // At a terminal there is no document to read, only a person to keep waiting.
    if (context.readStdin === undefined || context.stdinIsTTY === true) return { ok: false, message: '--input - needs a piped JSON document.' };
    text = await context.readStdin();
  } else {
    try {
      text = readFileSync(source, 'utf8');
    } catch {
      return { ok: false, message: `--input could not read ${source}.` };
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, message: '--input must be valid JSON.' };
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, message: '--input must be a JSON object.' };
  return { ok: true, value: value as Record<string, unknown> };
}

/** Asks on the terminal; only y or yes confirms. The question goes to stderr so stdout stays clean. */
async function confirm(question: string): Promise<boolean> {
  const lines = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^y(es)?$/i.test((await lines.question(question)).trim());
  } finally {
    lines.close();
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
  const requested = parsed.values.status ?? [];
  if (requested.some((status) => !listStatuses.includes(status))) return usage(context, `--status must be one of ${listStatuses.join(', ')}.`);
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
    if (!result.ok) return fail(result, context);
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
  if (!scopes.ok) return usage(context, '--scopes must be valid JSON or none.');
  const payload = {
    body: parsed.values.body,
    ...(status === undefined ? {} : { status }),
    ...(scopes.value === undefined ? {} : { scopes: scopes.value }),
    ...namespacePayload(parsed.values['namespace-id']),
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
    input: { type: 'string' },
  });
  const id = parsed?.positionals[0];
  if (!parsed || id === undefined || parsed.positionals.length !== 1) return usage(context, updateUsage);
  const { input } = parsed.values;
  const fieldsGiven = [parsed.values.body, parsed.values.status, parsed.values.scopes, parsed.values['namespace-id']].some((value) => value !== undefined);
  let payload: Record<string, unknown>;
  if (input !== undefined) {
    // --input is the whole merge patch, so a field flag beside it would be ambiguous.
    if (fieldsGiven) return usage(context, '--input cannot be combined with --body, --status, --scopes or --namespace-id.');
    const document = await readInput(input, context);
    if (!document.ok) return usage(context, document.message);
    payload = document.value;
  } else {
    const { status } = parsed.values;
    if (status !== undefined && !updateStatuses.includes(status)) return usage(context, `--status must be one of ${updateStatuses.join(', ')}.`);
    const scopes = scopesFlag(parsed.values.scopes);
    if (!scopes.ok) return usage(context, '--scopes must be valid JSON or none.');
    payload = {
      ...(parsed.values.body === undefined ? {} : { body: parsed.values.body }),
      ...(status === undefined ? {} : { status }),
      ...(scopes.value === undefined ? {} : { scopes: scopes.value }),
      ...namespacePayload(parsed.values['namespace-id']),
    };
  }
  // The server rejects an empty update, so the CLI does too, before any request.
  if (Object.keys(payload).length === 0) return usage(context, updateUsage);
  const result = await apiRequest(context, 'PATCH', `/v1/custom-rules/${encodeURIComponent(id)}`, { body: payload, dryRun: parsed.values['dry-run'] });
  return show(result, context, parsed.values.json);
}

async function ruleDelete(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, { ...jsonFlag, ...dryRunFlag, force: { type: 'boolean' }, 'no-input': { type: 'boolean' } });
  const id = parsed?.positionals[0];
  if (!parsed || id === undefined || parsed.positionals.length !== 1) return usage(context, deleteUsage);
  const dryRun = parsed.values['dry-run'] === true;
  const json = parsed.values.json === true;
  if (!dryRun && parsed.values.force !== true) {
    // Without a terminal nobody can answer the prompt, and --json output must stay machine-readable, so --force is required.
    if (json || parsed.values['no-input'] === true || !context.isTTY || context.stdinIsTTY === false) {
      return usage(context, `rules delete ${id} needs --force when run with --json or --no-input, or without a terminal.`);
    }
    if (!(await confirm(`Delete rule ${id}? [y/N] `))) {
      context.stderr('Not deleted.\n');
      return 0;
    }
  }
  const result = await apiRequest(context, 'DELETE', `/v1/custom-rules/${encodeURIComponent(id)}`, { dryRun });
  if (!result.ok) return fail(result, context);
  if (dryRun) return 0;
  // The server answers 204 with no body, so the deleted object is built from the ID it removed.
  if (json) printJson(context, { id, deleted: true });
  else context.stdout(`Deleted rule ${id}.\n`);
  return 0;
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

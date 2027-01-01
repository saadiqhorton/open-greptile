import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { apiGet, apiRequest, printJson, type ApiResult } from './remote.ts';
import type { CliCommand, CliContext } from './context.ts';
import { askForNextPage, nextPageCommand } from './paging.ts';
import { relativeAge } from './time.ts';
import { matchChoice } from './enum.ts';
import { fitRow } from './columns.ts';

type Rule = {
  id: string;
  type: string;
  body: string;
  status: string;
  scopes: unknown;
  namespaceId: string | null;
  parentId: string | null;
  childCount: number;
  openGreptileGenerated: boolean;
  createdAt: string;
  updatedAt: string;
};
type RulePage = { items: Rule[]; nextCursor: string | null };
/** A scope term as the server stores it: a MATCHES condition or an AND/OR group of terms. */
type ScopeTerm = { field: string; operator: string; value: string } | { AND: ScopeTerm[] } | { OR: ScopeTerm[] };

/** What `rules list` shows unless --status names statuses: IGNORED rules stay hidden. */
const defaultListStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED'];
const listStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED', 'IGNORED'];
const createStatuses = ['ACTIVE', 'INACTIVE', 'SUGGESTED'];
const updateStatuses = ['ACTIVE', 'INACTIVE', 'IGNORED'];
const defaultPageSize = 20;
const maxPageSize = 100;
/** Documented limit for a rule body in UTF-8 bytes. */
const maxBodyBytes = 102_400;

const listUsage = 'usage: opengreptile rules [list] [--type CUSTOM_INSTRUCTION|PATTERN] [--status S]... [--search TEXT] [--namespace-id ID] [--parent-id ID] [--opengreptile-generated | --no-opengreptile-generated] [--page-size N] [--cursor C] [--json]';
const getUsage = 'usage: opengreptile rules get <ID> [--json]';
const createUsage = 'usage: opengreptile rules create --body TEXT | --body-file FILE|- | --input FILE|- [--status ACTIVE|INACTIVE|SUGGESTED] [--scopes JSON|@FILE|none] [--namespace-id ID|none] [--json] [-n|--dry-run]';
const updateUsage = 'usage: opengreptile rules update <ID> [--input FILE|-] | [--body TEXT] [--status ACTIVE|INACTIVE|IGNORED] [--scopes JSON|@FILE|none] [--namespace-id ID|none] [--json] [-n|--dry-run]';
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
    context.stdout(`${fitRow(`${rule.id}\t${rule.type}\t${rule.status}\t${relativeAge(rule.createdAt, now)}\t${rule.body}`, context)}\n`);
  }
}

/** One scope term as indented lines: a group names its operator, and each condition reads `field OPERATOR value`. */
function scopeLines(term: ScopeTerm, indent: string): string[] {
  if ('field' in term) return [`${indent}${term.field} ${term.operator} ${term.value}`];
  const label = 'AND' in term ? 'AND' : 'OR';
  const children = 'AND' in term ? term.AND : term.OR;
  return [`${indent}${label}`, ...children.flatMap((child) => scopeLines(child, `${indent}  `))];
}

/** `rules get` shows every field of one rule. Timestamps are in the local time zone and scopes read as AND/OR lines. */
function printRuleDetail(context: CliContext, rule: Rule): void {
  const fields: [string, string][] = [
    ['ID', rule.id],
    ['Type', rule.type],
    ['Status', rule.status],
    ['Body', rule.body],
    ['Namespace', rule.namespaceId ?? 'organization-wide'],
    ['Parent', rule.parentId ?? '-'],
    ['Children', String(rule.childCount)],
    ['Created', new Date(rule.createdAt).toLocaleString()],
    ['Updated', new Date(rule.updatedAt).toLocaleString()],
  ];
  for (const [label, value] of fields) context.stdout(`${label}: ${value}\n`);
  const scopes = (rule.scopes ?? {}) as ScopeTerm | Record<string, never>;
  if (Object.keys(scopes).length === 0) {
    context.stdout('Scopes: every file\n');
    return;
  }
  context.stdout('Scopes:\n');
  for (const line of scopeLines(scopes as ScopeTerm, '  ')) context.stdout(`${line}\n`);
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

/** `--page-size` must be a positive integer; values above the cap are reduced to it. */
function pageSizeOf(raw: string | undefined): string | undefined {
  if (raw === undefined) return String(defaultPageSize);
  if (!/^\d+$/.test(raw) || Number(raw) < 1) return undefined;
  return String(Math.min(Number(raw), maxPageSize));
}

/**
 * Parses a --scopes flag as JSON, or as @FILE holding JSON; `none` clears scopes to {}, which means every file.
 * The server validates the shape.
 */
function scopesFlag(raw: string | undefined): { ok: true; value: unknown } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === 'none') return { ok: true, value: {} };
  let text = raw;
  if (raw.startsWith('@')) {
    try {
      text = readFileSync(raw.slice(1), 'utf8');
    } catch {
      return { ok: false };
    }
  }
  try {
    return { ok: true, value: JSON.parse(text) };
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

/** Reads the --body-file text from a file, or from stdin for `-`. */
async function readBodyFile(source: string, context: CliContext): Promise<{ ok: true; text: string } | { ok: false; message: string }> {
  if (source === '-') {
    if (context.readStdin === undefined || context.stdinIsTTY === true) return { ok: false, message: '--body-file - needs piped rule text.' };
    return { ok: true, text: await context.readStdin() };
  }
  try {
    return { ok: true, text: readFileSync(source, 'utf8') };
  } catch {
    return { ok: false, message: `--body-file could not read ${source}.` };
  }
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

/** `rules list` pages through the list; a terminal is asked for the next page (CLI-84). */
async function ruleList(argv: string[], context: CliContext, cursorOverride?: string): Promise<number> {
  const parsed = parse(argv, {
    ...jsonFlag,
    type: { type: 'string' },
    status: { type: 'string', multiple: true },
    search: { type: 'string' },
    'namespace-id': { type: 'string' },
    'parent-id': { type: 'string' },
    'opengreptile-generated': { type: 'boolean' },
    'no-opengreptile-generated': { type: 'boolean' },
    'page-size': { type: 'string' },
    cursor: { type: 'string' },
  });
  if (!parsed || parsed.positionals.length !== 0) return usage(context, listUsage);
  if (parsed.values['opengreptile-generated'] === true && parsed.values['no-opengreptile-generated'] === true) {
    return usage(context, '--opengreptile-generated and --no-opengreptile-generated are exclusive.');
  }
  // CLI-140: each status matches in any letter case and is sent in the server's uppercase form.
  const requested = (parsed.values.status ?? []).map((status) => matchChoice(status, listStatuses));
  if (requested.some((status) => status === undefined)) return usage(context, `--status must be one of ${listStatuses.join(', ')}.`);
  const pageSize = pageSizeOf(parsed.values['page-size']);
  if (pageSize === undefined) return usage(context, '--page-size must be a positive integer.');
  const statuses = parsed.values.status === undefined ? defaultListStatuses : requested.filter((status) => status !== undefined);
  const openGreptileGenerated = parsed.values['opengreptile-generated'] === true ? 'true' : parsed.values['no-opengreptile-generated'] === true ? 'false' : undefined;
  const parentId = parsed.values['parent-id'];
  let cursor = cursorOverride ?? parsed.values.cursor;
  const items: Rule[] = [];
  let nextCursor: string | null;
  // The server cannot filter to top-level rules, so keep reading pages until one holds a top-level rule or the list ends.
  // A --parent-id listing is the children themselves, so nothing is dropped.
  do {
    const result = await apiGet(context, '/v1/custom-rules', {
      type: parsed.values.type,
      status: statuses,
      search: parsed.values.search,
      namespaceId: parsed.values['namespace-id'],
      parentId,
      openGreptileGenerated,
      cursor,
      pageSize,
    });
    if (!result.ok) return fail(result, context);
    const page = result.body as RulePage;
    items.push(...page.items.filter((rule) => parentId !== undefined || rule.parentId === null));
    nextCursor = page.nextCursor;
    cursor = page.nextCursor ?? undefined;
  } while (items.length === 0 && nextCursor !== null);
  if (parsed.values.json) {
    printJson(context, { items, nextCursor });
    return 0;
  }
  printRules(context, items);
  if (nextCursor !== null && (await askForNextPage(context, 'rules', nextPageCommand('opengreptile rules list', argv), nextCursor))) {
    return ruleList(argv, context, nextCursor);
  }
  return 0;
}

async function ruleGet(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, jsonFlag);
  const id = parsed?.positionals[0];
  if (!parsed || id === undefined || parsed.positionals.length !== 1) return usage(context, getUsage);
  const result = await apiGet(context, `/v1/custom-rules/${encodeURIComponent(id)}`);
  if (!result.ok) return fail(result, context);
  if (parsed.values.json) printJson(context, result.body);
  else printRuleDetail(context, result.body as Rule);
  return 0;
}

async function ruleCreate(argv: string[], context: CliContext): Promise<number> {
  const parsed = parse(argv, {
    ...jsonFlag,
    ...dryRunFlag,
    body: { type: 'string' },
    'body-file': { type: 'string' },
    input: { type: 'string' },
    status: { type: 'string' },
    scopes: { type: 'string' },
    'namespace-id': { type: 'string' },
  });
  if (!parsed || parsed.positionals.length !== 0) return usage(context, createUsage);
  const { body, input, status } = parsed.values;
  let payload: Record<string, unknown>;
  if (input !== undefined) {
    // --input is the whole REST body, so a field flag beside it would be ambiguous.
    const fieldsGiven = [body, parsed.values['body-file'], status, parsed.values.scopes, parsed.values['namespace-id']].some((value) => value !== undefined);
    if (fieldsGiven) return usage(context, '--input cannot be combined with --body, --body-file, --status, --scopes or --namespace-id.');
    const document = await readInput(input, context);
    if (!document.ok) return usage(context, document.message);
    payload = document.value;
    // CLI-119: the CLI creates custom instruction rules only; pattern rules are made in the dashboard.
    if ((payload.type !== undefined && payload.type !== 'CUSTOM_INSTRUCTION') || (payload.parentId !== undefined && payload.parentId !== null)) {
      return usage(context, 'rules create makes CUSTOM_INSTRUCTION rules only; create PATTERN rules in the dashboard.');
    }
  } else {
    if (body !== undefined && parsed.values['body-file'] !== undefined) return usage(context, '--body and --body-file are exclusive.');
    let text: string | undefined = body;
    if (text === undefined && parsed.values['body-file'] !== undefined) {
      const read = await readBodyFile(parsed.values['body-file'], context);
      if (!read.ok) return usage(context, read.message);
      text = read.text;
    }
    if (text === undefined) return usage(context, createUsage);
    if (Buffer.byteLength(text) > maxBodyBytes) return usage(context, `The rule body must be at most ${maxBodyBytes.toLocaleString('en-US')} UTF-8 bytes.`);
    const createStatus = status === undefined ? undefined : matchChoice(status, createStatuses);
    if (status !== undefined && createStatus === undefined) return usage(context, `--status must be one of ${createStatuses.join(', ')}.`);
    const scopes = scopesFlag(parsed.values.scopes);
    if (!scopes.ok) return usage(context, '--scopes must be valid JSON or none.');
    payload = {
      body: text,
      ...(createStatus === undefined ? {} : { status: createStatus }),
      ...(scopes.value === undefined ? {} : { scopes: scopes.value }),
      ...namespacePayload(parsed.values['namespace-id']),
    };
  }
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
    const updateStatus = status === undefined ? undefined : matchChoice(status, updateStatuses);
    if (status !== undefined && updateStatus === undefined) return usage(context, `--status must be one of ${updateStatuses.join(', ')}.`);
    const scopes = scopesFlag(parsed.values.scopes);
    if (!scopes.ok) return usage(context, '--scopes must be valid JSON or none.');
    payload = {
      ...(parsed.values.body === undefined ? {} : { body: parsed.values.body }),
      ...(updateStatus === undefined ? {} : { status: updateStatus }),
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

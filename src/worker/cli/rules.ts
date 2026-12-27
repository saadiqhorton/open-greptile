import { parseArgs, type ParseArgsConfig } from 'node:util';
import { apiGet, printJson } from './remote.ts';
import type { CliCommand, CliContext } from './context.ts';

type Rule = { id: string; type: string; body: string; status: string; namespaceId: string | null; parentId: string | null; childCount: number };

function usage(context: CliContext, text: string): number {
  context.stderr(`${text}\n`);
  return 2;
}

function parse<const Options extends NonNullable<ParseArgsConfig['options']>>(argv: string[], options: Options) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true });
  } catch {
    return undefined;
  }
}

/** `opengreptile rules [list] [--type T] [--status S]... [--search TEXT] [--namespace-id ID] [--cursor C] [--json]`. */
export const rulesCommand: CliCommand = async (argv, context) => {
  const listing = argv[0] === 'list' ? argv.slice(1) : argv;
  const parsed = parse(listing, {
    json: { type: 'boolean' },
    type: { type: 'string' },
    status: { type: 'string', multiple: true },
    search: { type: 'string' },
    'namespace-id': { type: 'string' },
    cursor: { type: 'string' },
  });
  if (!parsed || parsed.positionals.length !== 0) {
    return usage(context, 'usage: opengreptile rules [list] [--type T] [--status S]... [--search TEXT] [--namespace-id ID] [--cursor C] [--json]');
  }
  const result = await apiGet(context, '/v1/custom-rules', {
    type: parsed.values.type,
    status: parsed.values.status,
    search: parsed.values.search,
    namespaceId: parsed.values['namespace-id'],
    cursor: parsed.values.cursor,
  });
  if (!result.ok) {
    context.stderr(`${result.message}\n`);
    return 1;
  }
  const page = result.body as { items: Rule[]; nextCursor: string | null };
  if (parsed.values.json) {
    printJson(context, page);
    return 0;
  }
  context.stdout('ID\tTYPE\tSTATUS\tBODY\n');
  for (const rule of page.items) context.stdout(`${rule.id}\t${rule.type}\t${rule.status}\t${rule.body}\n`);
  if (page.nextCursor !== null) context.stderr(`More rules available. Next page: opengreptile rules --cursor ${page.nextCursor}\n`);
  return 0;
};

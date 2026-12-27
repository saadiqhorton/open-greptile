import { parseArgs, type ParseArgsConfig } from 'node:util';
import { apiGet, printJson } from './remote.ts';
import type { CliCommand, CliContext } from './context.ts';

type Repository = { id: string; owner: string; name: string; fullName: string; remoteUrl: string };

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

/** `opengreptile settings repositories list [--remote-url URL] [--cursor C] [--json]` and `... get <ID> [--json]`. */
export const repositoriesCommand: CliCommand = async (argv, context) => {
  const [subcommand, ...rest] = argv;
  if (subcommand === 'list') {
    const parsed = parse(rest, { json: { type: 'boolean' }, 'remote-url': { type: 'string' }, cursor: { type: 'string' } });
    if (!parsed || parsed.positionals.length !== 0) return usage(context, 'usage: opengreptile settings repositories list [--remote-url URL] [--cursor C] [--json]');
    const result = await apiGet(context, '/v1/repositories', { remoteUrl: parsed.values['remote-url'], cursor: parsed.values.cursor });
    if (!result.ok) {
      context.stderr(`${result.message}\n`);
      return 1;
    }
    const page = result.body as { items: Repository[]; nextCursor: string | null };
    if (parsed.values.json) {
      printJson(context, page);
      return 0;
    }
    context.stdout('ID\tFULL NAME\tREMOTE URL\n');
    for (const repository of page.items) context.stdout(`${repository.id}\t${repository.fullName}\t${repository.remoteUrl}\n`);
    if (page.nextCursor !== null) context.stderr(`More repositories available. Next page: opengreptile settings repositories list --cursor ${page.nextCursor}\n`);
    return 0;
  }
  if (subcommand === 'get') {
    const parsed = parse(rest, { json: { type: 'boolean' } });
    const id = parsed?.positionals[0];
    if (!parsed || id === undefined || parsed.positionals.length !== 1) return usage(context, 'usage: opengreptile settings repositories get <ID> [--json]');
    const result = await apiGet(context, `/v1/repositories/${encodeURIComponent(id)}`);
    if (!result.ok) {
      context.stderr(`${result.message}\n`);
      return 1;
    }
    if (parsed.values.json) {
      printJson(context, result.body);
      return 0;
    }
    const repository = result.body as Repository;
    context.stdout(`${repository.id}\t${repository.fullName}\t${repository.remoteUrl}\n`);
    return 0;
  }
  return usage(context, 'usage: opengreptile settings repositories list|get');
};

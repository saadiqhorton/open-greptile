import type { CliContext } from './context.ts';

/**
 * CLI-84: a paged list asks for the next page only when stdin and stdout are both terminals. Enter fetches it and q stops.
 * Anywhere else nothing is asked; the next-page command goes to stderr and the list stops after the current page.
 * Returns true when the caller should fetch the next page.
 */
export async function askForNextPage(context: CliContext, noun: string, nextCommand: string, nextCursor: string): Promise<boolean> {
  if (context.isTTY && context.stdinIsTTY === true && context.ask !== undefined) {
    const answer = await context.ask(`More ${noun} available. Enter for next page, q to quit: `);
    return answer.trim().toLowerCase() !== 'q';
  }
  context.stderr(`More ${noun} available. Next page: ${nextCommand} --cursor ${nextCursor}\n`);
  return false;
}

/** The same list command without its old cursor, so the next-page hint keeps the filters the cursor belongs to. */
export function nextPageCommand(command: string, argv: string[]): string {
  const kept = argv.filter((arg, index) => arg !== '--cursor' && argv[index - 1] !== '--cursor' && !arg.startsWith('--cursor='));
  return [command, ...kept.map((arg) => (/^[\w./:@=-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))].join(' ');
}

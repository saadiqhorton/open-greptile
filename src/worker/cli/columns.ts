import type { CliContext } from './context.ts';

/**
 * CLI-107: a listing row is cut to the terminal width only when stdout is a terminal. Piped output keeps every
 * value whole, so scripts never receive a shortened field.
 */
export function fitRow(row: string, context: CliContext): string {
  const width = context.columns;
  if (!context.isTTY || width === undefined || width < 2) return row;
  const characters = [...row];
  if (characters.length <= width) return row;
  return `${characters.slice(0, width - 1).join('')}…`;
}

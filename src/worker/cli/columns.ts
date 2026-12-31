import type { CliContext } from './context.ts';

const TAB_STOP = 8;

/**
 * CLI-107: a listing row is cut to the terminal width only when stdout is a terminal. Piped output keeps every
 * value whole, so scripts never receive a shortened field. A tab moves the cursor to the next eight-column stop,
 * so the width is measured in screen columns rather than characters.
 */
export function fitRow(row: string, context: CliContext): string {
  const width = context.columns;
  if (!context.isTTY || width === undefined || width < 2) return row;
  let column = 0;
  let kept = '';
  for (const character of row) {
    const next = character === '\t' ? column + TAB_STOP - (column % TAB_STOP) : column + 1;
    if (next > width) return `${trimTo(kept, column, width - 1)}…`;
    kept += character;
    column = next;
  }
  return row;
}

/** Drops characters from the end of a row until it occupies at most `limit` columns, leaving room for the ellipsis. */
function trimTo(text: string, columns: number, limit: number): string {
  const characters = [...text];
  let used = columns;
  while (characters.length > 0 && used > limit) {
    characters.pop();
    used = screenColumns(characters);
  }
  return characters.join('');
}

function screenColumns(characters: string[]): number {
  let column = 0;
  for (const character of characters) column = character === '\t' ? column + TAB_STOP - (column % TAB_STOP) : column + 1;
  return column;
}

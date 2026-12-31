import type { FindingStateRow } from './types.ts';

/**
 * The stored state of one review comment. Two comments can share a file and title, so the thread opened on the same
 * line wins; a row stored without a line still matches by file and title.
 */
export function matchingState(rows: FindingStateRow[], finding: { path: string; title: string; line: number }): FindingStateRow | undefined {
  const key = `${finding.path}:${finding.title}`.toLowerCase();
  const same = rows.filter((row) => `${row.path}:${row.title}`.toLowerCase() === key);
  return same.find((row) => row.line === finding.line) ?? same.find((row) => row.line === undefined);
}

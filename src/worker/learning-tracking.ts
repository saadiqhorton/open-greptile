import { repoKey, type FindingStateRow } from './types.ts';
import { listFeedbackVotes, listFindingStates } from './store.ts';

/** Per-category learning counts for one repository, read from the stored finding rows and feedback votes (LEARN-11). */
export type CategoryLearning = {
  category: string;
  /** Findings the bot posted in this category, counted once per discussion URL. */
  made: number;
  /** Findings whose state is `addressed`. */
  addressed: number;
  /** Findings that have at least one thumbs reaction from maintainers. */
  reacted: number;
};

export const uncategorized = 'uncategorized';

/**
 * Counts per finding category. Rows still keyed by a `pending:` placeholder are left out: the
 * same finding is stored again under its real discussion URL once GitHub accepts the review,
 * so counting both would count it twice. Categories are sorted by `made`, then by name.
 */
export function categoryLearning(
  rows: ReadonlyArray<Pick<FindingStateRow, 'url' | 'category' | 'state'>>,
  reactedUrls: ReadonlySet<string>,
): CategoryLearning[] {
  const totals = new Map<string, CategoryLearning>();
  for (const row of rows) {
    if (row.url.startsWith('pending:')) continue;
    const category = row.category?.trim() || uncategorized;
    const total = totals.get(category) ?? { category, made: 0, addressed: 0, reacted: 0 };
    total.made += 1;
    if (row.state === 'addressed') total.addressed += 1;
    if (reactedUrls.has(row.url)) total.reacted += 1;
    totals.set(category, total);
  }
  return [...totals.values()].sort((a, b) => b.made - a.made || a.category.localeCompare(b.category));
}

/** The per-category counts for `owner/repo`, from the stored finding states and thumbs votes. */
export function categoryLearningFor(owner: string, repo: string): CategoryLearning[] {
  const reacted = new Set(listFeedbackVotes(owner, repo).map((vote) => vote.url));
  return categoryLearning(listFindingStates(repoKey(owner, repo)), reacted);
}

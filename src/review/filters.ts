/**
 * Per-pull-request filters (P2-03).
 *
 * `.opengreptile/config.json` can skip a pull request before any review work. The
 * patterns follow the same shape as `ignorePatterns`: a match means "do not
 * review", `*`, `?` and `{a,b}` are wildcards, and a leading `!` re-includes a value that
 * an earlier pattern skipped. The last matching pattern in a field wins.
 *
 * The values are pull-request facts, not paths, so `*` also matches a `/` and
 * matching is case-sensitive, the way `.gitignore` is on Linux.
 */
export type FilterField = "labels" | "authors" | "baseBranches" | "title" | "description";

/**
 * The list filters from the top-level contract keys (`disabledLabels`, `labels`,
 * `excludeAuthors`, ...). They are evaluated by `matchListFilters` in policy.ts,
 * which owns their defaults and case-insensitive matching.
 */
export type ListFilterField =
  | "disabledLabels" | "includeLabels" | "excludeAuthors" | "includeAuthors"
  | "excludeBranches" | "includeBranches" | "ignoreKeywords" | "includeKeywords";

export interface PullRequestFacts {
  labels?: string[];
  author?: string;
  baseBranch?: string;
  title?: string;
  description?: string;
}

export type FilterPatterns = Partial<Record<FilterField, string[]>>;

export interface MatchedFilter {
  field: FilterField | ListFilterField;
  /** The pattern that decided the skip, including a leading `!` when it was involved. */
  pattern: string;
  /** The label, author, branch, title or description that matched. */
  value: string;
}

/** Field order decides which reason is reported when more than one filter matches. */
export const filterFields: FilterField[] = ["labels", "authors", "baseBranches", "title", "description"];

/**
 * `*` matches any run of characters, `?` one character, and `{a,b}` either
 * alternative (braces nest; a `{` that never closes is literal). Everything else
 * is literal. The `s` flag matters for a pull-request description, where `*` has
 * to cross line breaks: `*skip-review*` must match a multi-line body.
 */
export function globMatch(pattern: string, value: string) {
  if (!pattern) return false;
  return new RegExp("^" + globSource(pattern) + "$", "s").test(value);
}

/** Regular-expression source for a glob; see `globMatch`. */
function globSource(pattern: string): string {
  // Each open `{` remembers the text before it and the alternatives seen so far.
  const open: { prefix: string; alternatives: string[] }[] = [];
  let source = "";
  for (const character of pattern) {
    if (character === "{") {
      open.push({ prefix: source, alternatives: [] });
      source = "";
    } else if (character === "," && open.length) {
      open[open.length - 1].alternatives.push(source);
      source = "";
    } else if (character === "}" && open.length) {
      const frame = open.pop()!;
      source = frame.prefix + "(?:" + [...frame.alternatives, source].join("|") + ")";
    } else if (character === "*") source += ".*";
    else if (character === "?") source += ".";
    else source += character.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  // Braces still open at the end were literal text, commas included.
  while (open.length) {
    const frame = open.pop()!;
    source = frame.prefix + "\\{" + [...frame.alternatives, source].join(",");
  }
  return source;
}

function valuesFor(field: FilterField, facts: PullRequestFacts): string[] {
  if (field === "labels") return (facts.labels ?? []).filter(Boolean);
  const value = field === "authors" ? facts.author : field === "baseBranches" ? facts.baseBranch : field === "title" ? facts.title : facts.description;
  return value ? [value] : [];
}

/**
 * The skip decision for one field, or undefined when the field keeps the pull
 * request. A negated pattern that matches clears an earlier skip, so
 * `["*", "!ready-for-review"]` skips every label except the one it names.
 */
export function matchField(patterns: readonly string[] | undefined, values: readonly string[]) {
  if (!patterns?.length || !values.length) return undefined;
  let decision: { pattern: string; value: string } | undefined;
  let skipped = false;
  for (const pattern of patterns) {
    const negated = pattern.startsWith("!");
    const glob = negated ? pattern.slice(1) : pattern;
    if (!glob) continue;
    const value = values.find((candidate) => globMatch(glob, candidate));
    if (value === undefined) continue;
    skipped = !negated;
    decision = { pattern, value };
  }
  return skipped ? decision : undefined;
}

export function matchFilter(patterns: FilterPatterns | undefined, facts: PullRequestFacts): MatchedFilter | undefined {
  if (!patterns) return undefined;
  for (const field of filterFields) {
    const match = matchField(patterns[field], valuesFor(field, facts));
    if (match) return { field, ...match };
  }
  return undefined;
}

/** The dashboard line: which rule skipped the pull request. */
export function filterReason(match: MatchedFilter) {
  const labels = {
    labels: "label",
    authors: "author",
    baseBranches: "base branch",
    title: "title",
    description: "description",
    disabledLabels: "excluded label",
    includeLabels: "label not included",
    excludeAuthors: "excluded author",
    includeAuthors: "author not included",
    excludeBranches: "excluded base branch",
    includeBranches: "base branch not included",
    ignoreKeywords: "ignored keyword",
    includeKeywords: "keyword not included",
  } satisfies Record<FilterField | ListFilterField, string>;
  return `${labels[match.field]}: ${match.pattern}`;
}

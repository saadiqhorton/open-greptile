import type { FindingStateRow } from '../worker/types.ts';

/**
 * Derives short preference statements from how earlier findings ended (T03).
 * Input is the worker's finding-state history and the reaction counts it read
 * from GitHub; output is plain English with an evidence count. Only counts,
 * paths, categories and titles feed this, so a statement never carries diff or
 * source text.
 */
export interface PreferenceInput {
  findings: FindingStateRow[];
  feedback: Array<{ title: string; path: string; up: number; down: number }>;
  /** Most statements to emit. Defaults to 8. */
  cap?: number;
}

export interface DerivedPreference {
  key: string;
  statement: string;
  evidence: number;
}

export const defaultPreferenceCap = 8;

/**
 * The area a finding belongs to: its first path segment when the path has one,
 * otherwise its file extension, otherwise the path itself. Findings on
 * `src/api/charge.ts` and `src/api/refund.ts` share the area `src`.
 */
export function findingArea(path: string) {
  const normalized = path.trim().replace(/^\.?\//, '').toLowerCase();
  if (!normalized) return 'other';
  const [segment, ...rest] = normalized.split('/');
  if (rest.length) return segment || 'other';
  return /\.([a-z0-9]+)$/.exec(normalized)?.[1] ?? normalized;
}

/** Plain English for one area, where a negative total means "leave this alone". */
const areaStatement = (area: string, evidence: number) => evidence < 0
  ? `Skip ${area} changes unless they are clearly needed`
  : `Keep reviewing ${area} changes closely`;

/**
 * Builds the statements. A dismissed finding and a finding whose comment was
 * downvoted both count against its area; an addressed finding counts for it; a
 * dismissed finding that carries a category also counts against that comment
 * type. Evidence is summed per key, so one statement covers every finding
 * behind it, and the wording follows the sign of the total: an area with two
 * dismissals and one addressed finding still ends up on the "skip" side.
 *
 * Statements are ordered by evidence count, strongest first, and capped. A
 * large negative count (a type maintainers keep rejecting) is as strong a
 * signal as a large positive one, so the sort compares absolute counts.
 */
export function derivePreferences(input: PreferenceInput): DerivedPreference[] {
  const cap = Math.max(0, Math.trunc(input.cap ?? defaultPreferenceCap));
  if (cap === 0) return [];
  const areas = new Map<string, number>();
  const types = new Map<string, number>();
  const bump = (map: Map<string, number>, key: string, delta: number) => {
    if (delta !== 0) map.set(key, (map.get(key) ?? 0) + delta);
  };

  for (const finding of input.findings) {
    if (finding.state === 'dismissed') {
      bump(areas, findingArea(finding.path), -1);
      const type = finding.category?.trim().toLowerCase();
      if (type) bump(types, type, -1);
    } else if (finding.state === 'addressed') {
      bump(areas, findingArea(finding.path), 1);
    }
  }

  // Reactions are the other signal: maintainers vote a thread down when the
  // finding was noise, and up when it was worth keeping, so an upvote counts
  // for the area and a downvote against it.
  for (const vote of input.feedback) {
    bump(areas, findingArea(vote.path), vote.up - vote.down);
  }

  const statements: DerivedPreference[] = [
    ...[...areas].map(([area, evidence]) => ({ key: `area:${area}`, statement: areaStatement(area, evidence), evidence })),
    ...[...types].map(([type, evidence]) => ({ key: `type:${type}`, statement: `Raise fewer ${type} comments`, evidence })),
  ];
  return statements
    .filter((preference) => preference.evidence !== 0)
    .sort((a, b) => Math.abs(b.evidence) - Math.abs(a.evidence) || a.key.localeCompare(b.key))
    .slice(0, cap);
}

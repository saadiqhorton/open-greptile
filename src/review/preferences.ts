import type { FindingStateRow } from '../worker/types.ts';
import { normalizeSeverity } from './severity.ts';

export interface PreferenceInput {
  findings: FindingStateRow[];
  /** Reactions per bot comment; `url` joins a vote to the finding it rates. */
  feedback: Array<{ url?: string; title: string; path: string; up: number; down: number }>;
  /** Most statements to emit. Defaults to 8. */
  cap?: number;
  /** Ignores of one comment type inside the learning window that suppress it. Defaults to 3. */
  ignoreThreshold?: number;
}

export interface DerivedPreference {
  key: string;
  statement: string;
  evidence: number;
}

/** Which posted comments the learned preferences stop the bot from making. */
export interface LearnedSuppression {
  /** Normalised comment types (categories) that must not be posted. */
  types: ReadonlySet<string>;
  /** Normalised titles (patterns) that must not be posted. */
  patterns: ReadonlySet<string>;
}

export const defaultPreferenceCap = 8;
export const defaultIgnoreThreshold = 3;
/** Signals older than this, measured back from the newest observation, stop counting. */
export const learningWindowMs = 21 * 24 * 60 * 60 * 1000;

/** Categories no learned preference may suppress. */
const protectedCategories: Record<string, true> = {
  logic: true, security: true, 'memory leak': true, 'infinite loop': true, 'null pointer': true, 'data validation': true,
};
/** Nitpick categories: suppressed only after consistent ignores, never by a single thumbs-down. */
const nitpickCategories: Record<string, true> = {
  style: true, formatting: true, 'import organization': true, documentation: true, naming: true, 'code organization': true,
};

const normalizeCategory = (category: string | undefined) => category?.trim().toLowerCase() || undefined;
const slug = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 80);

/** True for a finding a learned preference may never suppress: any P0, and the protected categories. */
export function isSuppressionExempt(finding: { category?: string; severity?: string }): boolean {
  if (normalizeSeverity(finding.severity) === 'P0') return true;
  const category = normalizeCategory(finding.category);
  return category !== undefined && protectedCategories[category] === true;
}

/** Type and pattern rows are re-derived from the current history on every run. */
export const isRederivedKey = (key: string): boolean => key.startsWith('type:') || key.startsWith('pattern:');

export function findingArea(path: string): string {
  const parts = path.split('/').filter(Boolean);
  if (parts.length > 1) return parts[0];
  const name = parts[0] ?? '';
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(dot + 1) : name).toLowerCase() || 'other';
}

function areaStatement(area: string, evidence: number): string {
  if (evidence < 0) return `Skip ${area} changes unless they are clearly needed`;
  return `Keep reviewing ${area} changes closely`;
}

interface Signals {
  areas: Map<string, number>;
  types: Map<string, number>;
  /** Dismissed findings per category inside the window. */
  ignores: Map<string, number>;
  thumbsUp: Map<string, number>;
  thumbsDown: Map<string, number>;
  /** Net thumbs per normalised title, with the title as first written. */
  patterns: Map<string, { title: string; net: number }>;
}

function learnFrom(input: PreferenceInput): Signals {
  const byUrl = new Map(input.findings.map((finding) => [finding.url, finding]));
  const newest = input.findings.reduce((latest, finding) => Math.max(latest, finding.observedAt), 0);
  const windowStart = newest - learningWindowMs;
  const signals: Signals = {
    areas: new Map(), types: new Map(), ignores: new Map(), thumbsUp: new Map(), thumbsDown: new Map(), patterns: new Map(),
  };
  const add = (map: Map<string, number>, key: string, delta: number) => {
    if (delta !== 0) map.set(key, (map.get(key) ?? 0) + delta);
  };

  for (const finding of input.findings) {
    if (finding.observedAt < windowStart) continue;
    const category = normalizeCategory(finding.category);
    if (finding.state === 'dismissed') {
      add(signals.areas, findingArea(finding.path), -1);
      if (category) {
        add(signals.types, category, -1);
        add(signals.ignores, category, 1);
      }
    } else if (finding.state === 'addressed') {
      add(signals.areas, findingArea(finding.path), 1);
    }
  }

  for (const vote of input.feedback) {
    const rated = vote.url === undefined ? undefined : byUrl.get(vote.url);
    if (rated && rated.observedAt < windowStart) continue;
    const delta = vote.up - vote.down;
    add(signals.areas, findingArea(vote.path), delta);
    const category = normalizeCategory(rated?.category);
    if (category) {
      add(signals.types, category, delta);
      add(signals.thumbsUp, category, vote.up);
      add(signals.thumbsDown, category, vote.down);
    }
    if (!isSuppressionExempt({ category: rated?.category, severity: rated?.severity })) {
      const title = vote.title.trim().toLowerCase();
      const pattern = signals.patterns.get(title) ?? { title: vote.title.trim(), net: 0 };
      pattern.net += delta;
      signals.patterns.set(title, pattern);
    }
  }
  return signals;
}

function suppressedType(category: string, signals: Signals, threshold: number): boolean {
  if (protectedCategories[category] === true) return false;
  if ((signals.ignores.get(category) ?? 0) >= threshold) return true;
  // A lone thumbs-down suppresses a comment type, but nitpick types need consistent ignores.
  return nitpickCategories[category] !== true
    && (signals.thumbsDown.get(category) ?? 0) > 0
    && (signals.thumbsUp.get(category) ?? 0) === 0;
}

function suppressionOf(signals: Signals, threshold: number): LearnedSuppression {
  const types = new Set<string>();
  for (const category of [...signals.ignores.keys(), ...signals.thumbsDown.keys()]) {
    if (suppressedType(category, signals, threshold)) types.add(category);
  }
  const patterns = new Set<string>();
  for (const [title, pattern] of signals.patterns) {
    if (pattern.net < 0) patterns.add(title);
  }
  return { types, patterns };
}

/** Comment types and titles the learned history says the bot should stop posting. */
export function learnedSuppression(input: PreferenceInput): LearnedSuppression {
  return suppressionOf(learnFrom(input), input.ignoreThreshold ?? defaultIgnoreThreshold);
}

/** Drops the findings a learned suppression covers. P0 and protected findings always survive. */
export function withoutSuppressed<T extends { title: string; category?: string; severity?: string }>(
  findings: T[],
  suppression: LearnedSuppression,
): T[] {
  return findings.filter((finding) => {
    if (isSuppressionExempt(finding)) return true;
    const category = normalizeCategory(finding.category);
    const suppressed = (category !== undefined && suppression.types.has(category))
      || suppression.patterns.has(finding.title.trim().toLowerCase());
    return !suppressed;
  });
}

export function derivePreferences(input: PreferenceInput): DerivedPreference[] {
  const cap = Math.max(0, Math.trunc(input.cap ?? defaultPreferenceCap));
  if (cap === 0) return [];
  const threshold = input.ignoreThreshold ?? defaultIgnoreThreshold;
  const signals = learnFrom(input);
  const suppression = suppressionOf(signals, threshold);
  const statements: DerivedPreference[] = [];

  for (const [area, evidence] of signals.areas) {
    if (evidence !== 0) statements.push({ key: `area:${area}`, statement: areaStatement(area, evidence), evidence });
  }

  const categories = new Set([...signals.types.keys(), ...suppression.types]);
  for (const category of categories) {
    const evidence = signals.types.get(category) ?? 0;
    const key = `type:${slug(category)}`;
    if (suppression.types.has(category)) {
      statements.push({ key, statement: `Do not raise ${category} comments unless they are P0`, evidence });
    } else if (evidence > 0) {
      statements.push({ key, statement: `Keep raising ${category} comments`, evidence });
    } else if (evidence < 0 && protectedCategories[category] !== true) {
      statements.push({ key, statement: `Raise fewer ${category} comments`, evidence });
    }
  }

  for (const title of suppression.patterns) {
    const pattern = signals.patterns.get(title);
    if (!pattern) continue;
    statements.push({
      key: `pattern:${slug(title)}`,
      statement: `Do not raise comments like "${pattern.title}" unless they are P0`,
      evidence: pattern.net,
    });
  }

  return statements
    .sort((a, b) => Math.abs(b.evidence) - Math.abs(a.evidence) || a.key.localeCompare(b.key))
    .slice(0, cap);
}

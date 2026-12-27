import { describe, expect, it } from 'vitest';
import type { FindingStateRow } from '../worker/types.ts';
import { derivePreferences, learnedSuppression, learningWindowMs, withoutSuppressed } from './preferences.ts';

function finding(overrides: Partial<FindingStateRow> = {}): FindingStateRow {
  return {
    url: 'https://github.com/acme/app/pull/7#discussion_r1',
    path: 'src/charge.ts',
    title: 'Retry is unsafe',
    resolved: false,
    lineChanged: false,
    state: 'open',
    observedAt: 1,
    ...overrides,
  };
}

function dismissed(count: number, overrides: Partial<FindingStateRow> = {}): FindingStateRow[] {
  return Array.from({ length: count }, (_, index) => finding({
    url: `https://github.com/acme/app/pull/7#discussion_r${index + 1}`,
    path: `src/file${index}.ts`,
    title: `Finding ${index}`,
    state: 'dismissed',
    ...overrides,
  }));
}

describe('learned preference rules', () => {
  it('LEARN-1 a thumbs-up teaches its comment type to keep being raised', () => {
    const input = {
      findings: [finding({ url: 'u1', title: 'Off by one', category: 'syntax', severity: 'P1' })],
      feedback: [{ url: 'u1', title: 'Off by one', path: 'src/charge.ts', up: 2, down: 0 }],
    };

    expect(derivePreferences(input)).toContainEqual({ key: 'type:syntax', statement: 'Keep raising syntax comments', evidence: 2 });
    expect(learnedSuppression(input).types.has('syntax')).toBe(false);
  });

  it('LEARN-2 a single thumbs-down suppresses its comment type and never a P0', () => {
    const input = {
      findings: [finding({ url: 'u1', title: 'Missing await', category: 'syntax', severity: 'P1' })],
      feedback: [{ url: 'u1', title: 'Missing await', path: 'src/charge.ts', up: 0, down: 1 }],
    };
    const suppression = learnedSuppression(input);

    expect(suppression.types.has('syntax')).toBe(true);
    expect(derivePreferences(input)).toContainEqual(expect.objectContaining({
      key: 'type:syntax',
      statement: 'Do not raise syntax comments unless they are P0',
    }));

    const posted = withoutSuppressed([
      { title: 'Missing await', category: 'syntax', severity: 'P1' },
      { title: 'Missing await', category: 'syntax', severity: 'P0' },
    ], suppression);
    expect(posted).toEqual([{ title: 'Missing await', category: 'syntax', severity: 'P0' }]);
  });

  it('LEARN-5 three ignores suppress a comment type and two do not', () => {
    expect(learnedSuppression({ findings: dismissed(2, { category: 'syntax', severity: 'P1' }), feedback: [] }).types.has('syntax')).toBe(false);

    const three = { findings: dismissed(3, { category: 'syntax', severity: 'P1' }), feedback: [] };
    expect(learnedSuppression(three).types.has('syntax')).toBe(true);
    expect(withoutSuppressed([{ title: 'New finding', category: 'syntax', severity: 'P1' }], learnedSuppression(three))).toEqual([]);
  });

  it('LEARN-6 nitpick types need consistent ignores, not a single thumbs-down', () => {
    expect(learnedSuppression({ findings: dismissed(2, { category: 'style', severity: 'P2' }), feedback: [] }).types.has('style')).toBe(false);
    expect(learnedSuppression({ findings: dismissed(3, { category: 'style', severity: 'P2' }), feedback: [] }).types.has('style')).toBe(true);

    const oneDownvote = {
      findings: [finding({ url: 'u1', title: 'Rename variable', category: 'style', severity: 'P2' })],
      feedback: [{ url: 'u1', title: 'Rename variable', path: 'src/charge.ts', up: 0, down: 1 }],
    };
    expect(learnedSuppression(oneDownvote).types.has('style')).toBe(false);
  });

  it('LEARN-7 logic findings are never suppressed, however often they were dismissed', () => {
    const input = {
      findings: dismissed(6, { category: 'logic', severity: 'P1' }),
      feedback: [{ url: 'https://github.com/acme/app/pull/7#discussion_r1', title: 'Finding 0', path: 'src/file0.ts', up: 0, down: 4 }],
    };
    const suppression = learnedSuppression(input);

    expect(suppression.types.has('logic')).toBe(false);
    expect(withoutSuppressed([{ title: 'Null dereference', category: 'logic', severity: 'P1' }], suppression)).toHaveLength(1);
    expect(derivePreferences(input).map(({ statement }) => statement).join('\n')).not.toMatch(/logic/);
  });

  it('LEARN-8 a P0 finding is posted even when its comment type was ignored', () => {
    const input = { findings: dismissed(3, { category: 'syntax', severity: 'P1' }), feedback: [] };
    const suppression = learnedSuppression(input);
    expect(suppression.types.has('syntax')).toBe(true);

    const posted = withoutSuppressed([
      { title: 'Critical crash', category: 'syntax', severity: 'P0' },
      { title: 'Legacy critical', category: 'syntax', severity: 'critical' },
      { title: 'Minor', category: 'syntax', severity: 'P1' },
    ], suppression);
    expect(posted.map((entry) => entry.title)).toEqual(['Critical crash', 'Legacy critical']);
  });

  it('LEARN-10 ignores older than the learning window stop counting', () => {
    const newest = learningWindowMs + 2;
    const stale = dismissed(3, { category: 'syntax', severity: 'P1', observedAt: 1 });
    const recent = finding({ url: 'recent', path: 'src/recent.ts', title: 'Recent', category: 'style', state: 'addressed', observedAt: newest });

    expect(learnedSuppression({ findings: [...stale, recent], feedback: [] }).types.has('syntax')).toBe(false);

    const fresh = dismissed(3, { category: 'syntax', severity: 'P1', observedAt: 2 });
    expect(learnedSuppression({ findings: [...fresh, recent], feedback: [] }).types.has('syntax')).toBe(true);
  });
});

import { describe, expect, it } from 'vitest';
import { categoryLearning } from './learning-tracking.ts';

describe('per-category learning tracking', () => {
  it('LEARN-11 counts made, addressed and reacted findings per category, most made first', () => {
    const rows = [
      { url: 'https://github.com/acme/app/pull/1#r1', category: 'bug', state: 'addressed' as const },
      { url: 'https://github.com/acme/app/pull/1#r2', category: 'bug', state: 'open' as const },
      { url: 'https://github.com/acme/app/pull/2#r3', category: 'style', state: 'dismissed' as const },
    ];
    const reacted = new Set(['https://github.com/acme/app/pull/1#r2', 'https://github.com/acme/app/pull/2#r3']);
    expect(categoryLearning(rows, reacted)).toEqual([
      { category: 'bug', made: 2, addressed: 1, reacted: 1 },
      { category: 'style', made: 1, addressed: 0, reacted: 1 },
    ]);
  });

  it('LEARN-11 leaves out pending placeholder rows and groups rows without a category as uncategorized', () => {
    const rows = [
      { url: 'pending:acme/app#3:null-check:12', category: 'bug', state: 'open' as const },
      { url: 'https://github.com/acme/app/pull/3#r9', state: 'open' as const },
      { url: 'https://github.com/acme/app/pull/3#r10', category: '  ', state: 'addressed' as const },
    ];
    expect(categoryLearning(rows, new Set())).toEqual([
      { category: 'uncategorized', made: 2, addressed: 1, reacted: 0 },
    ]);
  });
});

import { describe, expect, it } from 'vitest';
import type { ReviewResult } from '../../review/types.ts';
import { restReviewOf } from './rest-review.ts';

const baseResult = { summary: 'Looks fine.', confidence: 4, findings: [], outsideDiff: [], verdict: 'PASS' };

describe('CLI review JSON tier', () => {
  it('CLI-86 restReviewOf reports the tier the local run ran at', () => {
    const review = restReviewOf({ ...baseResult, tier: 'PLUS' } as unknown as ReviewResult);
    expect(review.tier).toBe('PLUS');
    expect(review.status).toBe('COMPLETED');
  });

  it('CLI-86 restReviewOf reports BASE when the engine set no tier', () => {
    const review = restReviewOf(baseResult as unknown as ReviewResult);
    expect(review.tier).toBe('BASE');
  });
});

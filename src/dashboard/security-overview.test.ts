import { describe, expect, it } from 'vitest';
import type { SecurityOverviewFinding } from '../worker/analytics-types.ts';
import { readLocation } from './location.ts';
import { reviewLink, shownFinding } from './security-overview.ts';

const finding = (id: string): SecurityOverviewFinding => ({
  id, repository: 'acme/app', number: 7, pullRequest: null, pullRequestTitle: '', path: 'src/a.ts', line: 1, severity: 'P0',
  title: id, body: '', category: 'security', author: '', firstSeenAt: '2026-12-20T10:00:00.000Z', reviewId: `review-${id}`,
});

describe('Security Overview links and selection', () => {
  it('SEC-16 links a finding to its review in this dashboard', () => {
    expect(reviewLink('job-42:0')).toBe('?review=job-42%3A0&tab=review');
    expect(readLocation(reviewLink('job-42'))).toEqual({ page: 'reviews', review: 'job-42', tab: 'review' });
  });

  it('SEC-15 keeps the selected finding and falls back to the most severe one', () => {
    const findings = [finding('a'), finding('b')];
    expect(shownFinding(findings, 'b')?.id).toBe('b');
    expect(shownFinding(findings, 'gone')?.id).toBe('a');
    expect(shownFinding([], undefined)).toBeUndefined();
  });
});

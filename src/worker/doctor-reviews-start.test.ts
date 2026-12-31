import { describe, expect, it } from 'vitest';
import { checkReviewsStarting } from './doctor-checks.ts';

const now = Date.parse('2026-12-30T12:00:00Z');

describe('TRIG-31 reviews-not-starting checklist', () => {
  it('TRIG-31 passes when no reason is found and names what was not checked', () => {
    const result = checkReviewsStarting({ now, repositoryEnabled: true, automatic: { enabled: true } });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('not checked: filters, token expiry, bot access');
  });

  it('TRIG-31 notes a bot that has not commented yet without failing the checklist', () => {
    const result = checkReviewsStarting({ now, botComment: false, repositoryEnabled: true });
    expect(result.ok).toBe(true);
    expect(result.detail).toContain('comment @bot review to start one');
  });

  it('TRIG-31 names a disabled repository as the first reason reviews do not start', () => {
    const result = checkReviewsStarting({
      now, repositoryEnabled: false, automatic: { enabled: false }, tokenExpiresAt: now + 60_000, botAccess: true, filterSkip: undefined,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('2 reasons');
    expect(result.fix).toContain('disabled in Code Review Settings');
    expect(result.fix).toContain('automatic reviews are off');
  });

  it('TRIG-31 names an empty autoReview list as the reason automatic reviews are paused', () => {
    const result = checkReviewsStarting({ now, automatic: { enabled: true, autoReview: [] } });
    expect(result.ok).toBe(false);
    expect(result.fix).toContain('autoReview is an empty list');
  });

  it('TRIG-31 names a filter that skips the pull request', () => {
    const result = checkReviewsStarting({ now, filterSkip: 'author: dependabot[bot]' });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('author: dependabot[bot]');
  });

  it('TRIG-31 names an expired installation token and a missing bot access', () => {
    const result = checkReviewsStarting({ now, tokenExpiresAt: now - 1, botAccess: false });
    expect(result.ok).toBe(false);
    expect(result.fix).toContain('installation token has expired');
    expect(result.fix).toContain('bot cannot access this pull request');
  });
});

import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { analyticsReport, invalidQueryMessage } from './analytics.ts';
import type { Job } from './types.ts';

const now = new Date('2026-12-30T12:00:00Z');
const jobs: Job[] = [];
const noReview = () => undefined;

function messageOf(query: Record<string, string>): string {
  try {
    analyticsReport(jobs, query, now, noReview);
  } catch (error) {
    if (error instanceof z.ZodError) return invalidQueryMessage(error);
    throw error;
  }
  throw new Error('expected the query to be rejected');
}

describe('analytics time range (STAT-11)', () => {
  it('STAT-11 requires startTime and endTime together, and rejects them alongside from or to', () => {
    expect(messageOf({ startTime: '2026-12-01T00:00:00Z' })).toContain('startTime and endTime must be given together');
    expect(messageOf({ endTime: '2026-12-03T00:00:00Z' })).toContain('startTime and endTime must be given together');
    expect(messageOf({ startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-03T00:00:00Z', from: '2026-12-01' }))
      .toContain('cannot be combined with from or to');
  });

  it('STAT-11 requires startTime to be before endTime and a span of at most one year', () => {
    expect(messageOf({ startTime: '2026-12-03T00:00:00Z', endTime: '2026-12-03T00:00:00Z' })).toContain('startTime must be before endTime');
    expect(messageOf({ startTime: '2025-01-01T00:00:00Z', endTime: '2026-01-03T00:00:00Z' })).toContain('must not exceed one year');
    const report = analyticsReport(jobs, { startTime: '2025-01-01T00:00:00Z', endTime: '2026-01-01T00:00:00Z' }, now, noReview);
    expect(report.from).toBe('2025-01-01');
  });

  it('STAT-11 requires ISO 8601 instants with Z or a UTC offset, and a four-digit year in the time zone', () => {
    expect(messageOf({ startTime: '2026-12-01', endTime: '2026-12-03T00:00:00Z' })).toContain('startTime must be an ISO 8601 instant');
    expect(messageOf({ startTime: '2026-12-01T00:00:00', endTime: '2026-12-03T00:00:00Z' })).toContain('startTime must be an ISO 8601 instant');
    expect(messageOf({ startTime: '0999-12-31T23:00:00Z', endTime: '2026-12-03T00:00:00Z' })).toContain('four-digit year');
    // 9999-12-31 23:30 at UTC-01:00 is already 10000-01-01 in UTC, so the year check fails once the zone is applied.
    expect(messageOf({ startTime: '2026-12-01T00:00:00Z', endTime: '9999-12-31T23:30:00-01:00', timeZone: 'UTC' })).toContain('four-digit year');
    expect(messageOf({ startTime: '2026-12-01T00:00:00Z', endTime: '2026-12-03T00:00:00Z', timeZone: 'Mars/Olympus' }))
      .toContain('timeZone must be an IANA time zone name');
  });

  it('STAT-11 reads startTime and endTime as calendar days in the requested time zone', () => {
    const tokyo = analyticsReport(jobs, { startTime: '2026-12-01T00:30:00+09:00', endTime: '2026-12-03T00:00:00Z', timeZone: 'Asia/Tokyo' }, now, noReview);
    expect(tokyo.from).toBe('2026-12-01');
    expect(tokyo.to).toBe('2026-12-03');
    const utc = analyticsReport(jobs, { startTime: '2026-12-01T00:30:00+09:00', endTime: '2026-12-03T00:00:00Z' }, now, noReview);
    expect(utc.from).toBe('2026-11-30');
  });

  it('STAT-11 keeps the default range when neither startTime nor endTime is given', () => {
    const report = analyticsReport(jobs, {}, now, noReview);
    expect(report.to).toBe('2026-12-30');
    expect(report.from).toBe('2026-12-01');
  });
});

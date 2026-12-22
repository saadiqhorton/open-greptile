import { describe, expect, it } from 'vitest';
import type { Job } from './types.ts';
import {
  formatAge, isPossiblyStuck, isWorkerArgv, jobAgeMs, portFromEnviron, resolvePublicUrl, selectJobs, splitNul, stuckAfterMs,
  uptimeFromStat,
} from './status.ts';

const minute = 60_000;
const now = Date.UTC(2026, 11, 22, 12, 0, 0);

function job(overrides: Partial<Job>): Job {
  return {
    id: 'job',
    generation: 1,
    owner: 'acme',
    repo: 'widgets',
    number: 1,
    head: 'abc',
    installationId: 1,
    status: 'completed',
    createdAt: now - 60 * minute,
    ...overrides,
  };
}

describe('formatAge', () => {
  it('uses seconds, minutes, hours and days at their boundaries', () => {
    expect(formatAge(0)).toBe('0s');
    expect(formatAge(59_999)).toBe('59s');
    expect(formatAge(60_000)).toBe('1m');
    expect(formatAge(59 * minute + 59_999)).toBe('59m');
    expect(formatAge(60 * minute)).toBe('1h 0m');
    expect(formatAge(23 * 60 * minute + 59 * minute)).toBe('23h 59m');
    expect(formatAge(24 * 60 * minute)).toBe('1d 0h');
    expect(formatAge(50 * 60 * minute)).toBe('2d 2h');
  });

  it('reads negative or non-finite input (clock skew) as zero', () => {
    expect(formatAge(-5_000)).toBe('0s');
    expect(formatAge(Number.NaN)).toBe('0s');
    expect(formatAge(Number.POSITIVE_INFINITY)).toBe('0s');
  });
});

describe('stuck detection', () => {
  it('is not stuck at exactly the threshold, and is stuck one millisecond past it', () => {
    const atThreshold = job({ status: 'running', updatedAt: now - stuckAfterMs });
    const past = job({ status: 'running', updatedAt: now - stuckAfterMs - 1 });
    expect(stuckAfterMs).toBe(15 * minute);
    expect(isPossiblyStuck(atThreshold, now)).toBe(false);
    expect(isPossiblyStuck(past, now)).toBe(true);
  });

  it('only flags running jobs, and measures from updatedAt before createdAt', () => {
    const oldQueued = job({ status: 'queued', createdAt: now - 60 * minute });
    expect(isPossiblyStuck(oldQueued, now)).toBe(false);
    const recentlyTouched = job({ status: 'running', createdAt: now - 60 * minute, updatedAt: now - minute });
    expect(jobAgeMs(recentlyTouched, now)).toBe(minute);
    expect(isPossiblyStuck(recentlyTouched, now)).toBe(false);
    const untouched = job({ status: 'running', createdAt: now - 20 * minute });
    expect(isPossiblyStuck(untouched, now)).toBe(true);
  });
});

describe('resolvePublicUrl', () => {
  it('prefers PUBLIC_URL exactly as given', () => {
    expect(resolvePublicUrl({ PUBLIC_URL: ' https://review.example.com/x ', DASHBOARD_ALLOWED_HOSTS: 'other.example.com' }))
      .toBe('https://review.example.com/x');
  });

  it('falls back to https on the first DASHBOARD_ALLOWED_HOSTS entry', () => {
    expect(resolvePublicUrl({ DASHBOARD_ALLOWED_HOSTS: ' first.example.com , second.example.com' })).toBe('https://first.example.com/');
    expect(resolvePublicUrl({ DASHBOARD_ALLOWED_HOSTS: ',, second.example.com' })).toBe('https://second.example.com/');
  });

  it('returns undefined when neither is set, or both are blank', () => {
    expect(resolvePublicUrl({})).toBeUndefined();
    expect(resolvePublicUrl({ PUBLIC_URL: '   ', DASHBOARD_ALLOWED_HOSTS: ' , ' })).toBeUndefined();
  });
});

describe('selectJobs', () => {
  it('lists active jobs oldest first and the five newest finished jobs by updatedAt', () => {
    const jobs: Job[] = [
      job({ id: 'q-new', status: 'queued', createdAt: now - 2 * minute, number: 1 }),
      job({ id: 'r-old', status: 'running', createdAt: now - 30 * minute, number: 2 }),
      job({ id: 'f1', status: 'completed', createdAt: now - 100 * minute, updatedAt: now - 1 * minute }),
      job({ id: 'f2', status: 'failed', createdAt: now - 100 * minute, updatedAt: now - 2 * minute }),
      job({ id: 'f3', status: 'filtered', createdAt: now - 100 * minute, updatedAt: now - 3 * minute }),
      job({ id: 'f4', status: 'completed', createdAt: now - 100 * minute, updatedAt: now - 4 * minute }),
      job({ id: 'f5', status: 'superseded', createdAt: now - 100 * minute, updatedAt: now - 5 * minute }),
      job({ id: 'f6', status: 'completed', createdAt: now - 100 * minute, updatedAt: now - 6 * minute }),
      job({ id: 'f0-no-update', status: 'failed', createdAt: now - 200 * minute }),
    ];
    const selected = selectJobs(jobs, now);
    expect(selected.active.map((item) => item.id)).toEqual(['r-old', 'q-new']);
    expect(selected.finished.map((item) => item.id)).toEqual(['f1', 'f2', 'f3', 'f4', 'f5']);
  });

  it('does not mutate its input order', () => {
    const jobs = [job({ id: 'b', status: 'queued', createdAt: 2 }), job({ id: 'a', status: 'queued', createdAt: 1 })];
    selectJobs(jobs, now);
    expect(jobs.map((item) => item.id)).toEqual(['b', 'a']);
  });
});

describe('process parsing', () => {
  it('matches only node processes running src/worker/main.ts', () => {
    expect(isWorkerArgv(['node', '--experimental-strip-types', 'src/worker/main.ts'])).toBe(true);
    expect(isWorkerArgv(['/usr/bin/node', '/home/x/checkout/src/worker/main.ts', '--demo'])).toBe(true);
    expect(isWorkerArgv(['sh', '-c', 'node src/worker/main.ts'])).toBe(false);
    expect(isWorkerArgv(['node', 'src/worker/status.ts'])).toBe(false);
    expect(isWorkerArgv([])).toBe(false);
  });

  it('splits NUL-separated buffers and drops empty entries', () => {
    expect(splitNul('node\0src/worker/main.ts\0\0')).toEqual(['node', 'src/worker/main.ts']);
  });

  it('reads DASHBOARD_PORT from environ, defaulting to 4311', () => {
    expect(portFromEnviron(['PATH=/bin', 'DASHBOARD_PORT=4400'])).toBe(4400);
    expect(portFromEnviron(['PATH=/bin'])).toBe(4311);
    expect(portFromEnviron(['DASHBOARD_PORT=nope'])).toBe(4311);
  });

  it('computes uptime from the stat start time (field 22) and system uptime', () => {
    // 100 Hz: starttime 50_000 ticks is 500 s after boot; the system has been up 1000 s.
    const fields = Array.from({ length: 19 }, (_, index) => `f${index}`);
    fields[19] = '50000'; // field 22 (starttime) once state (field 3) is the first entry
    const stat = `1234 (node worker) ${fields.join(' ')}`;
    expect(uptimeFromStat(stat, 1000)).toBe(500);
  });
});
